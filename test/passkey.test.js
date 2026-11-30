import test from "node:test";
import assert from "node:assert/strict";
import worker, { signValue, readRecord, writeRecord, ROOT } from "../src/worker.js";
import { MemoryR2 } from "./memory-r2.js";
import { SqliteD1 } from "./sqlite-d1.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ORIGIN = "https://files.example.com";
const SETUP_TOKEN = "setup-token-for-tests-16plus";

function fixture({ google = false, setupToken = SETUP_TOKEN, synced = false } = {}) {
  const env = { FILES: new MemoryR2(), DB: new SqliteD1(),
    SESSION_SECRET: "session-secret-for-tests-at-least-32-chars",
    ADMIN_API_TOKEN: "test-api-token-for-tests-at-least-32-chars" };
  if (setupToken !== null) env.SETUP_TOKEN = setupToken;
  if (google) Object.assign(env, { GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", ALLOWED_EMAILS: "owner@example.com" });
  const authenticator = new SoftAuthenticator({ synced });
  async function request(path, { json, headers = {}, ...init } = {}) {
    const h = new Headers(headers);
    if (json !== undefined) h.set("content-type", "application/json");
    return worker.fetch(new Request(ORIGIN + path, { ...init, headers: h,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }), env);
  }
  const cookieOf = (response, name) =>
    response.headers.getSetCookie().find(c => c.startsWith(name + "="))?.split(";")[0];
  async function setupOptions(body = { token: SETUP_TOKEN }, headers = {}) {
    const response = await request("/api/setup/passkey/options", { method: "POST", json: body, headers });
    return { response, cookie: cookieOf(response, "__Host-r2links_webauthn") };
  }
  async function setupVerify(cookie, creation) {
    return request("/api/setup/passkey/verify", { method: "POST",
      json: { response: creation }, headers: { cookie } });
  }
  // Full first-run setup: returns the owner session cookie.
  async function setup(name) {
    const { response, cookie } = await setupOptions({ token: SETUP_TOKEN, name });
    assert.equal(response.status, 200);
    const options = (await response.json()).data;
    const creation = await authenticator.create(options, { origin: ORIGIN });
    const verify = await setupVerify(cookie, creation);
    assert.equal(verify.status, 200);
    return cookieOf(verify, "__Host-r2links_session");
  }
  async function passkeyLogin() {
    const optionsResponse = await request("/api/auth/passkey/options", { method: "POST" });
    const options = (await optionsResponse.json()).data;
    const cookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const assertion = await authenticator.get(options, { origin: ORIGIN });
    const verify = await request("/api/auth/passkey/verify", { method: "POST",
      json: { response: assertion }, headers: { cookie } });
    return verify;
  }
  return { env, request, authenticator, setup, setupOptions, setupVerify, passkeyLogin, cookieOf };
}

test("session flags reflect a no-Google unconfigured deployment", async () => {
  const { request } = fixture();
  const data = (await (await request("/api/session")).json()).data;
  assert.equal(data.googleLogin, false);
  assert.equal(data.passkeyLogin, false);
  assert.equal(data.setupRequired, true);
  assert.equal(data.setupAvailable, true);
  assert.equal(data.loginUrl, null);
  assert.equal(data.passwordLogin, false);
  const missing = fixture({ setupToken: null });
  assert.equal((await (await missing.request("/api/session")).json()).data.setupAvailable, false);
  const short = fixture({ setupToken: "too-short" });
  assert.equal((await (await short.request("/api/session")).json()).data.setupAvailable, false);
  // After setup, setupRequired flips off and passkeyLogin on.
  const context = fixture();
  await context.setup();
  const after = (await (await context.request("/api/session")).json()).data;
  assert.equal(after.setupRequired, false);
  assert.equal(after.passkeyLogin, true);
});

test("Google endpoints 404 when Google login is disabled", async () => {
  const { request } = fixture();
  for (const path of ["/api/auth/google", "/api/auth/google/callback?code=x&state=y"]) {
    const response = await request(path);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "GOOGLE_DISABLED");
  }
});

test("setup token is rate-limited and wrong tokens are rejected", async () => {
  const { setupOptions } = fixture();
  const ip = { "cf-connecting-ip": "203.0.113.99" };
  const unavailable = fixture({ setupToken: null });
  assert.equal((await unavailable.setupOptions()).response.status, 404);
  for (let n = 0; n < 10; n++) {
    const { response } = await setupOptions({ token: "wrong-token-value" }, ip);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, "INVALID_SETUP_TOKEN");
  }
  const limited = await setupOptions({ token: SETUP_TOKEN }, ip);
  assert.equal(limited.response.status, 429);
  // A different IP is not limited.
  assert.equal((await setupOptions({ token: SETUP_TOKEN }, { "cf-connecting-ip": "203.0.113.100" })).response.status, 200);
});

