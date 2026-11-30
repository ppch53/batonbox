import test from "node:test";
import assert from "node:assert/strict";
import worker, { cleanup, currentUser, signValue, verifyValue, META, DATA, SESSIONS, PART_BYTES, ROOT, OWNERS, readRecord, writeRecord, oauthUserId } from "../src/worker.js";
import { safeNext } from "../public/login-next.js";
import { createClient } from "../sdk/client.js";
import { MemoryR2 } from "./memory-r2.js";
import { SqliteD1 } from "./sqlite-d1.js";

function fixture() {
  const env = { FILES: new MemoryR2(), DB: new SqliteD1(), SESSION_SECRET: "session-secret-for-tests-at-least-32-chars",
    GOOGLE_CLIENT_ID: "test.apps.googleusercontent.com", GOOGLE_CLIENT_SECRET: "test-secret",
    ALLOWED_EMAILS: "owner@example.com", ADMIN_API_TOKEN: "test-api-token-for-tests-at-least-32-chars" };
  async function request(path, { auth = true, json, headers = {}, ...init } = {}) {
    const h = new Headers(headers);
    if (auth) h.set("authorization", "Bearer " + env.ADMIN_API_TOKEN);
    if (json !== undefined) h.set("content-type", "application/json");
    return worker.fetch(new Request("https://files.example.com" + path, { ...init, headers: h,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }), env);
  }
  async function upload(text = "hello world", extra = {}) {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    const created = await request("/api/uploads", { method: "POST", json: { name: "测试文件.txt", size: bytes.length, ...extra } });
    assert.equal(created.status, 201);
    const task = (await created.json()).data;
    const parts = [];
    for (let n = 1; n <= task.partCount; n++) {
      const result = await request("/api/uploads/" + task.id + "/parts/" + n,
        { method: "PUT", body: bytes.slice((n - 1) * task.partSize, n * task.partSize) });
      assert.equal(result.status, 200); parts.push((await result.json()).data);
    }
    const result = await request("/api/uploads/" + task.id + "/complete", { method: "POST", json: { parts } });
    assert.equal(result.status, 201);
    return (await result.json()).data;
  }
  return { env, request, upload };
}
async function alterRecord(env, id, change) {
  const { value } = await readRecord(env, META + id);
  Object.assign(value, change);
  await writeRecord(env, META + id, value);
}
// Continuation windows are per client IP; tests without cf-connecting-ip share the "unknown" client.
async function clientKey(env, ip = "unknown") {
  const digest = await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(env.SESSION_SECRET + "\ndownload\n" + ip));
  return "k" + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}
async function ageContinuation(env, id) {
  const { value } = await readRecord(env, META + id);
  for (const entry of Object.values(value.clients || {})) entry.at = Date.now() - 3600001;
  await writeRecord(env, META + id, value);
}

test("management requires login; public download does not", async () => {
  const { request, upload } = fixture();
  assert.equal((await request("/api/files", { auth: false })).status, 401);
  assert.equal((await request("/api/uploads", { auth: false, method: "POST", json: {} })).status, 401);
  const file = await upload();
  const response = await request(new URL(file.url).pathname, { auth: false });
  assert.equal(response.status, 200); assert.equal(await response.text(), "hello world");
  assert.equal(response.headers.get("cache-control"), "private, no-store, max-age=0");
  assert.match(response.headers.get("content-disposition"), /filename\*=UTF-8''/);
});

test("expiry is enforced before cron; extension retains the original URL", async () => {
  const { env, request, upload } = fixture();
  const file = await upload();
  await alterRecord(env, file.id, { expiresAt: Date.now() - 1 });
  const path = new URL(file.url).pathname;
  assert.equal((await request(path, { auth: false })).status, 410);
  const head = await request(path, { method: "HEAD", auth: false });
  assert.equal(head.status, 410); assert.equal(await head.text(), "");
  const extended = await request("/api/files/" + file.id, { method: "PATCH", json: { extendSeconds: 3600 } });
  assert.equal(extended.status, 200); assert.equal((await extended.json()).data.url, file.url);
  assert.equal((await request(path, { auth: false })).status, 200);
});

test("download limit remains exact under concurrent requests", async () => {
  const { request, upload } = fixture();
  const file = await upload("one-time file", { maxDownloads: 3 });
  const results = await Promise.all(Array.from({ length: 12 }, () => request(new URL(file.url).pathname, { auth: false })));
  assert.equal(results.filter(r => r.status === 200).length, 3);
  assert.ok(results.every(r => r.status === 200 || r.status === 410 || r.status === 429));
  const data = (await (await request("/api/files/" + file.id)).json()).data;
  assert.equal(data.downloads, 3); assert.equal(data.remainingDownloads, 0); assert.equal(data.status, "exhausted");
  assert.equal((await request(new URL(file.url).pathname, { auth: false })).status, 410);
});

test("HEAD, 304 and invalid ranges do not consume downloads; a range without a recent download counts", async () => {
  const { request, upload } = fixture();
  const file = await upload("0123456789", { maxDownloads: 2 });
  const path = new URL(file.url).pathname;
  const head = await request(path, { method: "HEAD", auth: false });
  assert.equal(head.status, 200); assert.equal(head.headers.get("content-length"), "10");
  assert.equal((await request(path, { auth: false, headers: { "if-none-match": head.headers.get("etag") } })).status, 304);
  assert.equal((await request(path, { auth: false, headers: { range: "bytes=20-25" } })).status, 416);
  const range = await request(path, { auth: false, headers: { range: "bytes=2-5" } });
  assert.equal(range.status, 206); assert.equal(await range.text(), "2345");
  assert.equal(range.headers.get("content-range"), "bytes 2-5/10");
  const suffix = await request(path, { auth: false, headers: { range: "bytes=-3" } });
  assert.equal(await suffix.text(), "789");
  // The first range counted and the second continued it for free. The start of that same download
  // is still owed once, so the next full request is free and only the one after it counts.
  const downloads = async () => (await (await request("/api/files/" + file.id)).json()).data.downloads;
  assert.equal(await downloads(), 1);
  assert.equal((await request(path, { auth: false })).status, 200); assert.equal(await downloads(), 1);
  assert.equal((await request(path, { auth: false })).status, 200); assert.equal(await downloads(), 2);
  assert.equal((await request(path, { auth: false })).status, 410);
});

test("a segmented or resumed download counts once and can finish after it used the last count", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("0123456789", { maxDownloads: 1 }), path = new URL(file.url).pathname;
  const get = range => request(path, { auth: false, headers: { range } });
  const first = await get("bytes=0-3");
  assert.equal(first.status, 206); assert.equal(await first.text(), "0123");
  for (const [range, text] of [["bytes=4-7", "4567"], ["bytes=8-", "89"], ["bytes=-2", "89"]]) {
    const part = await get(range);
    assert.equal(part.status, 206, range); assert.equal(await part.text(), text);
  }
  assert.equal((await (await request("/api/files/" + file.id)).json()).data.downloads, 1);
  // Anything that includes the first byte is a new download and stays blocked.
  for (const blocked of [await get("bytes=0-3"), await get("bytes=-10"), await request(path, { auth: false }),
    await request(path, { auth: false, method: "HEAD" })]) assert.equal(blocked.status, 410);
  await ageContinuation(env, file.id);
  assert.equal((await get("bytes=4-7")).status, 410);

  // With counts left, resuming after the hour is a new download.
  const roomy = await upload("0123456789", { maxDownloads: 3 }), roomyPath = new URL(roomy.url).pathname;
  assert.equal((await request(roomyPath, { auth: false })).status, 200);
  await ageContinuation(env, roomy.id);
  assert.equal((await request(roomyPath, { auth: false, headers: { range: "bytes=5-" } })).status, 206);
  assert.equal((await (await request("/api/files/" + roomy.id)).json()).data.downloads, 2);
});

