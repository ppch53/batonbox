import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker, { signValue, ROOT, readRecord, VERSION } from "../src/worker.js";
import { linuxdoId, linuxdoAllowlist, linuxdoEnabled, linuxdoIdentity } from "../src/linuxdo.js";
import { mcp } from "../src/mcp.js";
import { MemoryR2 } from "./memory-r2.js";
import { SqliteD1 } from "./sqlite-d1.js";
import { SoftAuthenticator } from "./soft-authenticator.js";

const ORIGIN = "https://files.example.com";
const SESSION_COOKIE = "__Host-r2links_session";
const LINUXDO_COOKIE = "__Host-r2links_linuxdo";
const SECRET = "session-secret-for-tests-at-least-32-chars";
const CLIENT_SECRET = "linuxdo-test-client-secret-not-real";
const ACCESS_TOKEN = "linuxdo-test-access-token-not-real";
const REAL_FETCH = globalThis.fetch;

function fixture({ linuxdo = true, google = false, allowed = "1189", publicBase = null } = {}) {
  const env = { FILES: new MemoryR2(), DB: new SqliteD1(), SESSION_SECRET: SECRET,
    ADMIN_API_TOKEN: "test-api-token-for-tests-at-least-32-chars" };
  if (linuxdo) Object.assign(env, { LINUXDO_CLIENT_ID: "linuxdo-test-client", LINUXDO_CLIENT_SECRET: CLIENT_SECRET,
    ALLOWED_LINUXDO_IDS: allowed });
  if (google) Object.assign(env, { GOOGLE_CLIENT_ID: "google-test-client", GOOGLE_CLIENT_SECRET: "google-test-secret",
    ALLOWED_EMAILS: "owner@example.com" });
  if (publicBase) env.PUBLIC_BASE_URL = publicBase;
  async function request(path, { json, headers = {}, origin = ORIGIN, ...init } = {}) {
    const h = new Headers(headers);
    if (json !== undefined) h.set("content-type", "application/json");
    return worker.fetch(new Request(origin + path, { ...init, headers: h,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}) }), env);
  }
  return { env, request };
}
function cookieOf(response, name) {
  return response.headers.getSetCookie().find(cookie => cookie.startsWith(name + "="))?.split(";")[0];
}
function decodeSigned(cookie) {
  return JSON.parse(Buffer.from(cookie.split("=")[1].split(".")[0], "base64url").toString());
}
async function sessionCookie(env, user, exp = Date.now() + 3600000) {
  return SESSION_COOKIE + "=" + await signValue({ purpose: "session", exp, user }, env);
}
function mockUpstream(t, respond) {
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return respond(input, init);
  };
  t.after(() => { globalThis.fetch = REAL_FETCH; });
  return calls;
}
function upstreamUser(overrides = {}) {
  return { id: 1189, username: "qa_linuxdo", name: "QA Linuxdo", active: true, silenced: false,
    email: "upstream-should-be-ignored@example.com", ...overrides };
}
function successfulUpstream(t, user = upstreamUser()) {
  return mockUpstream(t, input => {
    if (String(input) === "https://connect.linux.do/oauth2/token") return Response.json({ access_token: ACCESS_TOKEN });
    if (String(input) === "https://connect.linux.do/api/user") return Response.json(user);
    return new Response(null, { status: 404 });
  });
}
async function startLogin(ctx, path = "/api/auth/linuxdo", origin = ORIGIN) {
  const response = await ctx.request(path, { origin });
  assert.equal(response.status, 302);
  const target = new URL(response.headers.get("location"));
  return { response, target, state: target.searchParams.get("state"), cookie: cookieOf(response, LINUXDO_COOKIE) };
}
async function finishLogin(ctx, start, { state = start.state, code = "qa-code", cookie = start.cookie, error = null, omitCode = false } = {}) {
  const query = new URLSearchParams();
  if (!omitCode) query.set("code", code);
  if (state !== null) query.set("state", state);
  if (error) query.set("error", error);
  return ctx.request("/api/auth/linuxdo/callback?" + query, { headers: cookie ? { cookie } : {} });
}
async function completeLogin(ctx, t, user) {
  successfulUpstream(t, user);
  const start = await startLogin(ctx);
  const response = await finishLogin(ctx, start);
  assert.equal(response.status, 302);
  const session = cookieOf(response, SESSION_COOKIE);
  assert.ok(session);
  return { response, session };
}
function assertNoSecretLeak(response, text, consoleText) {
  const serialized = [response.status, response.statusText, ...response.headers.entries().map(([k, v]) => k + ": " + v), text].join("\n");
  assert.ok(!serialized.includes(CLIENT_SECRET), serialized);
  assert.ok(!serialized.includes(ACCESS_TOKEN), serialized);
  assert.ok(!consoleText.includes(CLIENT_SECRET), consoleText);
  assert.ok(!consoleText.includes(ACCESS_TOKEN), consoleText);
}
async function withCapturedConsole(run) {
  const output = [];
  const originals = ["error", "warn", "log", "info"].map(method => [method, console[method]]);
  for (const [method] of originals) console[method] = (...args) => output.push(args.map(String).join(" "));
  try { return { result: await run(), output: output.join("\n") }; }
  finally { for (const [method, original] of originals) console[method] = original; }
}