test("first-run setup creates the local owner and a working session; recovery adds passkeys", async () => {
  const { env, request, setup, setupOptions, setupVerify, authenticator, cookieOf } = fixture();
  const session = await setup();
  assert.ok(session);
  assert.equal((await request("/api/files", { headers: { cookie: session } })).status, 200);
  const owner = await readRecord(env, ROOT + "owners/local:owner");
  assert.equal(owner.value.local, true);
  assert.equal(owner.value.name, "管理员");
  assert.equal((await request("/api/passkeys", { headers: { cookie: session } })).status, 200);
  const list = (await (await request("/api/passkeys", { headers: { cookie: session } })).json()).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].label, "通行密钥");
  assert.ok(list[0].createdAt);

  // Recovery: the token still works and adds a second passkey to the same owner.
  const { response, cookie } = await setupOptions({ token: SETUP_TOKEN, name: "别的名字" });
  assert.equal(response.status, 200);
  const creation = await authenticator.create((await response.json()).data, { origin: ORIGIN });
  const verify = await setupVerify(cookie, creation);
  assert.equal(verify.status, 200);
  const after = await readRecord(env, ROOT + "owners/local:owner");
  assert.equal(after.value.name, "管理员", "recovery keeps the original owner record");
  const keys = (await (await request("/api/passkeys", { headers: { cookie: session } })).json()).data;
  assert.equal(keys.length, 2);
});

test("discoverable passkey login works and updates the counter", async () => {
  const { env, request, setup, setupOptions, passkeyLogin, authenticator } = fixture();
  await setup();
  const first = await passkeyLogin();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).data.authenticated, true);
  const credentialId = [...authenticator.credentials.keys()][0];
  const stored = await readRecord(env, ROOT + "passkeys/" + credentialId);
  assert.equal(stored.value.counter, 1);
  assert.ok(stored.value.lastUsedAt);
  const second = await passkeyLogin();
  assert.equal(second.status, 200);
  assert.equal((await readRecord(env, ROOT + "passkeys/" + credentialId)).value.counter, 2);
  // A credential the server never registered → 401 PASSKEY_UNKNOWN.
  authenticator.credentials.clear();
  const unregistered = await setupOptions();
  await authenticator.create((await unregistered.response.json()).data, { origin: ORIGIN });
  const unknown = await passkeyLogin();
  assert.equal(unknown.status, 401);
  assert.equal((await unknown.json()).error.code, "PASSKEY_UNKNOWN");
});