test("parallel segments that all start before any of them counted still cost one download", async () => {
  const { env, request, upload } = fixture();
  const read = env.FILES.get.bind(env.FILES);
  // The outer request has already read the record when the inner one runs to completion and counts first.
  const overlapped = async (path, outer, inner) => {
    const get = range => request(path, { auth: false, headers: { range } });
    let raced = false;
    env.FILES.get = async (...args) => {
      if (!raced) { raced = true; assert.equal((await get(inner)).status, 206); }
      return read(...args);
    };
    const response = await get(outer);
    env.FILES.get = read;
    return response;
  };
  const downloads = async file => (await (await request("/api/files/" + file.id)).json()).data.downloads;
  for (const [outer, inner, text] of [["bytes=5-9", "bytes=0-4", "56789"], ["bytes=0-4", "bytes=5-9", "01234"]]) {
    for (const maxDownloads of [1, 3]) {
      const file = await upload("0123456789", { maxDownloads }), path = new URL(file.url).pathname;
      const response = await overlapped(path, outer, inner);
      assert.equal(response.status, 206, outer + " limit " + maxDownloads); assert.equal(await response.text(), text);
      assert.equal(await downloads(file), 1);
      // The prepaid first segment is redeemed once; the next request for the start is a new download.
      const again = await request(path, { auth: false });
      assert.equal(again.status, maxDownloads === 1 ? 410 : 200);
      assert.equal(await downloads(file), maxDownloads === 1 ? 1 : 2);
    }
  }
});

test("the free continuation window is per client IP, not per file", async () => {
  const { request, upload } = fixture();
  const file = await upload("0123456789", { maxDownloads: 1 }), path = new URL(file.url).pathname;
  const from = (ip, range) => request(path, { auth: false, headers: { "cf-connecting-ip": ip, ...(range ? { range } : {}) } });
  const downloads = async () => (await (await request("/api/files/" + file.id)).json()).data.downloads;

  // A full download counts once; other clients gain nothing from it, even for later segments.
  assert.equal((await from("198.51.100.1")).status, 200);
  assert.equal(await downloads(), 1);
  const stranger = await from("198.51.100.2", "bytes=1-");
  assert.equal(stranger.status, 410);
  assert.equal((await stranger.json()).error.code, "DOWNLOAD_LIMIT_REACHED");
  const own = await from("198.51.100.1", "bytes=1-");
  assert.equal(own.status, 206); assert.equal(await own.text(), "123456789");
  assert.equal(await downloads(), 1);
});

test("unlimited files keep per-client continuation and prepaid state", async () => {
  const { request, upload } = fixture();
  const file = await upload("0123456789"), path = new URL(file.url).pathname;
  const from = (ip, range) => request(path, { auth: false, headers: { "cf-connecting-ip": ip, ...(range ? { range } : {}) } });
  const downloads = async () => (await (await request("/api/files/" + file.id)).json()).data.downloads;

  assert.equal((await from("198.51.100.1")).status, 200);
  assert.equal(await downloads(), 1);
  const other = await from("198.51.100.2", "bytes=1-");
  assert.equal(other.status, 206); assert.equal(await other.text(), "123456789");
  assert.equal(await downloads(), 2, "a new client pays for its own first segment");
  const ownAgain = await from("198.51.100.1", "bytes=5-");
  assert.equal(ownAgain.status, 206); assert.equal(await ownAgain.text(), "56789");
  assert.equal(await downloads(), 2, "the first client continues for free");
  const prepaid = await from("198.51.100.2", "bytes=0-0");
  assert.equal(prepaid.status, 206); assert.equal(await prepaid.text(), "0");
  assert.equal(await downloads(), 2, "the second client redeems its own prepaid first byte");
});

test("prepaid first segments are per client", async () => {
  const { request, upload } = fixture();
  const file = await upload("0123456789", { maxDownloads: 1 }), path = new URL(file.url).pathname;
  const from = (ip, range) => request(path, { auth: false, headers: { "cf-connecting-ip": ip, range } });

  assert.equal((await from("198.51.100.1", "bytes=1-")).status, 206);
  assert.equal((await from("198.51.100.3", "bytes=0-0")).status, 410, "another client cannot redeem the prepaid byte");
  const own = await from("198.51.100.1", "bytes=0-0");
  assert.equal(own.status, 206); assert.equal(await own.text(), "0");
});

test("client continuation state is pruned to fifty entries", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("0123456789"), path = new URL(file.url).pathname;
  for (let n = 1; n <= 60; n++) {
    const response = await request(path, { auth: false, headers: { "cf-connecting-ip": "203.0.113." + n } });
    assert.equal(response.status, 200);
  }
  const { value } = await readRecord(env, META + file.id);
  const keys = Object.keys(value.clients || {});
  assert.ok(keys.length <= 50, "clients capped at 50, got " + keys.length);
  assert.ok(keys.includes(await clientKey(env, "203.0.113.60")), "most recent client is kept");
  assert.equal(value.lastDownloadAt, undefined);
  assert.equal(value.prepaid, undefined);
});

test("link passwords: API shape, gating, unlock, rate limits", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("secret bytes", { password: "correct-horse" });
  const path = new URL(file.url).pathname;
  const anon = (headers = {}, init = {}) => request(path, { auth: false, ...init, headers });
  const htmlGet = () => anon({ accept: "text/html" });
  const basic = password => "Basic " + Buffer.from("user:" + password, "utf8").toString("base64");
  const downloads = async () => (await (await request("/api/files/" + file.id)).json()).data.downloads;

  // Record shape: passwordProtected exposed, salt/hash never.
  assert.equal(file.passwordProtected, true);
  const check = object => {
    const text = JSON.stringify(object);
    assert.ok(!text.includes("correct-horse") && !/"salt"|"hash"/.test(text), "no secret material in " + text.slice(0, 120));
  };
  check((await (await request("/api/files/" + file.id)).json()).data);
  check((await (await request("/api/files")).json()).data.items);
  check((await (await request("/api/dashboard")).json()).data.items);
  const { value: stored } = await readRecord(env, META + file.id);
  assert.ok(stored.password.salt && stored.password.hash, "salt/hash stored server-side");

  // Anonymous browser: 401 password page, no download counted.
  const page = await htmlGet();
  assert.equal(page.status, 401);
  const html = await page.text();
  assert.match(html, new RegExp('action="/d/' + file.id + '/unlock"'));
  assert.match(html, /此文件需要访问密码/);
  assert.match(html, /secret bytes|secret\.bin|\.txt/, "page shows the file name");
  assert.equal(await downloads(), 0, "no download counted for the password page");

  // Anonymous curl-style: 401 JSON + challenge; HEAD too.
  const plain = await anon();
  assert.equal(plain.status, 401);
  assert.equal((await plain.json()).error.code, "PASSWORD_REQUIRED");
  assert.match(plain.headers.get("www-authenticate"), /^Basic realm="Batonbox"/);
  const head = await anon({}, { method: "HEAD" });
  assert.equal(head.status, 401);

  // Basic auth: wrong then correct.
  const wrong = await anon({ authorization: basic("wrong-pass") });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error.code, "INVALID_LINK_PASSWORD");
  const right = await anon({ authorization: basic("correct-horse") });
  assert.equal(right.status, 200); assert.equal(await right.text(), "secret bytes");
  assert.equal(await downloads(), 1, "counted exactly once");
  // Continuation still applies after a counted download.
  const resumed = await anon({ authorization: basic("correct-horse"), range: "bytes=1-" });
  assert.equal(resumed.status, 206);
  assert.equal(await downloads(), 1);

  // Form unlock: wrong password re-renders the page; correct sets a path-scoped cookie.
  const post = (body, headers = {}) => request("/d/" + file.id + "/unlock", { auth: false, method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", ...headers }, body });
  const bad = await post("password=wrong-pass&next=" + encodeURIComponent(path));
  assert.equal(bad.status, 401);
  assert.match(await bad.text(), /访问密码不正确/);
  const good = await post("password=correct-horse&next=" + encodeURIComponent(path));
  assert.equal(good.status, 303);
  assert.equal(new URL(good.headers.get("location"), "https://files.example.com").pathname, path);
  const cookie = good.headers.getSetCookie().find(value => value.startsWith("r2links_unlock="));
  assert.match(cookie, new RegExp("Path=/d/" + file.id + "/"));
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Max-Age=86400/);
  const unlocked = await anon({ cookie: cookie.split(";")[0] });
  assert.equal(unlocked.status, 200);
  assert.equal(await downloads(), 2, "unlock itself never counts; this GET does");

  // Changing the password invalidates the cookie; removing it opens the file.
  await request("/api/files/" + file.id, { method: "PATCH", json: { password: "new-secret" } });
  assert.equal((await anon({ cookie: cookie.split(";")[0] })).status, 401);
  await request("/api/files/" + file.id, { method: "PATCH", json: { password: null } });
  assert.equal((await (await request("/api/files/" + file.id)).json()).data.passwordProtected, false);
  assert.equal((await anon()).status, 200);

  // Invalid password values rejected; password alone is a valid patch.
  assert.equal((await request("/api/files/" + file.id, { method: "PATCH", json: { password: "abc" } })).status, 400);
  assert.equal((await (await request("/api/files/" + file.id, { method: "PATCH", json: { password: "long-enough" } })).json()).data.passwordProtected, true);

  // Cross-origin unlock POST is refused.
  const cross = await post("password=long-enough", { origin: "https://evil.example" });
  assert.equal(cross.status, 403);
});