test("Linux.do configuration gates routes and session flags without affecting Google flags", async () => {
  const variants = [
    fixture({ linuxdo: false }),
    fixture({ linuxdo: false, google: false }),
  ];
  variants[1].env.LINUXDO_CLIENT_ID = "id-only";
  const noAllowlist = fixture({ linuxdo: true, allowed: "" });
  const invalidOnly = fixture({ linuxdo: true, allowed: "abc, 0, -1, 1.5, 01189" });
  for (const ctx of [...variants, noAllowlist, invalidOnly]) {
    const session = (await (await ctx.request("/api/session")).json()).data;
    assert.equal(session.linuxdoLogin, false);
    assert.equal(session.googleLogin, false);
    assert.equal(session.setupRequired, true);
    for (const path of ["/api/auth/linuxdo", "/api/auth/linuxdo/callback?code=x&state=y"]) {
      const response = await ctx.request(path);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.code, "LINUXDO_DISABLED");
    }
  }
  const enabled = fixture({ google: false });
  const data = (await (await enabled.request("/api/session")).json()).data;
  assert.equal(data.linuxdoLogin, true);
  assert.equal(data.googleLogin, false);
  assert.equal(data.loginUrl, null);
  assert.equal(data.setupRequired, false);
  const both = fixture({ google: true });
  const bothData = (await (await both.request("/api/session")).json()).data;
  assert.equal(bothData.linuxdoLogin, true);
  assert.equal(bothData.googleLogin, true);
  assert.equal(bothData.loginUrl, "/api/auth/google");
});