test("wrong origin, wrong challenge kind and expired challenges are rejected", async () => {
  const { env, request, setupOptions, setupVerify, authenticator, setup, passkeyLogin } = fixture();
  const { response, cookie } = await setupOptions();
  const options = (await response.json()).data;
  const evil = await authenticator.create(options, { origin: "https://evil.example.com" });
  const rejected = await setupVerify(cookie, evil);
  assert.notEqual(rejected.status, 200);
  // The challenge cookie is single-use: a correct retry after a failure needs fresh options.
  const retry = await setupOptions();
  const good = await authenticator.create((await retry.response.json()).data, { origin: ORIGIN });
  assert.equal((await setupVerify(retry.cookie, good)).status, 200);

  // A login-kind cookie cannot verify a registration.
  const loginOptions = await request("/api/auth/passkey/options", { method: "POST" });
  const loginCookie = loginOptions.headers.getSetCookie()[0].split(";")[0];
  const creation = await authenticator.create((await (await setupOptions()).response.json()).data, { origin: ORIGIN });
  const wrongKind = await setupVerify(loginCookie, creation);
  assert.equal(wrongKind.status, 401);
  assert.equal((await wrongKind.json()).error.code, "WEBAUTHN_STATE_INVALID");

  // An expired challenge is rejected.
  const expired = await signValue({ purpose: "webauthn", kind: "register", challenge: "x",
    sub: "local:owner", setup: true, name: "管理员", exp: Date.now() - 1000 }, env);
  const stale = await setupVerify("__Host-r2links_webauthn=" + expired, creation);
  assert.equal(stale.status, 401);
});

test("passkey management: delete one of two, never the last; lite accounts get 403", async () => {
  const { request, setup, setupOptions, setupVerify, authenticator, env } = fixture();
  const session = await setup();
  const authed = { headers: { cookie: session } };
  // Last passkey deletion → 409.
  const list = async () => (await (await request("/api/passkeys", authed)).json()).data;
  const sole = (await list())[0];
  const blocked = await request("/api/passkeys/" + sole.id, { method: "DELETE", ...authed });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error.code, "LAST_PASSKEY");

  // Recovery adds a second passkey, then deletion succeeds.
  const { response, cookie } = await setupOptions();
  const creation = await authenticator.create((await response.json()).data, { origin: ORIGIN });
  assert.equal((await setupVerify(cookie, creation)).status, 200);
  assert.equal((await list()).length, 2);
  assert.equal((await request("/api/passkeys/" + sole.id, { method: "DELETE", ...authed })).status, 200);
  assert.equal((await list()).length, 1);
  // Cannot delete another user's passkey id that doesn't exist.
  assert.equal((await request("/api/passkeys/nonexistent", { method: "DELETE", ...authed })).status, 404);

  // Registering a passkey as a logged-in user works through /api/passkeys/options.
  const registerOptions = await request("/api/passkeys/options", { method: "POST", ...authed });
  assert.equal(registerOptions.status, 200);
  const registerCookie = registerOptions.headers.getSetCookie().find(c => c.startsWith("__Host-r2links_webauthn")).split(";")[0];
  const registration = await authenticator.create((await registerOptions.json()).data, { origin: ORIGIN });
  const registered = await request("/api/passkeys/verify", { method: "POST",
    json: { response: registration, label: "笔记本" }, headers: { cookie: session + "; " + registerCookie } });
  assert.equal(registered.status, 200);
  assert.equal((await list()).length, 2);
  assert.ok((await list()).some(k => k.label === "笔记本"));

  // Lite accounts get 403 on /api/passkeys*.
  const invite = await request("/api/invites", { method: "POST",
    headers: { authorization: "Bearer " + env.ADMIN_API_TOKEN } });
  const code = (await invite.json()).data.code;
  const lite = await request("/api/auth/register", { method: "POST", json: { code, username: "lite", password: "correct horse" } });
  assert.equal(lite.status, 201);
  const liteCookie = lite.headers.getSetCookie()[0].split(";")[0];
  for (const [path, method] of [["/api/passkeys", "GET"], ["/api/passkeys/options", "POST"]]) {
    assert.equal((await request(path, { method, headers: { cookie: liteCookie } })).status, 403);
  }
});

test("revoke-all keeps the local owner record intact and invalidates old cookies", async () => {
  const { env, request, setup, passkeyLogin, cookieOf } = fixture();
  const session = await setup();
  const authed = { headers: { cookie: session } };
  const revoke = await request("/api/session/revoke", { method: "POST", ...authed });
  assert.equal(revoke.status, 200);
  const owner = await readRecord(env, ROOT + "owners/local:owner");
  assert.equal(owner.value.local, true, "local flag survives revoke");
  assert.equal(owner.value.name, "管理员", "name survives revoke");
  assert.equal((await request("/api/files", authed)).status, 401, "old cookie is dead");
  const relogin = await passkeyLogin();
  assert.equal(relogin.status, 200, "passkey login still works after revoke");
});