test("link passwords: session bypass, per-IP rate limit, MCP unlock token", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("secret bytes", { password: "correct-horse" });
  const path = new URL(file.url).pathname;
  const anon = (headers = {}) => request(path, { auth: false, headers });
  const basic = password => "Basic " + Buffer.from(":" + password, "utf8").toString("base64");

  // Logged-in sessions bypass the password entirely; the admin bearer token does not.
  assert.equal((await request(path)).status, 401);
  const ownerToken = await signValue({ purpose: "session", exp: Date.now() + 86400000,
    user: { sub: "owner-1", email: "owner@example.com", name: "Owner", picture: "" } }, env);
  const session = { auth: false, headers: { cookie: "__Host-r2links_session=" + ownerToken } };
  assert.equal((await request(path, session)).status, 200);

  // Rate limit: 10 wrong attempts per file+IP, then 429; other IPs and account logins unaffected.
  const ip = { "cf-connecting-ip": "203.0.113.44" };
  for (let n = 0; n < 10; n++) assert.equal((await anon({ ...ip, authorization: basic("wrong-pass") })).status, 401);
  const limited = await anon({ ...ip, authorization: basic("correct-horse") });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  assert.equal((await anon({ authorization: basic("correct-horse"), "cf-connecting-ip": "203.0.113.45" })).status, 200);
  const loginAttempts = await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%/logins/all'").first();
  assert.equal(loginAttempts.n, 0, "link guesses never touch the account login counter");

  // MCP download_file embeds a 10-minute unlock token scoped to the file and salt.
  const { mcp } = await import("../src/mcp.js");
  const result = (await mcp(new Request("https://files.example.com/mcp", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "download_file", arguments: { id: file.id } } }),
  }), env, { auth: { scope: ["files:read"] }, props: { email: "owner@example.com", folder: "", agent: "qa", agentName: "QA" } }));
  const payload = (await result.json()).result.structuredContent;
  const token = new URL(payload.url).searchParams.get("t");
  assert.ok(token, "MCP url carries an unlock token");
  assert.equal((await anon()).status, 401, "no token still blocked");
  const viaToken = await request(path + "?t=" + token, { auth: false });
  assert.equal(viaToken.status, 200);
  // Token minted for another file is rejected here.
  const other = await upload("other bytes", { password: "correct-horse" });
  const otherPath = new URL(other.url).pathname;
  assert.equal((await request(otherPath + "?t=" + token, { auth: false })).status, 401);
  // Expired / wrong-purpose tokens are rejected.
  const { value: stored } = await readRecord(env, META + file.id);
  const expiredToken = await signValue({ purpose: "unlock", id: file.id, salt: stored.password.salt, exp: Date.now() - 1000 }, env);
  assert.equal((await request(path + "?t=" + expiredToken, { auth: false })).status, 401);
});

test("link passwords: correct Basic auth writes nothing and parallel ranges stay counted once", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("0123456789abcdefghijklmnopqrstuvwxyz", { password: "correct-horse" });
  const path = new URL(file.url).pathname;
  const ip = { "cf-connecting-ip": "203.0.113.60" };
  const basic = password => "Basic " + Buffer.from(":" + password, "utf8").toString("base64");
  const downloads = async () => (await (await request("/api/files/" + file.id)).json()).data.downloads;
  const unlockRows = async () =>
    (await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%logins/unlock:%'").first()).n;

  const results = await Promise.all(Array.from({ length: 15 }, (_, n) =>
    request(path, { auth: false, headers: { ...ip, authorization: basic("correct-horse"), range: "bytes=" + n + "-" } })));
  assert.ok(results.every(r => r.status === 206), "all parallel correct ranges succeed: " + results.map(r => r.status));
  assert.equal(await downloads(), 1);
  assert.equal(await unlockRows(), 0, "a correct password never writes a limiter row");
});

test("link passwords: only wrong guesses count toward the per-IP block", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("0123456789abcdefghijklmnopqrstuvwxyz", { password: "correct-horse" });
  const second = await upload("other secret bytes", { password: "correct-horse" });
  const path = new URL(file.url).pathname, secondPath = new URL(second.url).pathname;
  const basic = password => "Basic " + Buffer.from(":" + password, "utf8").toString("base64");
  const anon = (target, headers = {}) => request(target, { auth: false, headers });
  const ipA = { "cf-connecting-ip": "203.0.113.70" }, ipB = { "cf-connecting-ip": "203.0.113.71" };

  // Ten wrong guesses are 401; every request after that — wrong or correct, Basic or form — is 429.
  for (let n = 0; n < 10; n++) assert.equal((await anon(path, { ...ipA, authorization: basic("wrong-pass") })).status, 401);
  const eleventh = await anon(path, { ...ipA, authorization: basic("wrong-pass") });
  assert.equal(eleventh.status, 429);
  assert.ok(Number(eleventh.headers.get("retry-after")) > 0);
  const correctBlocked = await anon(path, { ...ipA, authorization: basic("correct-horse") });
  assert.equal(correctBlocked.status, 429);
  assert.ok(Number(correctBlocked.headers.get("retry-after")) > 0);
  const form = await request("/d/" + file.id + "/unlock", { auth: false, method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", ...ipA },
    body: "password=correct-horse&next=" + encodeURIComponent(path) });
  assert.equal(form.status, 429);
  assert.ok(Number(form.headers.get("retry-after")) > 0);
  assert.match(form.headers.get("content-type"), /text\/html/);

  // The block is per file and per address.
  assert.equal((await anon(path, { ...ipB, authorization: basic("correct-horse") })).status, 200);
  assert.equal((await anon(secondPath, { ...ipA, authorization: basic("correct-horse") })).status, 200);

  // A correct guess inside the window neither resets nor extends it; the tenth wrong guess still
  // leaves one slot and the next correct request is refused.
  const fresh = await upload("0123456789abcdefghijklmnopqrstuvwxyz", { password: "correct-horse" });
  const freshPath = new URL(fresh.url).pathname, ipC = { "cf-connecting-ip": "203.0.113.72" };
  for (let n = 0; n < 9; n++) assert.equal((await anon(freshPath, { ...ipC, authorization: basic("wrong-pass") })).status, 401);
  assert.equal((await anon(freshPath, { ...ipC, authorization: basic("correct-horse") })).status, 200);
  assert.equal((await anon(freshPath, { ...ipC, authorization: basic("wrong-pass") })).status, 401);
  assert.equal((await anon(freshPath, { ...ipC, authorization: basic("correct-horse") })).status, 429);

  // Once the window lapses the counter resets and the same client downloads again.
  const key = "%logins/unlock:" + fresh.id + ":203.0.113.72";
  await env.DB.prepare("UPDATE records SET body = json_set(body, '$.resetAt', ?1) WHERE key LIKE ?2").bind(Date.now() - 1, key).run();
  assert.equal((await anon(freshPath, { ...ipC, authorization: basic("correct-horse") })).status, 200);
  assert.equal((await anon(freshPath, { ...ipC, authorization: basic("correct-horse"), range: "bytes=5-" })).status, 206);
});

test("download limit can be raised or removed without resetting usage", async () => {
  const { request, upload } = fixture();
  const file = await upload("x", { maxDownloads: 1 }), path = new URL(file.url).pathname;
  await request(path, { auth: false });
  assert.equal((await request(path, { auth: false })).status, 410);
  const patch = await request("/api/files/" + file.id, { method: "PATCH", json: { maxDownloads: 2 } });
  assert.equal((await patch.json()).data.downloads, 1);
  assert.equal((await request(path, { auth: false })).status, 200);
  await request("/api/files/" + file.id, { method: "PATCH", json: { ttlSeconds: null, maxDownloads: null } });
  assert.equal((await request(path, { auth: false })).status, 200);
});

test("deletion revokes a link and is idempotent", async () => {
  const { request, upload } = fixture();
  const file = await upload();
  assert.equal((await request("/api/files/" + file.id, { method: "DELETE" })).status, 200);
  assert.equal((await request(new URL(file.url).pathname, { auth: false })).status, 404);
  assert.equal((await request("/api/files/" + file.id, { method: "DELETE" })).status, 200);
});