test("linuxdo id, allowlist, identity parsing, and provider dispatch", async () => {
  assert.equal(linuxdoId(1189), "1189");
  assert.equal(linuxdoId("1189"), "1189");
  for (const value of [0, -1, 1.5, 2 ** 53, "01189", " 1189", "1e3", true, null, {}, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(linuxdoId(value), null, String(value));
  }
  assert.deepEqual([...linuxdoAllowlist({ ALLOWED_LINUXDO_IDS: " 1189 , 42,," })], ["1189", "42"]);
  assert.equal(linuxdoEnabled({ LINUXDO_CLIENT_ID: "x", LINUXDO_CLIENT_SECRET: "y", ALLOWED_LINUXDO_IDS: "1189" }), true);
  assert.equal(linuxdoIdentity(upstreamUser()).usable, true);
  assert.deepEqual(linuxdoIdentity({ id: "1189", username: " qa_linuxdo ", name: "", active: true, silenced: false }), {
    id: "1189", username: "qa_linuxdo", name: "qa_linuxdo", usable: true });
  for (const value of [
    { id: 1189, username: "qa_linuxdo", active: "true", silenced: false },
    { id: 1189, username: "qa_linuxdo", active: true, silenced: "false" },
    { id: 1189, username: "qa_linuxdo", active: true },
    { id: 1189, username: "qa_linuxdo", silenced: false },
  ]) assert.equal(linuxdoIdentity(value).usable, false);
  assert.equal(linuxdoIdentity({ id: 1189, active: true, silenced: false }), null);
  assert.equal(linuxdoIdentity(null), null);
  assert.equal(linuxdoIdentity([]), null);
  assert.equal(linuxdoIdentity(new Date()), null);

  const ctx = fixture({ google: true, allowed: "42" });
  const googleCookie = await sessionCookie(ctx.env, { sub: "1189", email: "owner@example.com", epoch: null });
  assert.equal((await ctx.request("/api/files", { headers: { cookie: googleCookie } })).status, 200);
  // Regression: linuxdo:* is dispatched by sub prefix before any email-based Google branch.
  const confused = await sessionCookie(ctx.env, { sub: "linuxdo:1189", provider: "linuxdo",
    username: "qa_linuxdo", email: "owner@example.com", epoch: null });
  assert.equal((await ctx.request("/api/files", { headers: { cookie: confused } })).status, 401);
});

test("Linux.do authorization redirect uses PKCE user scope and a distinct signed cookie", async () => {
  const ctx = fixture();
  const start = await startLogin(ctx, "/api/auth/linuxdo?next=/agent/authorize%3Fclient_id%3Dx");
  assert.equal(start.target.host, "connect.linux.do");
  assert.equal(start.target.pathname, "/oauth2/authorize");
  assert.equal(start.target.searchParams.get("client_id"), "linuxdo-test-client");
  assert.equal(start.target.searchParams.get("redirect_uri"), ORIGIN + "/api/auth/linuxdo/callback");
  assert.equal(start.target.searchParams.get("response_type"), "code");
  assert.equal(start.target.searchParams.get("scope"), "user");
  assert.equal(start.target.searchParams.get("code_challenge_method"), "S256");
  assert.equal(start.target.searchParams.get("prompt"), null);
  assert.ok(start.state);
  const signed = decodeSigned(start.cookie);
  assert.equal(signed.purpose, "linuxdo-oauth");
  assert.equal(signed.state, start.state);
  assert.equal(signed.returnTo, "/agent/authorize?client_id=x");
  const expected = createHash("sha256").update(signed.verifier).digest("base64url");
  assert.equal(start.target.searchParams.get("code_challenge"), expected);
  const raw = start.response.headers.get("set-cookie");
  assert.ok(raw.startsWith(LINUXDO_COOKIE + "="));
  assert.match(raw, /Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600/);
  assert.notEqual(LINUXDO_COOKIE, "__Host-r2links_oauth");
});

test("callback state failures are redirected without contacting upstream", async t => {
  const ctx = fixture();
  const calls = successfulUpstream(t);
  const valid = await startLogin(ctx);
  const cases = [];
  cases.push(["OAUTH_STATE_INVALID", await finishLogin(ctx, valid, { cookie: null })]);
  cases.push(["OAUTH_STATE_INVALID", await finishLogin(ctx, valid, { state: "wrong-state" })]);
  const tampered = valid.cookie.slice(0, -2) + (valid.cookie.endsWith("aa") ? "bb" : "aa");
  cases.push(["OAUTH_STATE_INVALID", await finishLogin(ctx, valid, { cookie: tampered })]);
  const expired = LINUXDO_COOKIE + "=" + await signValue({ purpose: "linuxdo-oauth", state: valid.state,
    verifier: "x", returnTo: "/", exp: Date.now() - 1000 }, ctx.env);
  cases.push(["OAUTH_STATE_INVALID", await finishLogin(ctx, valid, { cookie: expired })]);
  const googlePurpose = LINUXDO_COOKIE + "=" + await signValue({ purpose: "oauth", state: valid.state,
    verifier: "x", returnTo: "/", exp: Date.now() + 600000 }, ctx.env);
  cases.push(["OAUTH_STATE_INVALID", await finishLogin(ctx, valid, { cookie: googlePurpose })]);
  cases.push(["LINUXDO_LOGIN_CANCELLED", await finishLogin(ctx, valid, { error: "access_denied" })]);
  cases.push(["LINUXDO_CODE_MISSING", await finishLogin(ctx, valid, { omitCode: true })]);
  for (const [code, response] of cases) {
    assert.equal(response.status, 303, code);
    assert.equal(response.headers.get("location"), "/?login_error=" + code);
    const cookies = response.headers.getSetCookie();
    assert.ok(cookies.some(cookie => cookie.startsWith(LINUXDO_COOKIE + "=;") && cookie.includes("Max-Age=0")), code);
    assert.ok(!cookies.some(cookie => cookie.startsWith(SESSION_COOKIE + "=")), code);
  }
  assert.equal(calls.length, 0);
});

test("upstream request shape, upstream failures, and secret redaction", async t => {
  const ctx = fixture();
  let calls = successfulUpstream(t);
  let start = await startLogin(ctx);
  let response = await finishLogin(ctx, start);
  assert.equal(response.status, 302);
  assert.equal(calls.length, 2);
  const [tokenCall, userCall] = calls;
  assert.equal(tokenCall.init.method, "POST");
  assert.equal(tokenCall.init.headers["content-type"], "application/x-www-form-urlencoded");
  assert.equal(tokenCall.init.headers.accept, "application/json");
  assert.equal(tokenCall.init.headers["user-agent"], "Batonbox/" + VERSION + " (+https://github.com/ppch53/batonbox)");
  assert.equal(tokenCall.init.redirect, "manual");
  assert.ok(tokenCall.init.signal instanceof AbortSignal);
  assert.equal(tokenCall.init.body.get("grant_type"), "authorization_code");
  assert.equal(tokenCall.init.body.get("code"), "qa-code");
  assert.equal(tokenCall.init.body.get("redirect_uri"), ORIGIN + "/api/auth/linuxdo/callback");
  assert.equal(tokenCall.init.body.get("client_id"), "linuxdo-test-client");
  assert.equal(tokenCall.init.body.get("client_secret"), CLIENT_SECRET);
  assert.equal(tokenCall.init.body.get("code_verifier"), decodeSigned(start.cookie).verifier);
  assert.equal(userCall.init.headers.authorization, "Bearer " + ACCESS_TOKEN);
  assert.equal(userCall.init.headers.accept, "application/json");
  assert.equal(userCall.init.redirect, "manual");

  const failureCases = [];
  for (const [name, tokenResponse, userResponse, expected] of [
    ["token redirect", () => Response.redirect("https://connect.linux.do/other", 302), null, "LINUXDO_TOKEN_FAILED"],
    ["token 500", () => new Response("upstream", { status: 500 }), null, "LINUXDO_TOKEN_FAILED"],
    ["token throw", () => { throw new Error("network"); }, null, "LINUXDO_TOKEN_FAILED"],
    ["token invalid json", () => new Response("not-json", { status: 200 }), null, "LINUXDO_TOKEN_FAILED"],
    ["token missing access", () => Response.json({}), null, "LINUXDO_TOKEN_FAILED"],
    ["token empty access", () => Response.json({ access_token: "" }), null, "LINUXDO_TOKEN_FAILED"],
    ["user redirect", null, () => Response.redirect("https://connect.linux.do/other", 302), "LINUXDO_USERINFO_FAILED"],
    ["user 500", null, () => new Response("upstream", { status: 500 }), "LINUXDO_USERINFO_FAILED"],
    ["user throw", null, () => { throw new Error("network"); }, "LINUXDO_USERINFO_FAILED"],
    ["user invalid json", null, () => new Response("not-json", { status: 200 }), "LINUXDO_USERINFO_FAILED"],
    ["user invalid id", null, () => Response.json(upstreamUser({ id: "01189" })), "LINUXDO_USERINFO_FAILED"],
  ]) failureCases.push([name, tokenResponse, userResponse, expected]);

  for (const [name, tokenResponse, userResponse, expected] of failureCases) {
    const subtestCtx = fixture();
    const subcalls = mockUpstream(t, input => {
      if (String(input).endsWith("/oauth2/token")) {
        return tokenResponse ? tokenResponse() : Response.json({ access_token: ACCESS_TOKEN });
      }
      return userResponse();
    });
    const substart = await startLogin(subtestCtx);
    const { result: failed, output } = await withCapturedConsole(() => finishLogin(subtestCtx, substart));
    assert.equal(failed.status, 303, name);
    assert.equal(failed.headers.get("location"), "/?login_error=" + expected, name);
    const text = await failed.text();
    assertNoSecretLeak(failed, text, output);
    assert.ok(!failed.headers.getSetCookie().some(cookie => cookie.startsWith(SESSION_COOKIE + "=")), name);
    assert.ok(subcalls.length <= 2);
  }
});

test("returnTo safety, canonical enforcement, and coexistence with Google sessions", async t => {
  const ctx = fixture({ publicBase: ORIGIN });
  const alias = await ctx.request("/api/auth/linuxdo", { origin: "https://alias.example.com" });
  assert.equal(alias.status, 303);
  assert.equal(alias.headers.get("location"), "/?login_error=LINUXDO_USE_CANONICAL_ORIGIN");
  assert.equal(alias.headers.get("set-cookie"), null);

  for (const [input, expected] of [
    ["/api/auth/linuxdo?next=/agent/authorize%3Fclient_id%3Dx", "/agent/authorize?client_id=x"],
    ["/api/auth/linuxdo?next=%2F%2Fevil.example", "/"],
    ["/api/auth/linuxdo?next=https%3A%2F%2Fevil.example%2Fcollaboration", "/"],
    ["/api/auth/linuxdo?next=%2Ffiles", "/"],
    ["/api/auth/linuxdo?view=collaboration&folder=" + encodeURIComponent("组A"), "/collaboration.html?folder=" + encodeURIComponent("组A")],
  ]) {
    const start = await startLogin(ctx, input);
    assert.equal(decodeSigned(start.cookie).returnTo, expected);
  }
  successfulUpstream(t);
  const start = await startLogin(ctx, "/api/auth/linuxdo?next=/agent/authorize%3Fclient_id%3Dx");
  assert.equal(start.target.searchParams.get("redirect_uri"), ORIGIN + "/api/auth/linuxdo/callback");
  const done = await finishLogin(ctx, start);
  assert.equal(done.headers.get("location"), "/agent/authorize?client_id=x");

  const google = fixture({ google: true });
  successfulUpstream(t);
  const googleCookie = await sessionCookie(google.env, { sub: "google-1189", email: "owner@example.com", epoch: null });
  const googleFiles = await google.request("/api/files", { headers: { cookie: googleCookie } });
  assert.equal(googleFiles.status, 200);
  const loginStart = await startLogin(google);
  const replacement = await finishLogin(google, loginStart, { cookie: googleCookie + "; " + loginStart.cookie });
  assert.equal(replacement.status, 302);
  const linuxdoSession = cookieOf(replacement, SESSION_COOKIE);
  const sessionData = (await (await google.request("/api/session", { headers: { cookie: linuxdoSession } })).json()).data;
  assert.equal(sessionData.user.provider, "linuxdo");
  assert.equal(sessionData.user.email, undefined);
  assert.equal((await google.request("/api/files", { headers: { cookie: googleCookie } })).status, 200);
  assert.equal((await google.request("/api/files", { headers: { cookie: linuxdoSession } })).status, 200);
});

test("Linux.do sessions renew, revoke, honor allowlist and account usability", async t => {
  const ctx = fixture();
  const { session } = await completeLogin(ctx, t);
  assert.equal((await ctx.request("/api/files", { headers: { cookie: session } })).status, 200);
  const info = (await (await ctx.request("/api/session", { headers: { cookie: session } })).json()).data;
  assert.deepEqual(Object.keys(info.user).sort(), ["epoch", "name", "provider", "sub", "username"].sort());
  assert.equal(info.user.sub, "linuxdo:1189");
  assert.equal(info.user.provider, "linuxdo");
  assert.equal(info.user.username, "qa_linuxdo");
  assert.equal(info.user.email, undefined);
  assert.equal(info.user.access_token, undefined);

  const aged = await sessionCookie(ctx.env, { sub: "linuxdo:1189", provider: "linuxdo", username: "qa_linuxdo",
    name: "QA Linuxdo", epoch: null }, Date.now() + (400 * 86400 - 86400 - 10) * 1000);
  const renewing = await ctx.request("/api/session", { headers: { cookie: aged } });
  const renewed = cookieOf(renewing, SESSION_COOKIE);
  assert.ok(renewed);
  assert.equal((await ctx.request("/api/files", { headers: { cookie: renewed } })).status, 200);
  const deleted = await ctx.request("/api/session", { method: "DELETE", headers: { cookie: session, origin: ORIGIN } });
  assert.equal(deleted.status, 200);
  assert.equal((await ctx.request("/api/files", { headers: { cookie: session } })).status, 200,
    "DELETE only clears the browser cookie; the signed token itself remains valid until epoch revocation");

  const revoked = await ctx.request("/api/session/revoke", { method: "POST", headers: { cookie: session, origin: ORIGIN } });
  assert.equal(revoked.status, 200);
  assert.equal((await ctx.request("/api/files", { headers: { cookie: session } })).status, 401);
  successfulUpstream(t);
  const freshStart = await startLogin(ctx);
  const fresh = await finishLogin(ctx, freshStart);
  assert.equal(fresh.status, 302);
  const freshCookie = cookieOf(fresh, SESSION_COOKIE);
  assert.equal((await ctx.request("/api/files", { headers: { cookie: freshCookie } })).status, 200);
  const owner = await readRecord(ctx.env, ROOT + "owners/linuxdo:1189");
  assert.equal(decodeSigned(freshCookie).user.epoch, owner.value.epoch);

  ctx.env.ALLOWED_LINUXDO_IDS = "42";
  assert.equal((await ctx.request("/api/files", { headers: { cookie: freshCookie } })).status, 401);

  const deniedCtx = fixture({ allowed: "1189" });
  successfulUpstream(t, upstreamUser({ id: 1190 }));
  const deniedStart = await startLogin(deniedCtx);
  const denied = await finishLogin(deniedCtx, deniedStart);
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.get("location"), "/?login_error=LINUXDO_ACCOUNT_NOT_ALLOWED&linuxdo_id=1190");
  assert.equal(cookieOf(denied, SESSION_COOKIE), undefined);

  for (const patch of [{ active: false }, { silenced: true }]) {
    const inactiveCtx = fixture();
    successfulUpstream(t, upstreamUser(patch));
    const inactiveStart = await startLogin(inactiveCtx);
    const inactive = await finishLogin(inactiveCtx, inactiveStart);
    assert.equal(inactive.status, 303);
    assert.equal(inactive.headers.get("location"), "/?login_error=LINUXDO_ACCOUNT_INACTIVE");
  }
});