test("MCP accepts the local owner principal and rejects it once the owner record is gone", async () => {
  const { env, setup } = fixture();
  await setup();
  const { mcp } = await import("../src/mcp.js");
  const call = () => mcp(new Request(ORIGIN + "/mcp", { method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
    env, { auth: { scope: ["files:read"] }, props: { sub: "local:owner", folder: "", agent: "qa", agentName: "QA" } });
  assert.equal((await call()).status, 200);
  // Removing the owner record revokes MCP access.
  const owner = await readRecord(env, ROOT + "owners/local:owner");
  await writeRecord(env, ROOT + "owners/local:owner", { ...owner.value, local: false });
  assert.equal((await call()).status, 403);
});

test("agent authorize redirects home with next when Google is disabled", async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { bundleWorker } = await import("./bundle.js");
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "src/index.js", contents: await bundleWorker("src/index.js") }],
    compatibilityDate: "2026-11-12", r2Buckets: ["FILES"], d1Databases: ["DB"], kvNamespaces: ["OAUTH_KV"],
    bindings: { SESSION_SECRET: "session-secret-for-tests-at-least-32-chars", SETUP_TOKEN },
  }));
  t.after(() => mf.dispose());
  const path = "/agent/authorize?client_id=qa&redirect_uri=https%3A%2F%2Fqa.example.test%2Fcb&state=x&code_challenge=abcdef&code_challenge_method=S256&response_type=code";
  const response = await mf.dispatchFetch(ORIGIN + path, { redirect: "manual" });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), "/?next=" + encodeURIComponent(path));
});

test("agent pages go straight to Google only when Google is the sole login method", async t => {
  const { Miniflare, convertV4MiniflareOptions } = await import("miniflare");
  const { bundleWorker } = await import("./bundle.js");
  const path = "/agent/authorize?client_id=qa&redirect_uri=https%3A%2F%2Fqa.example.test%2Fcb&state=x&code_challenge=abcdef&code_challenge_method=S256&response_type=code";
  const contents = await bundleWorker("src/index.js");
  const make = () => new Miniflare(convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: "src/index.js", contents }],
    compatibilityDate: "2026-11-12", r2Buckets: ["FILES"], d1Databases: ["DB"], kvNamespaces: ["OAUTH_KV"],
    bindings: { SESSION_SECRET: "session-secret-for-tests-at-least-32-chars", SETUP_TOKEN,
      GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "secret", ALLOWED_EMAILS: "owner@example.com" },
  }));
  const createRecords = db => db.prepare(
    "CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL CHECK (json_valid(body)), version INTEGER NOT NULL DEFAULT 1)").run();

  // Google-only deployment: unauthenticated /agent/authorize still jumps to Google.
  const googleOnly = make();
  t.after(() => googleOnly.dispose());
  await createRecords(await googleOnly.getD1Database("DB"));
  const toGoogle = await googleOnly.dispatchFetch(ORIGIN + path, { redirect: "manual" });
  assert.equal(toGoogle.status, 302);
  assert.equal(new URL(toGoogle.headers.get("location")).hostname, "accounts.google.com");

  // Mixed deployment (Google + an existing passkey): bounce through home with next instead.
  const mixed = make();
  t.after(() => mixed.dispose());
  const db = await mixed.getD1Database("DB");
  await createRecords(db);
  await db.prepare("INSERT INTO records (key, body, version) VALUES (?1, '{}', 1)")
    .bind("_r2links/v1/passkeys/qa-credential").run();
  const bounce = await mixed.dispatchFetch(ORIGIN + path, { redirect: "manual" });
  assert.equal(bounce.status, 302);
  assert.equal(bounce.headers.get("location"), "/?next=" + encodeURIComponent(path));
});