test("multipart upload preserves bytes across a chunk boundary and completion is idempotent", async () => {
  const { request, upload } = fixture();
  const bytes = new Uint8Array(PART_BYTES + 23); bytes.fill(65); bytes[PART_BYTES + 1] = 90;
  const file = await upload(bytes), path = new URL(file.url).pathname;
  const response = await request(path, { auth: false, headers: { range: "bytes=" + (PART_BYTES - 2) + "-" + (PART_BYTES + 3) } });
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(PART_BYTES - 2, PART_BYTES + 4));
  assert.equal((await request("/api/uploads/" + file.id + "/complete", { method: "POST", json: { parts: [] } })).status, 200);
});

test("zero byte files, long-lived files, invalid inputs and part size validation", async () => {
  const { request, upload } = fixture();
  const file = await upload("", { ttlSeconds: null });
  assert.equal(file.expiresAt, null);
  assert.equal((await request(new URL(file.url).pathname, { auth: false })).status, 200);
  for (const json of [{ name: "x", size: -1 }, { name: "bad\nfile", size: 2 }, { name: "x", size: 2, ttlSeconds: -1 },
    { name: "x", size: 2, maxDownloads: 0 }]) {
    assert.equal((await request("/api/uploads", { method: "POST", json })).status, 400);
  }
  const created = (await (await request("/api/uploads", { method: "POST", json: { name: "x", size: 4 } })).json()).data;
  assert.equal((await request("/api/uploads/" + created.id + "/parts/1", { method: "PUT", body: "ab" })).status, 400);
  assert.equal((await request("/api/uploads/" + created.id + "/parts/1", { method: "PUT", body: "abcde" })).status, 413);
  assert.equal((await request("/api/uploads/" + created.id, { method: "DELETE" })).status, 200);
});

test("parts declaring their exact length stream into storage; mismatches are rejected", async () => {
  const { request } = fixture();
  const bytes = crypto.getRandomValues(new Uint8Array(1024));
  const created = (await (await request("/api/uploads", { method: "POST", json: { name: "stream.bin", size: bytes.length } })).json()).data;
  const stream = new Response(bytes).body;
  const streamed = await request("/api/uploads/" + created.id + "/parts/1",
    { method: "PUT", body: stream, headers: { "content-length": String(bytes.length) }, duplex: "half" });
  assert.equal(streamed.status, 200);
  const part = (await streamed.json()).data;
  const wrong = await request("/api/uploads/" + created.id + "/parts/1",
    { method: "PUT", body: bytes.slice(0, 10), headers: { "content-length": String(bytes.length - 1) } });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error.code, "PART_SIZE_MISMATCH");
  const completed = await request("/api/uploads/" + created.id + "/complete", { method: "POST", json: { parts: [part] } });
  assert.equal(completed.status, 201);
  const file = (await completed.json()).data;
  const download = await request(new URL(file.url).pathname, { auth: false });
  assert.equal(download.status, 200);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
});

test("downloads use the stored etag instead of an R2 head, with a legacy fallback", async () => {
  const { env, request, upload } = fixture();
  const file = await upload("hello world"), path = new URL(file.url).pathname;
  const { value: stored } = await readRecord(env, META + file.id);
  assert.match(stored.etag, /^"[0-9a-f]{32}"$/, "new records store the R2 httpEtag");
  const heads = [];
  const head = env.FILES.head.bind(env.FILES);
  env.FILES.head = async (...args) => { heads.push(args[0]); return head(...args); };
  const download = await request(path, { auth: false });
  assert.equal(download.status, 200); assert.equal(await download.text(), "hello world");
  assert.equal(download.headers.get("etag"), stored.etag);
  assert.deepEqual(heads, [], "no R2 head for a record with an etag");
  const cached = await request(path, { auth: false, headers: { "if-none-match": stored.etag } });
  assert.equal(cached.status, 304);
  const part = await request(path, { auth: false, headers: { range: "bytes=0-4", "if-range": stored.etag } });
  assert.equal(part.status, 206); assert.equal(await part.text(), "hello");
  const stale = await request(path, { auth: false, headers: { range: "bytes=0-4", "if-range": '"wrong"' } });
  assert.equal(stale.status, 200, "a mismatched if-range falls back to a full download");
  assert.deepEqual(heads, [], "still no R2 head");
  env.FILES.head = head;

  // Legacy records without an etag still download through the head path.
  await alterRecord(env, file.id, { etag: undefined });
  const legacyHeads = [];
  env.FILES.head = async (...args) => { legacyHeads.push(args[0]); return head(...args); };
  const legacy = await request(path, { auth: false });
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacyHeads, [DATA + file.id]);
  env.FILES.head = head;
});

test("file list is paginated with the stable response contract", async () => {
  const { request, upload } = fixture();
  await upload("a"); await upload("b"); await upload("c");
  const page1 = (await (await request("/api/files?limit=2")).json()).data;
  assert.equal(page1.items.length, 2); assert.ok(page1.nextCursor);
  const page2 = (await (await request("/api/files?limit=2&cursor=" + encodeURIComponent(page1.nextCursor))).json()).data;
  assert.equal(page2.items.length, 1); assert.equal(page2.nextCursor, null);
  assert.notEqual(page1.items[0].id, page2.items[0].id);
});

test("cross-site modifications are denied even with a valid credential", async () => {
  const { request } = fixture();
  const response = await request("/api/uploads", { method: "POST", json: { name: "x", size: 1 }, headers: { origin: "https://other.example" } });
  assert.equal(response.status, 403);
});

test("Google OAuth uses PKCE, validates state, restricts accounts, and establishes an HttpOnly session", async () => {
  const { env, request } = fixture();
  const login = await request("/api/auth/google", { auth: false });
  assert.equal(login.status, 302);
  const target = new URL(login.headers.get("location"));
  assert.equal(target.hostname, "accounts.google.com");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  const cookie = login.headers.getSetCookie()[0].split(";")[0];
  const realFetch = globalThis.fetch;
  let outside = false, called = 0;
  globalThis.fetch = async (url, init) => {
    called++;
    if (url === "https://oauth2.googleapis.com/token") {
      assert.ok(init.body.get("code_verifier")); return Response.json({ access_token: "test-access-token" });
    }
    assert.equal(url, "https://openidconnect.googleapis.com/v1/userinfo");
    assert.equal(init.headers.authorization, "Bearer test-access-token");
    return Response.json({ sub: "google-subject-123", email: outside ? "outsider@example.com" : "owner@example.com", email_verified: true, name: "Owner" });
  };
  try {
    const invalid = await request("/api/auth/google/callback?code=x&state=wrong", { auth: false, headers: { cookie } });
    assert.equal(invalid.status, 303); assert.match(invalid.headers.get("location"), /OAUTH_STATE_INVALID/); assert.equal(called, 0);
    const path = "/api/auth/google/callback?code=x&state=" + target.searchParams.get("state");
    outside = true;
    const denied = await request(path, { auth: false, headers: { cookie } });
    assert.equal(denied.status, 303); assert.match(denied.headers.get("location"), /ACCOUNT_NOT_ALLOWED/);
    outside = false;
    const result = await request(path, { auth: false, headers: { cookie } });
    assert.equal(result.status, 302);
    const sessionCookie = result.headers.getSetCookie().find(value => value.startsWith("__Host-r2links_session="));
    assert.match(sessionCookie, /HttpOnly/); assert.match(sessionCookie, /Secure/);
    assert.match(sessionCookie, /Max-Age=34560000(;|$)/);
    const browser = { auth: false, headers: { cookie: sessionCookie.split(";")[0] } };
    assert.equal((await request("/api/files", browser)).status, 200);
    assert.equal((await (await request("/api/session", browser)).json()).data.user.email, "owner@example.com");
    // Removing an email from the allowlist revokes even an already-issued session.
    env.ALLOWED_EMAILS = "other@example.com";
    assert.equal((await request("/api/files", browser)).status, 401);
  } finally { globalThis.fetch = realFetch; }
});