test("Linux.do passkeys use @username, stay isolated, and are revoked by allowlist removal", async t => {
  const ctx = fixture({ google: true });
  const authenticator = new SoftAuthenticator();
  const { session } = await completeLogin(ctx, t);
  const googleCookie = await sessionCookie(ctx.env, { sub: "google-owner", email: "owner@example.com", epoch: null });
  async function register(cookie, label) {
    const optionsResponse = await ctx.request("/api/passkeys/options", { method: "POST", headers: { cookie, origin: ORIGIN } });
    assert.equal(optionsResponse.status, 200);
    const options = (await optionsResponse.json()).data;
    const challengeCookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const creation = await authenticator.create(options, { origin: ORIGIN });
    const verify = await ctx.request("/api/passkeys/verify", { method: "POST", json: { response: creation, label },
      headers: { cookie: cookie + "; " + challengeCookie, origin: ORIGIN } });
    if (verify.status !== 200) assert.fail(await verify.text());
    assert.equal(verify.status, 200);
    return { options, id: creation.id };
  }
  const linuxdoKey = await register(session, "Linuxdo key");
  assert.equal(linuxdoKey.options.user.name, "@qa_linuxdo");
  const googleKey = await register(googleCookie, "Google key");
  const list = async cookie => (await (await ctx.request("/api/passkeys", { headers: { cookie } })).json()).data;
  assert.deepEqual((await list(session)).map(item => item.id), [linuxdoKey.id]);
  assert.deepEqual((await list(googleCookie)).map(item => item.id), [googleKey.id]);

  async function passkeyLogin(credentialId) {
    const optionsResponse = await ctx.request("/api/auth/passkey/options", { method: "POST", headers: { origin: ORIGIN } });
    const options = (await optionsResponse.json()).data;
    const challengeCookie = cookieOf(optionsResponse, "__Host-r2links_webauthn");
    const assertion = await authenticator.get(options, { origin: ORIGIN, credentialId });
    return ctx.request("/api/auth/passkey/verify", { method: "POST", json: { response: assertion },
      headers: { cookie: challengeCookie, origin: ORIGIN } });
  }
  const rotate = await ctx.request("/api/session/revoke", { method: "POST", headers: { cookie: session, origin: ORIGIN } });
  assert.equal(rotate.status, 200);
  const owner = await readRecord(ctx.env, ROOT + "owners/linuxdo:1189");
  const linuxdoLogin = await passkeyLogin(linuxdoKey.id);
  assert.equal(linuxdoLogin.status, 200);
  const passkeySession = cookieOf(linuxdoLogin, SESSION_COOKIE);
  const user = (await (await ctx.request("/api/session", { headers: { cookie: passkeySession } })).json()).data.user;
  assert.equal(user.provider, "linuxdo");
  assert.equal(user.username, "qa_linuxdo");
  assert.equal(user.epoch, owner.value.epoch);

  ctx.env.ALLOWED_LINUXDO_IDS = "42";
  const denied = await passkeyLogin(linuxdoKey.id);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "ACCOUNT_NOT_ALLOWED");
  assert.equal((await ctx.request("/api/files", { headers: { cookie: passkeySession } })).status, 401);
  assert.equal((await passkeyLogin(googleKey.id)).status, 200);
});