test("challenges are single-use: replayed setup, register and login verifies get exactly one success", async () => {
  const webauthnRows = async env =>
    (await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%logins/webauthn:%'").first()).n;

  // Setup verify replay, sequential and concurrent.
  for (const concurrent of [false, true]) {
    const context = fixture({ synced: true });
    const { response, cookie } = await context.setupOptions();
    const creation = await context.authenticator.create((await response.json()).data, { origin: ORIGIN });
    const attempts = () => context.request("/api/setup/passkey/verify", { method: "POST",
      json: { response: creation }, headers: { cookie } });
    const results = concurrent ? await Promise.all([attempts(), attempts()]) : [await attempts(), await attempts()];
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401], "setup replay " + (concurrent ? "concurrent" : "sequential"));
    assert.equal(await webauthnRows(context.env), 1, "the challenge is claimed exactly once");
  }

  // Register verify replay (logged-in owner adding a passkey), sequential and concurrent.
  for (const concurrent of [false, true]) {
    const context = fixture({ synced: true });
    const session = await context.setup();
    const optionsResponse = await context.request("/api/passkeys/options", { method: "POST", headers: { cookie: session } });
    const challenge = context.cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const creation = await context.authenticator.create((await optionsResponse.json()).data, { origin: ORIGIN });
    const attempts = () => context.request("/api/passkeys/verify", { method: "POST",
      json: { response: creation }, headers: { cookie: session + "; " + challenge } });
    const results = concurrent ? await Promise.all([attempts(), attempts()]) : [await attempts(), await attempts()];
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401], "register replay " + (concurrent ? "concurrent" : "sequential"));
    const keys = (await (await context.request("/api/passkeys", { headers: { cookie: session } })).json()).data;
    assert.equal(keys.length, 2, "one passkey added, not two");
  }

  // Login verify replay, sequential and concurrent. The synced authenticator always signs
  // counter 0, so a replayed assertion is still cryptographically valid; only the claimed
  // challenge row stops it.
  for (const concurrent of [false, true]) {
    const context = fixture({ synced: true });
    await context.setup();
    const optionsResponse = await context.request("/api/auth/passkey/options", { method: "POST" });
    const cookie = context.cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const assertion = await context.authenticator.get((await optionsResponse.json()).data, { origin: ORIGIN });
    const attempts = () => context.request("/api/auth/passkey/verify", { method: "POST",
      json: { response: assertion }, headers: { cookie } });
    const results = concurrent ? await Promise.all([attempts(), attempts()]) : [await attempts(), await attempts()];
    assert.deepEqual(results.map(r => r.status).sort(), [200, 401], "login replay " + (concurrent ? "concurrent" : "sequential"));
    assert.equal(results.filter(r => r.status === 200).length, 1);
    assert.equal(await webauthnRows(context.env), 2, "one row per claimed challenge (setup + login)");
  }
});

test("invalid proofs are refused before anything is written and clear the challenge cookie", async () => {
  const { env, request, setupOptions, setupVerify, authenticator, setup, cookieOf } = fixture();
  const webauthnRows = async () =>
    (await env.DB.prepare("SELECT count(*) AS n FROM records WHERE key LIKE '%logins/webauthn:%'").first()).n;
  const cleared = response => response.headers.getSetCookie()
    .some(c => c.startsWith("__Host-r2links_webauthn=") && c.includes("Max-Age=0"));

  const { response, cookie } = await setupOptions();
  const evil = await authenticator.create((await response.json()).data, { origin: "https://evil.example.com" });
  const badSetup = await setupVerify(cookie, evil);
  assert.equal(badSetup.status, 401);
  assert.equal((await badSetup.json()).error.code, "PASSKEY_INVALID");
  assert.ok(cleared(badSetup), "challenge cookie cleared");
  assert.equal(await webauthnRows(), 0, "an invalid proof claims nothing");

  await setup();
  const optionsResponse = await request("/api/auth/passkey/options", { method: "POST" });
  const loginCookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
  const wrongOrigin = await authenticator.get((await optionsResponse.json()).data, { origin: "https://evil.example.com" });
  const badLogin = await request("/api/auth/passkey/verify", { method: "POST",
    json: { response: wrongOrigin }, headers: { cookie: loginCookie } });
  assert.equal(badLogin.status, 401);
  assert.ok(cleared(badLogin), "challenge cookie cleared");
  assert.equal(await webauthnRows(), 1, "only the successful setup claimed a challenge");
});