test("revoking sessions signs out every device for a Google account", async () => {
  const { env, request } = fixture();
  // A pre-epoch cookie stays valid until the first revoke (backward compatible).
  const legacy = { sub: "google-subject-123", email: "owner@example.com", name: "Owner", picture: "" };
  const mint = async user => {
    const token = await signValue({ purpose: "session", exp: Date.now() + 86400000, user }, env);
    return { auth: false, headers: { cookie: "__Host-r2links_session=" + token } };
  };
  const oldBrowser = await mint(legacy);
  assert.equal((await (await request("/api/session", oldBrowser)).json()).data.authenticated, true);
  const revoked = await request("/api/session/revoke", { method: "POST", ...oldBrowser, headers: { ...oldBrowser.headers } });
  assert.equal(revoked.status, 200);
  assert.equal((await revoked.json()).data.authenticated, false);
  const cleared = revoked.headers.getSetCookie().find(value => value.startsWith("__Host-r2links_session="));
  assert.match(cleared, /Max-Age=0/);
  assert.equal((await (await request("/api/session", oldBrowser)).json()).data.authenticated, false);
  assert.equal((await request("/api/files", oldBrowser)).status, 401);

  // A fresh Google login embeds the current epoch and works.
  const login = await request("/api/auth/google", { auth: false });
  const target = new URL(login.headers.get("location"));
  const oauthCookie = login.headers.getSetCookie()[0].split(";")[0];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-access-token" });
    return Response.json({ sub: "google-subject-123", email: "owner@example.com", email_verified: true, name: "Owner" });
  };
  try {
    const callback = await request("/api/auth/google/callback?code=x&state=" + target.searchParams.get("state"),
      { auth: false, headers: { cookie: oauthCookie } });
    assert.equal(callback.status, 302);
    const fresh = { auth: false, headers: { cookie: callback.headers.getSetCookie()
      .find(value => value.startsWith("__Host-r2links_session=")).split(";")[0] } };
    assert.equal((await request("/api/files", fresh)).status, 200);
  } finally { globalThis.fetch = realFetch; }

  // Renewal carries the epoch through: an aging cookie is renewed and the renewal stays valid.
  const owner = await readRecord(env, "_r2links/v1/owners/google-subject-123");
  assert.ok(owner.value.epoch);
  const agingToken = await signValue({ purpose: "session", exp: Date.now() + 60000,
    user: { sub: "google-subject-123", email: "owner@example.com", name: "Owner", picture: "", epoch: owner.value.epoch } }, env);
  const visit = { auth: false, headers: { cookie: "__Host-r2links_session=" + agingToken } };
  const session = await request("/api/session", visit);
  const renewed = session.headers.getSetCookie().find(value => value.startsWith("__Host-r2links_session="));
  assert.ok(renewed, "aging cookie is renewed");
  const next = { auth: false, headers: { cookie: renewed.split(";")[0] } };
  assert.equal((await request("/api/files", next)).status, 200);

  // The owner epoch record must not turn on the password login form by itself.
  const bare = await fixture();
  await writeRecord(bare.env, "_r2links/v1/owners/some-subject", { epoch: "x" });
  assert.equal((await (await bare.request("/api/session", { auth: false })).json()).data.passwordLogin, false);
});

test("revoking sessions signs out every device for a lite account", async () => {
  const { request, invite, register, login, browser } = accountFixture();
  const created = await register(await invite(), "travel", "correct horse");
  assert.equal(created.status, 201);
  const device = browser(created);
  assert.equal((await (await request("/api/session", device)).json()).data.authenticated, true);
  const revoked = await request("/api/session/revoke", { method: "POST", ...device });
  assert.equal(revoked.status, 200);
  assert.equal((await (await request("/api/session", device)).json()).data.authenticated, false);
  assert.equal((await request("/api/files", device)).status, 401);
  const again = await login("travel", "correct horse");
  assert.equal(again.status, 200);
  assert.equal((await (await request("/api/session", browser(again))).json()).data.authenticated, true);
});

test("session revocation requires a session, not the admin token", async () => {
  const { request } = fixture();
  assert.equal((await request("/api/session/revoke", { auth: false, method: "POST" })).status, 401);
  assert.equal((await request("/api/session/revoke", { method: "POST" })).status, 401);
});

test("cleanup preserves unexpired/permanent files and the extension grace period", async () => {
  const { env, request, upload } = fixture();
  const old = await upload("old"), recent = await upload("recent"), permanent = await upload("keep", { ttlSeconds: null });
  await alterRecord(env, old.id, { expiresAt: Date.now() - 86400001 });
  await alterRecord(env, recent.id, { expiresAt: Date.now() - 1000 });
  const result = await cleanup(env);
  assert.equal(result.deleted, 1);
  assert.equal(await env.FILES.head(DATA + old.id), null);
  assert.ok(await env.FILES.head(DATA + recent.id)); assert.ok(await env.FILES.head(DATA + permanent.id));
  assert.equal((await request(new URL(recent.url).pathname, { auth: false })).status, 410);
});

test("visiting renews a login that is more than a day old, so regular use never signs out", async () => {
  const { env, request } = fixture();
  const user = { sub: "owner", email: "owner@example.com", name: "", picture: "" };
  const visit = async remaining => {
    const token = await signValue({ purpose: "session", exp: Date.now() + remaining, user }, env);
    return request("/api/session", { auth: false, headers: { cookie: "__Host-r2links_session=" + token } });
  };
  const aging = await visit(60000);
  const renewed = aging.headers.getSetCookie().find(value => value.startsWith("__Host-r2links_session="));
  assert.match(renewed, /Max-Age=34560000(;|$)/); assert.match(renewed, /HttpOnly; Secure; SameSite=Lax/);
  const again = await request("/api/session", { auth: false, headers: { cookie: renewed.split(";")[0] } });
  assert.equal((await again.json()).data.user.email, "owner@example.com");
  // A cookie issued within the last day is left alone, and expired or disallowed sessions are never revived.
  assert.deepEqual(again.headers.getSetCookie(), []);
  const expired = await visit(-1000);
  assert.equal((await expired.json()).data.authenticated, false); assert.deepEqual(expired.headers.getSetCookie(), []);
  env.ALLOWED_EMAILS = "other@example.com";
  const removed = await visit(60000);
  assert.equal((await removed.json()).data.authenticated, false); assert.deepEqual(removed.headers.getSetCookie(), []);
});

test("cleanup removes files whose download limit ran out after the same grace period", async () => {
  const { env, request, upload } = fixture();
  const options = { ttlSeconds: null, maxDownloads: 1 };
  const used = await upload("used", options), legacy = await upload("legacy", options), raised = await upload("raised", options);
  const unlimited = await upload("unlimited", { ttlSeconds: null }), untouched = await upload("untouched", options);
  for (const file of [used, raised, unlimited]) assert.equal((await request(new URL(file.url).pathname, { auth: false })).status, 200);
  assert.ok((await readRecord(env, META + used.id)).value.exhaustedAt > Date.now() - 60000);
  assert.equal((await readRecord(env, META + unlimited.id)).value.exhaustedAt, null);
  assert.equal((await cleanup(env)).deleted, 0);

  const longAgo = Date.now() - 86400001;
  await alterRecord(env, used.id, { exhaustedAt: longAgo });
  // Records written before exhaustedAt existed fall back to their creation time.
  await alterRecord(env, legacy.id, { downloads: 1, createdAt: longAgo });
  await alterRecord(env, raised.id, { exhaustedAt: longAgo });
  await alterRecord(env, untouched.id, { createdAt: longAgo });
  const patched = await request("/api/files/" + raised.id, { method: "PATCH", json: { maxDownloads: 5 } });
  assert.equal(patched.status, 200);
  assert.equal((await readRecord(env, META + raised.id)).value.exhaustedAt, null);

  assert.equal((await cleanup(env)).deleted, 2);
  assert.equal(await env.FILES.head(DATA + used.id), null); assert.equal(await env.FILES.head(DATA + legacy.id), null);
  for (const file of [raised, unlimited, untouched]) assert.ok(await env.FILES.head(DATA + file.id));
  assert.equal((await request("/api/files/" + used.id)).status, 404);
});

test("cleanup finds deletable files through indexes instead of scanning every file", async () => {
  const { env, upload } = fixture();
  await upload("x");
  const plans = [];
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = sql => {
    if (sql.includes("UNION ALL")) plans.push(...env.DB.db.prepare("EXPLAIN QUERY PLAN " + sql).all("a", "b", 0).map(row => row.detail));
    return prepare(sql);
  };
  await cleanup(env);
  const reads = plans.filter(detail => /^(SCAN|SEARCH) /.test(detail));
  assert.equal(reads.length, 3);
  for (const index of ["records_deleting", "records_expiry", "records_exhausted"]) {
    assert.ok(reads.some(detail => detail.includes("USING INDEX " + index)), index + " unused: " + reads.join("; "));
  }
});