test("MCP principal validation is Linux.do-aware and lite accounts stay limited", async t => {
  const ctx = fixture();
  async function rpc(props) {
    return mcp(new Request(ORIGIN + "/mcp", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) }), ctx.env,
      { auth: { scope: ["files:read"] }, props });
  }
  const valid = await rpc({ sub: "linuxdo:1189", folder: "", agent: "qa", agentName: "QA" });
  assert.equal(valid.status, 200);
  ctx.env.ALLOWED_LINUXDO_IDS = "42";
  assert.equal((await rpc({ sub: "linuxdo:1189", folder: "", agent: "qa", agentName: "QA" })).status, 403);
  ctx.env.ALLOWED_EMAILS = "owner@example.com";
  assert.equal((await rpc({ sub: "linuxdo:1189", email: "owner@example.com", folder: "", agent: "qa", agentName: "QA" })).status, 403);

  ctx.env.ALLOWED_LINUXDO_IDS = "1189";
  const invite = await ctx.request("/api/invites", { method: "POST", headers: {
    authorization: "Bearer " + ctx.env.ADMIN_API_TOKEN, origin: ORIGIN } });
  if (invite.status !== 201) assert.fail(await invite.text());
  const code = (await invite.json()).data.code;
  const lite = await ctx.request("/api/auth/register", { method: "POST", headers: { origin: ORIGIN },
    json: { code, username: "lite", password: "correct horse" } });
  assert.equal(lite.status, 201);
  const liteCookie = cookieOf(lite, SESSION_COOKIE);
  const handoffs = await ctx.request("/api/handoffs", { headers: { cookie: liteCookie } });
  assert.equal(handoffs.status, 403);
  assert.equal((await handoffs.json()).error.code, "ACCOUNT_LIMITED");
});