test("a challenge that expires during login verification is refused without a session", async () => {
  const { env, request, authenticator, setup, cookieOf } = fixture();
  await setup();
  const optionsResponse = await request("/api/auth/passkey/options", { method: "POST" });
  const cookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
  const assertion = await authenticator.get((await optionsResponse.json()).data, { origin: ORIGIN });
  // Shift the clock forward once the login path reads the owner record, so the challenge
  // is past its five minutes by the time it would be consumed.
  const realPrepare = env.DB.prepare.bind(env.DB), realNow = Date.now;
  const ownerKey = ROOT + "owners/local:owner";
  let shifted = false;
  env.DB.prepare = sql => {
    const statement = realPrepare(sql);
    const inner = statement.bind;
    statement.bind = (...args) => {
      if (args[0] === ownerKey && !shifted) { shifted = true; Date.now = () => realNow() + 600000; }
      return inner(...args);
    };
    return statement;
  };
  try {
    const verify = await request("/api/auth/passkey/verify", { method: "POST",
      json: { response: assertion }, headers: { cookie } });
    assert.equal(verify.status, 401);
    assert.equal((await verify.json()).error.code, "WEBAUTHN_STATE_INVALID");
    assert.ok(shifted, "hook reached the owner read");
    assert.ok(!verify.headers.getSetCookie().some(c => c.startsWith("__Host-r2links_session=") && !c.includes("Max-Age=0")),
      "no session cookie issued");
  } finally {
    Date.now = realNow;
  }
});

test("a credential deleted or changed mid-login fails instead of issuing a session", async () => {
  for (const mode of ["delete", "bump"]) {
    const { env, request, authenticator, setup, cookieOf } = fixture();
    await setup();
    const credentialId = [...authenticator.credentials.keys()][0];
    const passkeyKey = ROOT + "passkeys/" + credentialId;
    const stored = await readRecord(env, passkeyKey);
    const optionsResponse = await request("/api/auth/passkey/options", { method: "POST" });
    const cookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const assertion = await authenticator.get((await optionsResponse.json()).data, { origin: ORIGIN });
    // Mutate the passkey row when the login path reads the owner record, after the snapshot read.
    const realPrepare = env.DB.prepare.bind(env.DB);
    const ownerKey = ROOT + "owners/local:owner";
    let fired = false, mutation;
    env.DB.prepare = sql => {
      const statement = realPrepare(sql);
      const inner = statement.bind;
      statement.bind = (...args) => {
        if (args[0] === ownerKey && !fired) {
          fired = true;
          mutation = mode === "delete"
            ? realPrepare("DELETE FROM records WHERE key = ?1").bind(passkeyKey).run()
            : writeRecord(env, passkeyKey, stored.value);
        }
        return inner(...args);
      };
      return statement;
    };
    const verify = await request("/api/auth/passkey/verify", { method: "POST",
      json: { response: assertion }, headers: { cookie } });
    await mutation;
    assert.equal(verify.status, 401, mode);
    assert.equal((await verify.json()).error.code, "PASSKEY_CHANGED", mode);
    assert.ok(fired, "hook ran for " + mode);
    assert.ok(!verify.headers.getSetCookie().some(c => c.startsWith("__Host-r2links_session=") && !c.includes("Max-Age=0")),
      "no session cookie issued for " + mode);
  }
});