test("cleanup aborts expired upload sessions and removes their parts", async () => {
  const { env, request } = fixture();
  const task = (await (await request("/api/uploads", { method: "POST", json: { name: "x", size: 3 } })).json()).data;
  await request("/api/uploads/" + task.id + "/parts/1", { method: "PUT", body: "abc" });
  const { value: record } = await readRecord(env, SESSIONS + task.id);
  record.deadline = Date.now() - 1;
  await writeRecord(env, SESSIONS + task.id, record);
  assert.equal((await cleanup(env)).aborted, 1); assert.equal(env.FILES.uploads.size, 0);
});

test("cleanup prunes expired handoff revision snapshots while preserving completed handoffs and pending history", async () => {
  const { env, request, upload } = fixture();
  env.HANDOFF_HISTORY_RETENTION_SECONDS = "0";
  const resultFile = await upload("done.txt");
  const created = (await (await request("/api/handoffs", { method: "POST", json: { instruction: "v1 方案" } })).json()).data;
  await request("/api/handoffs/" + created.id, { method: "PATCH", json: { expectedRevision: 1, instruction: "v2 方案", summary: "重构" } });
  await request("/api/handoffs/" + created.id + "/claim", { method: "POST", json: {} });
  await request("/api/handoffs/" + created.id + "/complete", { method: "POST", json: { resultFileIds: [resultFile.id] } });
  const pending = (await (await request("/api/handoffs", { method: "POST", json: { instruction: "待办 v1" } })).json()).data;
  await request("/api/handoffs/" + pending.id, { method: "PATCH", json: { expectedRevision: 1, summary: "待办意见" } });

  const stats = await cleanup(env);
  assert.equal(stats.prunedRevisions, 2);
  assert.equal((await (await request("/api/handoffs/" + created.id)).json()).data.status, "completed");
  assert.equal((await (await request("/api/handoffs/" + created.id + "/revisions")).json()).data.items.length, 0);
  assert.equal((await (await request("/api/handoffs/" + pending.id + "/revisions")).json()).data.items.length, 2);
});