test("racing deletes cannot drop the last two passkeys; foreign keys cannot crowd out the list", async () => {
  const { env, request, setup, setupOptions, setupVerify, authenticator } = fixture();
  const session = await setup();
  const authed = { headers: { cookie: session } };
  const { response, cookie } = await setupOptions();
  const creation = await authenticator.create((await response.json()).data, { origin: ORIGIN });
  assert.equal((await setupVerify(cookie, creation)).status, 200);
  const list = async () => (await (await request("/api/passkeys", authed)).json()).data;
  assert.equal((await list()).length, 2);

  // Concurrent deletes of both keys: one wins, the other sees LAST_PASSKEY.
  const [first, second] = (await list()).map(k => k.id);
  const results = await Promise.all([first, second].map(id =>
    request("/api/passkeys/" + id, { method: "DELETE", ...authed })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.equal((await results.find(r => r.status === 409).json()).error.code, "LAST_PASSKEY");
  assert.equal((await list()).length, 1);

  // 120 passkeys belonging to another principal, sorted before the owner's key, cannot push it out.
  const own = (await list())[0];
  let prefix = "-";
  while ((prefix + "o") >= own.id) prefix += "-";
  for (let n = 0; n < 120; n++) {
    await writeRecord(env, ROOT + "passkeys/" + prefix + "other-" + String(n).padStart(3, "0"),
      { id: prefix + "other-" + n, sub: "other-sub", user: { sub: "other-sub", local: true },
        publicKey: "", counter: 0, transports: [], label: "外人", createdAt: Date.now(), lastUsedAt: null });
  }
  const visible = await list();
  assert.equal(visible.length, 1);
  assert.equal(visible[0].id, own.id);
});

test("with Google enabled, a Google user's passkey dies with their whitelist membership", async () => {
  const { env, request, authenticator, cookieOf } = fixture({ google: true });
  const sessionData = (await (await request("/api/session")).json()).data;
  assert.equal(sessionData.googleLogin, true);
  assert.equal(sessionData.setupRequired, false);
  assert.ok(sessionData.loginUrl);
  // Mint a Google session directly (the cookie-minting pattern used across worker tests).
  const signed = await signValue({ purpose: "session", exp: Date.now() + 600000,
    user: { sub: "google-sub", email: "owner@example.com", name: "Owner", epoch: null } }, env);
  const authed = { headers: { cookie: "__Host-r2links_session=" + signed } };
  // The Google user registers a passkey.
  const optionsResponse = await request("/api/passkeys/options", { method: "POST", ...authed });
  assert.equal(optionsResponse.status, 200);
  const challenge = cookieOf(optionsResponse, "__Host-r2links_webauthn");
  const creation = await authenticator.create((await optionsResponse.json()).data, { origin: ORIGIN });
  assert.equal((await request("/api/passkeys/verify", { method: "POST",
    json: { response: creation }, headers: { cookie: authed.headers.cookie + "; " + challenge } })).status, 200);
  // Passkey login works while the email is whitelisted.
  const loginOptions = await request("/api/auth/passkey/options", { method: "POST" });
  const assertion = await authenticator.get((await loginOptions.json()).data, { origin: ORIGIN });
  const loginCookie = cookieOf(loginOptions, "__Host-r2links_webauthn");
  const login = await request("/api/auth/passkey/verify", { method: "POST",
    json: { response: assertion }, headers: { cookie: loginCookie } });
  assert.equal(login.status, 200);
  // Remove the email from the whitelist: passkey login → 403, existing sessions die.
  env.ALLOWED_EMAILS = "somebody-else@example.com";
  const loginOptions2 = await request("/api/auth/passkey/options", { method: "POST" });
  const assertion2 = await authenticator.get((await loginOptions2.json()).data, { origin: ORIGIN });
  const denied = await request("/api/auth/passkey/verify", { method: "POST",
    json: { response: assertion2 }, headers: { cookie: cookieOf(loginOptions2, "__Host-r2links_webauthn") } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "ACCOUNT_NOT_ALLOWED");
  assert.equal((await request("/api/files", authed)).status, 401);
});