test("provided SDK can upload, list, extend and delete against the backend contract", async () => {
  const { env } = fixture();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers); headers.set("authorization", "Bearer " + env.ADMIN_API_TOKEN);
    return worker.fetch(new Request(url, { ...init, headers }), env);
  };
  try {
    const client = createClient("https://files.example.com"), progress = [];
    const file = await client.upload(new File(["sdk works"], "示例.epub"), { maxDownloads: 4, onProgress: value => progress.push(value.percent) });
    assert.deepEqual(progress, [0, 100]); assert.equal(file.maxDownloads, 4);
    assert.equal((await client.list()).items[0].id, file.id);
    assert.equal((await client.update(file.id, { extendSeconds: 3600 })).url, file.url);
    await client.remove(file.id); assert.equal((await client.list()).items.length, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("frontend grouping, exact expiration and explicit counter reset persist on the server", async () => {
  const { request, upload } = fixture();
  const exact = new Date(Date.now() + 600000).toISOString();
  const file = await upload("grouped", { folder: "小说/待看", expiresAt: exact, maxDownloads: 1 });
  assert.equal(file.folder, "小说/待看"); assert.equal(file.expiresAt, exact);
  await request(new URL(file.url).pathname, { auth: false });
  const reset = await request("/api/files/" + file.id, { method: "PATCH", json: { resetDownloads: true, expiresAt: exact } });
  const data = (await reset.json()).data;
  assert.equal(data.downloads, 0); assert.equal(data.expiresAt, exact); assert.equal(data.url, file.url);
  assert.equal((await request(new URL(file.url).pathname, { auth: false })).status, 200);
});

test("unconfigured deployments still serve the frontend and report unavailable API", async () => {
  const env = { ASSETS: { fetch: async () => new Response("<html>Batonbox</html>", { headers: { "content-type": "text/html" } }) } };
  const root = await worker.fetch(new Request("https://files.example.com/"), env);
  assert.equal(root.status, 200); assert.match(await root.text(), /Batonbox/);
  assert.equal((await worker.fetch(new Request("https://files.example.com/api/session"), env)).status, 503);
});

test("expired browser downloads show a readable page while API clients receive JSON", async () => {
  const { request, upload, env } = fixture(); const file = await upload();
  await alterRecord(env, file.id, { expiresAt: Date.now() - 1 });
  const path = new URL(file.url).pathname;
  const browser = await request(path, { auth: false, headers: { accept: "text/html" } });
  assert.equal(browser.status, 410); assert.match(browser.headers.get("content-type"), /text\/html/);
  assert.match(await browser.text(), /分享链接已过期/);
  const api = await request(path, { auth: false });
  assert.equal((await api.json()).error.code, "FILE_EXPIRED");
});

test("dashboard pages search, filter and sort across the full library with global totals", async () => {
  const { env, request } = fixture();
  const now = Date.now();
  for (let i = 0; i < 55; i++) {
    const id = String(i).padStart(10, "0") + "-" + "0".repeat(32);
    await writeRecord(env, META + id, {id, name:i === 0 ? "封面.png" : i + ".txt", folder:"样本",
      state:"ready", contentType:"application/octet-stream", size:i, createdAt:now + i,
      downloads:i, maxDownloads:null, expiresAt:i === 0 ? now - 1000 : null});
  }
  const list = async query => (await (await request("/api/dashboard?" + query)).json()).data;
  const first = await list("sort=size_desc"), second = await list("sort=size_desc&page=1");
  assert.deepEqual([first.items.length, first.hasMore, second.items.length, second.hasMore],[50,true,5,false]);
  assert.equal(first.items[0].size,54);
  assert.equal(new Set([...first.items,...second.items].map(f => f.id)).size,55);
  const matches = await list("q=image&filter=expired");
  assert.equal(matches.items[0].name,"封面.png");
  assert.equal(matches.totals.total,55);
  assert.equal(matches.totals.permanent,54);
  assert.equal((await list("q=image&filter=active")).items.length,0);
  assert.equal((await request("/api/dashboard",{auth:false})).status,401);
});

test("SDK retries a transient R2 failure on the same part and stops on missing upload", async t => {
  const {env} = fixture();
  const attempts = [];
  let missing = false;
  const resume = env.FILES.resumeMultipartUpload.bind(env.FILES);
  env.FILES.resumeMultipartUpload = (key,id) => {
    const handle = resume(key,id), put = handle.uploadPart;
    handle.uploadPart = (part,body) => {
      attempts.push([id,part]);
      if (missing) throw Error("The specified multipart upload does not exist. (10024)");
      if (part === 2 && attempts.length === 2) throw Error("Temporary R2 failure");
      return put(part,body);
    };
    return handle;
  };
  t.mock.method(globalThis,"fetch", (url,init) => {
    const headers = new Headers(init.headers);
    headers.set("authorization","Bearer " + env.ADMIN_API_TOKEN);
    return worker.fetch(new Request(url,{...init,headers}),env);
  });
  const client = createClient("https://files.example.com");
  const file = await client.upload(new File([new Uint8Array(PART_BYTES + 1)],"binary"));
  assert.equal(file.size,PART_BYTES + 1);
  assert.deepEqual(attempts.map(a => a[1]),[1,2,2]);
  assert.equal(new Set(attempts.map(a => a[0])).size,1);
  missing = true;
  await assert.rejects(client.upload(new File(["x"],"x")), error => error.status === 410);
  assert.equal(attempts.length,4);
});

function accountFixture() {
  const context = fixture(), { request } = context;
  const post = (path, json, ip = "203.0.113.1", headers = {}) => request(path,
    { auth: false, method: "POST", json, headers: { "cf-connecting-ip": ip, ...headers } });
  const invite = async () => (await (await request("/api/invites", { method: "POST" })).json()).data.code;
  const register = (code, username, password, ip) => post("/api/auth/register", { code, username, password }, ip);
  const login = (username, password, ip, headers) => post("/api/auth/password", { username, password }, ip, headers);
  const browser = response => ({ auth: false, headers: { cookie: response.headers.getSetCookie()[0].split(";")[0] } });
  const passwordLogin = async () => (await (await request("/api/session", { auth: false })).json()).data.passwordLogin;
  return { ...context, invite, register, login, browser, passwordLogin };
}

test("an invite code creates one lite account; codes are single-use, expire and can be revoked", async () => {
  const { env, request, invite, register, login, browser, passwordLogin } = accountFixture();
  assert.equal(await passwordLogin(), false);
  assert.equal((await request("/api/invites", { auth: false, method: "POST" })).status, 401);
  const code = await invite();
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(await passwordLogin(), true);

  for (const [badCode, username, password, status, error] of [
    ["AAAA-BBBB-CCCC", "travel", "correct horse", 400, "INVALID_INVITE"], [undefined, "travel", "correct horse", 400, "INVALID_INVITE"],
    [code, "a", "correct horse", 400, "INVALID_USERNAME"], [code, "bad name", "correct horse", 400, "INVALID_USERNAME"], [code, "..", "correct horse", 400, "INVALID_USERNAME"],
    [code, ".hidden", "correct horse", 400, "INVALID_USERNAME"],
    [code, "travel", "short", 400, "INVALID_PASSWORD"], [code, "travel", 12345678, 400, "INVALID_PASSWORD"]]) {
    const denied = await register(badCode, username, password, '203.0.113.8');
    assert.equal(denied.status, status); assert.equal((await denied.json()).error.code, error);
    assert.equal(denied.headers.get("set-cookie"), null);
  }
  // Codes are accepted in lowercase and without dashes.
  const created = await register(code.toLowerCase().replaceAll("-", " "), "Travel", "correct horse");
  assert.equal(created.status, 201);
  assert.deepEqual((await (await request("/api/session", browser(created))).json()).data.user, { sub: "account:travel", name: "Travel", limited: true });
  assert.equal((await register(code, "second", "correct horse")).status, 400);

  // Usernames are unique regardless of case, and a taken name leaves the invite usable.
  const next = await invite();
  assert.equal((await register(next, "TRAVEL", "another password")).status, 409);
  assert.equal((await register(next, "guest", "another password")).status, 201);
  assert.equal((await login("travel", "correct horse")).status, 200);
  assert.equal((await login("travel", "another password")).status, 401);

  const expiring = await invite(), revoked = await invite();
  const list = async () => (await (await request("/api/accounts")).json()).data;
  assert.deepEqual((await list()).accounts.map(account => account.username).sort(), ["Travel", "guest"]);
  assert.deepEqual((await list()).invites.map(item => item.code).sort(), [expiring, revoked].sort());
  assert.equal((await request("/api/invites/" + revoked, { method: "DELETE" })).status, 200);
  assert.equal((await register(revoked, "third", "correct horse", "203.0.113.9")).status, 400);
  await env.DB.prepare("UPDATE records SET body = json_set(body, '$.validUntil', ?1) WHERE key LIKE '%/auth/invites/%'").bind(Date.now() - 1).run();
  assert.equal((await register(expiring, "third", "correct horse", "203.0.113.9")).status, 400);
  assert.deepEqual((await list()).invites, []);
  await cleanup(env);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%/auth/invites/%'").first()).n, 0);
  // Stored passwords are salted hashes.
  const stored = (await env.DB.prepare("SELECT body FROM records WHERE key LIKE '%/auth/accounts/travel'").first()).body;
  assert.ok(!stored.includes("correct horse"));
});

test("only one of two simultaneous registrations with the same invite succeeds", async () => {
  const { env, invite, register, login } = accountFixture();
  const code = await invite();
  const results = await Promise.all([register(code, "first", "correct horse"), register(code, "second", "correct horse")]);
  assert.deepEqual(results.map(response => response.status).sort(), [201, 400]);
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%/auth/accounts/%'").first()).n, 1);
  const winner = results[0].status === 201 ? "first" : "second", loser = winner === "first" ? "second" : "first";
  assert.equal((await login(winner, "correct horse")).status, 200);
  assert.equal((await login(loser, "correct horse")).status, 401);
});

test("a lite account can use files and the clipboard but not handoffs, agent pages or account management", async () => {
  const { env, request, invite, register, login, browser } = accountFixture();
  const lite = browser(await register(await invite(), "travel", "correct horse"));
  for (const [username, password] of [["travel", "wrong password"], ["other", "correct horse"], [undefined, undefined], ["travel", ["correct horse"]]]) {
    const denied = await login(username, password);
    assert.equal(denied.status, 401); assert.equal(denied.headers.get("set-cookie"), null);
  }
  assert.equal((await login("travel", "correct horse", "203.0.113.1", { origin: "https://evil.example" })).status, 403);

  const call = (path, init = {}) => request(path, { ...lite, ...init });
  const created = await call("/api/uploads", { method: "POST", json: { name: "a.txt", size: 2 } });
  assert.equal(created.status, 201);
  const task = (await created.json()).data;
  const part = (await (await call("/api/uploads/" + task.id + "/parts/1", { method: "PUT", body: "hi" })).json()).data;
  const file = (await (await call("/api/uploads/" + task.id + "/complete", { method: "POST", json: { parts: [part] } })).json()).data;
  assert.equal((await (await call("/api/dashboard")).json()).data.items.length, 1);
  assert.equal(await (await request(new URL(file.url).pathname, { auth: false })).text(), "hi");
  assert.equal((await call("/api/files/" + file.id, { method: "PATCH", json: { maxDownloads: 5 } })).status, 200);
  assert.equal((await call("/api/files/" + file.id, { method: "DELETE" })).status, 200);
  const saved = await call("/api/clipboard", { method: "PUT", json: { text: "note", version: 0 } });
  assert.equal(saved.status, 200); assert.equal((await saved.json()).data.updatedBy, "travel");

  for (const [path, init] of [["/api/handoffs", {}], ["/api/handoffs", { method: "POST", json: { title: "x" } }],
    ["/api/handoffs/abc", {}], ["/api/handoffs/abc/claim", { method: "POST" }], ["/api/accounts", {}],
    ["/api/invites", { method: "POST" }], ["/api/accounts/travel", { method: "DELETE" }], ["/api/invites/AAAA-BBBB-CCCC", { method: "DELETE" }]]) {
    const denied = await call(path, init);
    assert.equal(denied.status, 403, path); assert.equal((await denied.json()).error.code, "ACCOUNT_LIMITED");
  }
  // Agent authorization pages resolve their user through currentUser.
  assert.equal(await currentUser(new Request("https://files.example.com/agent/grants", { headers: lite.headers }), env), null);

  // Deleting the account ends its sessions and its password; the same name registered again is a different account.
  assert.equal((await request("/api/accounts/Travel", { method: "DELETE" })).status, 200);
  assert.equal((await call("/api/files")).status, 401);
  assert.equal((await login("travel", "correct horse")).status, 401);
  assert.equal((await register(await invite(), "travel", "correct horse")).status, 201);
  assert.equal((await call("/api/files")).status, 401);
});

test("login and invite guesses are limited per address and overall, and cleanup drops old counters", async () => {
  const { env, invite, register, login } = accountFixture();
  const code = await invite();
  assert.equal((await register(code, "travel", "correct horse", "203.0.113.7")).status, 201);
  for (let i = 0; i < 5; i++) assert.equal((await login("travel", "guess number " + i)).status, 401);
  for (let i = 0; i < 5; i++) assert.equal((await register("AAAA-BBBB-CC" + (22 + i), "x" + i, "correct horse")).status, 400);
  const locked = await login("travel", "correct horse");
  assert.equal(locked.status, 429); assert.equal(locked.headers.get("set-cookie"), null);
  assert.ok(Number(locked.headers.get("retry-after")) > 0 && Number(locked.headers.get("retry-after")) <= 900);
  assert.equal((await register(await invite(), "blocked", "correct horse")).status, 429);
  assert.equal((await login("travel", "correct horse", "203.0.113.2")).status, 200);

  // 50 attempts from any mix of addresses lock password login and registration for everyone.
  for (let i = 0; i < 38; i++) assert.equal((await login("travel", "guess", "198.51.100." + i)).status, 401);
  assert.equal((await login("travel", "correct horse", "203.0.113.3")).status, 429);

  const counters = () => env.DB.prepare("SELECT key FROM records WHERE key LIKE '%/logins/%'").all();
  assert.equal((await counters()).results.length, 43);
  await env.DB.prepare("UPDATE records SET body = json_set(body, '$.resetAt', ?1) WHERE key LIKE '%/logins/%' AND key NOT LIKE '%203.0.113.2'")
    .bind(Date.now() - 1).run();
  assert.equal((await login("travel", "correct horse")).status, 200);
  await cleanup(env);
  assert.deepEqual((await counters()).results.map(row => row.key.split("/").at(-1)).sort(), ["all", "ip:203.0.113.1", "ip:203.0.113.2"]);
});

test("safeNext only allows same-origin allowlisted admin pages", () => {
  const origin = "https://files.example.com";
  const ok = [
    ["/collaboration", "/collaboration"],
    ["/collaboration?folder=%E4%B8%AD%E6%96%87", "/collaboration?folder=%E4%B8%AD%E6%96%87"],
    ["/collaboration.html?folder=x&a=b", "/collaboration.html?folder=x&a=b"],
    ["/agent/authorize?client_id=q&redirect_uri=https%3A%2F%2Fqa.example.test%2Fcb&state=x",
      "/agent/authorize?client_id=q&redirect_uri=https%3A%2F%2Fqa.example.test%2Fcb&state=x"],
    ["/agent/grants", "/agent/grants"],
    ["/collaboration?x=https%3A%2F%2Fevil.example.com", "/collaboration?x=https%3A%2F%2Fevil.example.com"],
  ];
  for (const [input, expected] of ok) assert.equal(safeNext(input, origin), expected, input);
  const bad = ["//evil.example.com/x", "/\\evil", "/\\\\evil", "https://evil.example.com/collaboration",
    "https://files.example.com/collaboration", "/other", "/collaboration/", "/agent/authorize/",
    "/collaboration/../x", "/%63ollaboration", "/collaborationx", "/COLLABORATION", "", null, 42,
    "/" + "x".repeat(2100)];
  for (const input of bad) assert.equal(safeNext(input, origin), null, JSON.stringify(input));
});

test("Google login carries an allowlisted next into the signed returnTo", async () => {
  const { env, request } = fixture();
  const returnTo = async response => {
    const cookie = response.headers.getSetCookie().find(c => c.startsWith("__Host-r2links_oauth="));
    return (await verifyValue(cookie.split(";")[0].split("=")[1], env, "oauth")).returnTo;
  };
  const next = "/agent/authorize?client_id=qa&redirect_uri=https%3A%2F%2Fqa.example.test%2Fcb";
  const valid = await request("/api/auth/google?next=" + encodeURIComponent(next), { auth: false });
  assert.equal(await returnTo(valid), next);
  for (const bad of ["//evil.example.com/collaboration", "https://evil.example.com/x", "/api/files", "/collaboration/"]) {
    const response = await request("/api/auth/google?next=" + encodeURIComponent(bad), { auth: false });
    assert.equal(await returnTo(response), "/", bad);
  }
  const legacy = await request("/api/auth/google?view=collaboration&folder=" + encodeURIComponent("组A"), { auth: false });
  assert.equal(await returnTo(legacy), "/collaboration.html?folder=" + encodeURIComponent("组A"));
});

test("GET /api/folders requires a real session and merges every folder source", async () => {
  const { env, request, upload } = fixture();
  assert.equal((await request("/api/folders", { auth: false })).status, 401);
  assert.equal((await request("/api/folders")).status, 401, "bearer-only token gets no enumeration");
  assert.equal((await request("/api/folders", { method: "POST", json: {} })).status, 404);

  const adminCookie = async sub => "__Host-r2links_session=" + await signValue(
    { purpose: "session", exp: Date.now() + 600000, user: { sub, email: "owner@example.com", name: "Admin", epoch: null } }, env);
  const browser = { auth: false, headers: { cookie: await adminCookie("admin-sub") } };

  await upload("a", { folder: '项目/"引号" A' });
  await upload("b", { folder: "中文 组" });
  await upload("c");                        // ungrouped: "" must never be a candidate
  await writeRecord(env, ROOT + "clipboards/" + JSON.stringify("  前后空格  "), { text: "x" });
  await writeRecord(env, ROOT + "handoffs/" + JSON.stringify("交接组") + "/id1", { folder: "交接组" });
  // handoff-revisions sorts before handoffs/ and must not leak its folder.
  await writeRecord(env, ROOT + "handoff-revisions/" + JSON.stringify("修订组") + "/id1/000001", { folder: "修订组" });

  const folders = async (init = browser) => (await (await request("/api/folders", init)).json()).data.items;
  let items = await folders();
  assert.deepEqual(items, ["  前后空格  ", "交接组", "中文 组", '项目/"引号" A'].sort());
  assert.ok(!items.includes("修订组") && !items.includes(""));

  // OAuth grant folders page through every cursor and are looked up only by the caller's sub.
  const calls = [];
  env.OAUTH_PROVIDER = { listUserGrants: async (sub, { limit, cursor }) => {
    calls.push({ sub, limit, cursor });
    if (sub === "admin-sub") {
      if (!cursor) return { items: [{ metadata: { folder: "共享组" } }, { metadata: { folder: "中文 组" } },
        { metadata: { folder: "" } }, { metadata: {} }], cursor: "p2" };
      return { items: [{ metadata: { folder: "第二页组" } }], cursor: null };
    }
    return { items: [{ metadata: { folder: "外人组" } }], cursor: null };
  } };
  items = await folders();
  assert.deepEqual(items, ["  前后空格  ", "交接组", "中文 组", "共享组", "第二页组", '项目/"引号" A'].sort());
  assert.ok(calls.length === 2 && calls.every(c => c.sub === "admin-sub" && c.limit === 30));

  // A second admin gets own grant folders, never the first admin's.
  env.ALLOWED_EMAILS = "owner@example.com,other@example.com";
  const other = { auth: false, headers: { cookie: await adminCookie("other-sub") } };
  env.OAUTH_PROVIDER.listUserGrants = async sub => sub === "other-sub"
    ? { items: [{ metadata: { folder: "外人组" } }], cursor: null }
    : { items: [], cursor: null };
  const otherItems = await folders(other);
  assert.ok(otherItems.includes("外人组") && !otherItems.includes("第二页组"));

  // Limited accounts see file and clipboard folders only — no handoffs or grants.
  const invite = await request("/api/invites", { method: "POST" });
  const code = (await invite.json()).data.code;
  const lite = await request("/api/auth/register", { method: "POST", auth: false,
    json: { code, username: "liteuser", password: "correct horse" } });
  assert.equal(lite.status, 201);
  const liteBrowser = { auth: false, headers: { cookie: lite.headers.getSetCookie()[0].split(";")[0] } };
  const liteItems = await folders(liteBrowser);
  assert.ok(liteItems.includes("中文 组") && liteItems.includes("  前后空格  "));
  assert.ok(!liteItems.includes("交接组") && !liteItems.includes("第二页组") && !liteItems.includes("外人组"));
});

test("GET /api/folders dedupes across sources and truncates at 50", async () => {
  const { env, request } = fixture();
  const browser = { auth: false, headers: { cookie: "__Host-r2links_session=" + await signValue(
    { purpose: "session", exp: Date.now() + 600000, user: { sub: "s", email: "owner@example.com", name: "A", epoch: null } }, env) } };
  for (let i = 0; i < 60; i++) {
    const name = "组" + String(i).padStart(2, "0");
    await writeRecord(env, ROOT + "handoffs/" + JSON.stringify(name) + "/x" + i, { folder: name });
    await writeRecord(env, ROOT + "clipboards/" + JSON.stringify(name), { text: "x" });
  }
  const items = (await (await request("/api/folders", browser)).json()).data.items;
  assert.equal(items.length, 50);
  assert.deepEqual(items, [...items].sort());
});

test("oauthUserId encodes the OAuth user id; a local-owner session lists grants by the encoded sub", async () => {
  const { env, request } = fixture();
  assert.equal(oauthUserId("local:owner"), "local%3Aowner");
  assert.equal(oauthUserId("109837463"), "109837463");
  assert.ok(!oauthUserId("local:owner").includes(":"));

  await writeRecord(env, OWNERS + "local:owner",
    { local: true, name: "管理员", epoch: "e1", createdAt: Date.now() });
  const browser = { auth: false, headers: { cookie: "__Host-r2links_session=" + await signValue(
    { purpose: "session", exp: Date.now() + 600000,
      user: { sub: "local:owner", name: "管理员", local: true, epoch: "e1" } }, env) } };
  const seen = [];
  env.OAUTH_PROVIDER = { listUserGrants: async (sub) => {
    seen.push(sub);
    return { items: [{ metadata: { folder: "本地授权组" } }], cursor: null };
  } };
  const items = (await (await request("/api/folders", browser)).json()).data.items;
  assert.deepEqual(seen, ["local%3Aowner"]);
  assert.ok(items.includes("本地授权组"));
});
