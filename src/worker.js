import { ROOT, META, VERSION, ApiError, fail, readRecord, writeRecord, deleteRecord, logFailure } from './records.js';
import {
  listHandoffs, getHandoff, createHandoff, updateHandoff, finalizeHandoff,
  listHandoffRevisions, claimHandoff, returnHandoff, completeHandoff, cleanupHandoffRevisions,
} from './handoffs.js';
import { getClipboard, setClipboard } from './clipboard.js';
import { safeNext } from '../public/login-next.js';
import { dashboardPage } from './dashboard.js';
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import { LINUXDO_AUTHORIZE, LINUXDO_TOKEN, LINUXDO_USER, LINUXDO_SUB, isLinuxdoSub, linuxdoAllowed, linuxdoEnabled, linuxdoIdentity } from './linuxdo.js';
// Cloudflare Worker ES module. R2 stores bytes; D1 stores metadata and atomic counters.
const DATA = ROOT + "data/";
const SESSIONS = ROOT + "sessions/";
const PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
// Cookie and HMAC names keep the legacy "r2links" product name on purpose:
// changing them would invalidate existing sessions, passkeys and stored data after the Batonbox rename.
const COOKIE = "__Host-r2links_session";
const SESSION_SECONDS = 400 * 86400;
const CONTINUE_MS = 3600000;
const LOGINS = ROOT + "logins/", AUTH = ROOT + "auth/", ACCOUNTS = AUTH + "accounts/", INVITES = AUTH + "invites/";
// Owner epochs live outside AUTH: the password-login form appears when any AUTH row exists.
const OWNERS = ROOT + "owners/";
// Passkey credentials live outside AUTH for the same reason as owner epochs.
const PASSKEYS = ROOT + "passkeys/";
const WEBAUTHN_COOKIE = "__Host-r2links_webauthn";
const INVITE_MS = 7 * 86400000;
const LOGIN_WINDOW_MS = 900000, LOGIN_ATTEMPTS = 10, LOGIN_ATTEMPTS_ALL = 50;
const OAUTH_COOKIE = "__Host-r2links_oauth";
const LINUXDO_COOKIE = "__Host-r2links_linuxdo";
const ID = /^[0-9a-z]{10}-[0-9a-f]{32}$/;
const encoder = new TextEncoder();

function json(data, status = 200, headers = {}) {
  return Response.json({ data }, { status, headers });
}
function numberSetting(env, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(env[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    fail(503, "CONFIG_INVALID", "服务配置不完整");
  }
  return n;
}
function config(env) {
  if (!env.FILES || !env.DB || typeof env.SESSION_SECRET !== "string" || env.SESSION_SECRET.length < 32) {
    fail(503, "CONFIG_MISSING", "请先完成存储和会话配置");
  }
  return {
    maxBytes: numberSetting(env, "MAX_FILE_BYTES", 1073741824, 0, PART_BYTES * 10000),
    defaultTtl: numberSetting(env, "DEFAULT_TTL_SECONDS", 604800, 1, 315360000),
    retention: numberSetting(env, "EXPIRED_RETENTION_SECONDS", 86400, 0),
  };
}
function id() {
  return (9999999999999 - Date.now()).toString(36).padStart(10, "0") + "-" + crypto.randomUUID().replaceAll("-", "");
}
function checkId(value) {
  if (!ID.test(value)) fail(404, "NOT_FOUND", "文件不存在");
  return value;
}
async function readJson(request, maximum = 16384) {
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    fail(415, "JSON_REQUIRED", "请使用 JSON 请求体");
  }
  const data = await readBounded(request, maximum);
  try {
    const result = JSON.parse(new TextDecoder().decode(data));
    if (!result || typeof result !== "object" || Array.isArray(result)) throw Error();
    return result;
  } catch { fail(400, "INVALID_JSON", "JSON 格式错误"); }
}
async function readBounded(request, maximum) {
  const length = request.headers.get("content-length");
  if (length && Number(length) > maximum) fail(413, "BODY_TOO_LARGE", "请求内容超过大小限制");
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maximum) {
        await reader.cancel();
        fail(413, "BODY_TOO_LARGE", "请求内容超过大小限制");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const value of chunks) { result.set(value, offset); offset += value.byteLength; }
  return result;
}
function validFilename(value) {
  if (typeof value !== "string") fail(400, "INVALID_NAME", "请输入文件名");
  const name = value.split(/[\\/]/).pop().normalize("NFC").trim();
  if (!name || name === "." || name === ".." || /[\u0000-\u001f\u007f]/.test(name) || encoder.encode(name).length > 240) {
    fail(400, "INVALID_NAME", "文件名为空、过长或含无效字符");
  }
  return name;
}
function checkedFolder(value) {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || encoder.encode(value).length > 160 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, "INVALID_FOLDER", "分组名称过长或含无效字符");
  }
  return value;
}
function validFolder(value) {
  // A folder is a shared collaboration identifier, not a filesystem path.
  // Uploads and OAuth grants must use exactly the same name as REST/MCP reads.
  return checkedFolder(value);
}
// Injective and colon-free (the OAuth token format is `userId:grantId:secret`),
// and identity for the numeric subs Google already issues, so existing grants keep their keys.
const oauthUserId = (sub) => encodeURIComponent(sub);
function absoluteExpiry(value) {
  if (value === null) return null;
  if (typeof value !== "string" || !/T/.test(value)) fail(400, "INVALID_EXPIRY", "请输入完整的到期日期和时间");
  const result = Date.parse(value);
  if (!Number.isSafeInteger(result) || result < 0 || result > Date.now() + 315360000000) {
    fail(400, "INVALID_EXPIRY", "到期日期无效或超过允许范围");
  }
  return result;
}
function ttl(value, fallback) {
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > 315360000) {
    fail(400, "INVALID_TTL", "有效期应为 1 至 315360000 秒，长期有效请传 null");
  }
  return value;
}
function isExpired(record, now = Date.now()) {
  return record.expiresAt !== null && record.expiresAt <= now;
}
function downloadLimit(value) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000000) {
    fail(400, "INVALID_DOWNLOAD_LIMIT", "下载上限须为 1 至 1000000 次，不限次数请传 null");
  }
  return value;
}
function exhausted(record) {
  return record.maxDownloads !== null && record.downloads >= record.maxDownloads;
}
function publicRecord(record, request, env) {
  const origin = (env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
  return {
    id: record.id, name: record.name, size: record.size, contentType: record.contentType, folder: record.folder || "",
    createdAt: new Date(record.createdAt).toISOString(),
    expiresAt: record.expiresAt === null ? null : new Date(record.expiresAt).toISOString(),
    downloads: record.downloads, maxDownloads: record.maxDownloads, passwordProtected: Boolean(record.password),
    remainingDownloads: record.maxDownloads === null ? null : Math.max(0, record.maxDownloads - record.downloads),
    status: record.state === "deleting" ? "deleting" : isExpired(record) ? "expired" : exhausted(record) ? "exhausted" : "active",
    url: origin + "/d/" + record.id + "/" + encodeURIComponent(record.name),
  };
}
function base64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function unbase64(text) {
  return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
}
async function sessionKey(env) {
  return crypto.subtle.importKey("raw", encoder.encode("r2links-session-v1:" + env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function signValue(value, env) {
  const payload = base64(encoder.encode(JSON.stringify(value)));
  const signature = base64(await crypto.subtle.sign("HMAC", await sessionKey(env), encoder.encode(payload)));
  return payload + "." + signature;
}
async function verifyValue(token, env, purpose) {
  try {
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra) return null;
    if (!await crypto.subtle.verify("HMAC", await sessionKey(env), unbase64(signature), encoder.encode(payload))) return null;
    const value = JSON.parse(new TextDecoder().decode(unbase64(payload)));
    return value.purpose === purpose && Number.isSafeInteger(value.exp) && value.exp > Date.now() ? value : null;
  } catch { return null; }
}
function cookieValue(request, key) {
  const item = (request.headers.get("cookie") || "").split(";").map(v => v.trim()).find(v => v.startsWith(key + "="));
  return item ? item.slice(key.length + 1) : "";
}
function googleEnabled(env) {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.ALLOWED_EMAILS);
}
function setupToken(env) {
  return typeof env.SETUP_TOKEN === "string" && env.SETUP_TOKEN.length >= 16 ? env.SETUP_TOKEN : null;
}
function allowedEmail(email, env) {
  return typeof email === "string" && typeof env.ALLOWED_EMAILS === "string" &&
    env.ALLOWED_EMAILS.split(",").map(v => v.trim().toLowerCase()).includes(email.toLowerCase());
}
function redirectUri(request, env) {
  return (env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/$/, "") + "/api/auth/google/callback";
}
async function googleLogin(request, env, returnTo = "/") {
  const state = crypto.randomUUID(), verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
  const oauth = await signValue({ purpose: "oauth", state, verifier, returnTo, exp: Date.now() + 600000 }, env);
  const target = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  target.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(request, env),
    response_type: "code", scope: "openid email profile", state, code_challenge: challenge,
    code_challenge_method: "S256", prompt: "select_account" }).toString();
  return new Response(null, { status: 302, headers: { location: target.href,
    "set-cookie": OAUTH_COOKIE + "=" + oauth + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600" } });
}
async function googleCallback(request, env) {
  const url = new URL(request.url);
  const oauth = await verifyValue(cookieValue(request, OAUTH_COOKIE), env, "oauth");
  if (!oauth || !await equalSecret(url.searchParams.get("state"), oauth.state)) fail(400, "OAUTH_STATE_INVALID", "登录请求已失效，请重新登录");
  if (url.searchParams.has("error")) fail(401, "GOOGLE_LOGIN_CANCELLED", "Google 登录已取消，请重新登录");
  const code = url.searchParams.get("code");
  if (!code) fail(400, "OAUTH_CODE_MISSING", "缺少 Google 登录授权码");
  const exchange = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(request, env), grant_type: "authorization_code", code_verifier: oauth.verifier }),
    redirect: "manual", signal: AbortSignal.timeout(15000),
  });
  if (!exchange.ok) fail(401, "GOOGLE_TOKEN_FAILED", "Google 登录校验失败，请重新登录");
  const token = await exchange.json();
  if (typeof token.access_token !== "string") fail(401, "GOOGLE_TOKEN_FAILED", "Google 登录校验失败");
  // Identity comes from Google's authenticated HTTPS UserInfo endpoint, never from browser claims.
  const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: "Bearer " + token.access_token }, redirect: "manual", signal: AbortSignal.timeout(15000),
  });
  if (!info.ok) fail(401, "GOOGLE_USERINFO_FAILED", "无法读取 Google 账号信息");
  const user = await info.json();
  if (user.email_verified !== true || typeof user.sub !== "string" || !allowedEmail(user.email, env)) {
    fail(403, "ACCOUNT_NOT_ALLOWED", "此 Google 账号没有文件管理权限");
  }
  const owner = await readRecord(env, OWNERS + user.sub);
  const headers = new Headers({ location: oauth.returnTo || "/", "cache-control": "no-store" });
  headers.append("set-cookie", await sessionCookie({ sub: user.sub, email: user.email, epoch: owner?.value.epoch ?? null,
    name: typeof user.name === "string" ? user.name : "", picture: typeof user.picture === "string" ? user.picture : "" }, env));
  headers.append("set-cookie", OAUTH_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  return new Response(null, { status: 302, headers });
}
function linuxdoRedirectUri(request, env) {
  return canonicalOrigin(request, env) + "/api/auth/linuxdo/callback";
}
async function linuxdoLogin(request, env, returnTo = "/") {
  if (new URL(request.url).origin !== canonicalOrigin(request, env)) {
    return new Response(null, { status: 303, headers: { location: "/?login_error=LINUXDO_USE_CANONICAL_ORIGIN",
      "cache-control": "no-store" } });
  }
  const state = crypto.randomUUID(), verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
  const oauth = await signValue({ purpose: "linuxdo-oauth", state, verifier, returnTo, exp: Date.now() + 600000 }, env);
  const target = new URL(LINUXDO_AUTHORIZE);
  target.search = new URLSearchParams({ client_id: env.LINUXDO_CLIENT_ID, redirect_uri: linuxdoRedirectUri(request, env),
    response_type: "code", scope: "user", state, code_challenge: challenge, code_challenge_method: "S256" }).toString();
  return new Response(null, { status: 302, headers: { location: target.href,
    "set-cookie": LINUXDO_COOKIE + "=" + oauth + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600" } });
}
async function linuxdoCallback(request, env) {
  const url = new URL(request.url);
  const oauth = await verifyValue(cookieValue(request, LINUXDO_COOKIE), env, "linuxdo-oauth");
  if (!oauth || !await equalSecret(url.searchParams.get("state"), oauth.state)) {
    fail(400, "OAUTH_STATE_INVALID", "登录请求已失效，请重新登录");
  }
  if (url.searchParams.has("error")) fail(401, "LINUXDO_LOGIN_CANCELLED", "Linux.do 登录已取消，请重新登录");
  const code = url.searchParams.get("code");
  if (!code) fail(400, "LINUXDO_CODE_MISSING", "缺少 Linux.do 登录授权码");
  const agent = "Batonbox/" + VERSION + " (+https://github.com/ppch53/batonbox)";
  let token;
  try {
    const exchange = await fetch(LINUXDO_TOKEN, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": agent },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: linuxdoRedirectUri(request, env),
        client_id: env.LINUXDO_CLIENT_ID, client_secret: env.LINUXDO_CLIENT_SECRET, code_verifier: oauth.verifier }),
      redirect: "manual", signal: AbortSignal.timeout(15000),
    });
    if (!exchange.ok) throw Error();
    token = await exchange.json();
  } catch { fail(401, "LINUXDO_TOKEN_FAILED", "Linux.do 登录校验失败，请重新登录"); }
  if (typeof token?.access_token !== "string" || !token.access_token) {
    fail(401, "LINUXDO_TOKEN_FAILED", "Linux.do 登录校验失败");
  }
  let user;
  try {
    const info = await fetch(LINUXDO_USER, {
      headers: { authorization: "Bearer " + token.access_token, accept: "application/json", "user-agent": agent },
      redirect: "manual", signal: AbortSignal.timeout(15000),
    });
    if (!info.ok) throw Error();
    user = linuxdoIdentity(await info.json());
  } catch { fail(401, "LINUXDO_USERINFO_FAILED", "无法读取 Linux.do 账号信息"); }
  if (!user) fail(401, "LINUXDO_USERINFO_FAILED", "无法读取 Linux.do 账号信息");
  if (!linuxdoAllowed(env, LINUXDO_SUB + user.id)) {
    return new Response(null, { status: 303, headers: {
      location: "/?login_error=LINUXDO_ACCOUNT_NOT_ALLOWED&linuxdo_id=" + user.id,
      "set-cookie": LINUXDO_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
      "cache-control": "no-store" } });
  }
  if (!user.usable) fail(403, "LINUXDO_ACCOUNT_INACTIVE", "Linux.do 账号未激活或处于禁言状态");
  const sub = LINUXDO_SUB + user.id;
  const owner = await readRecord(env, OWNERS + sub);
  const headers = new Headers({ location: oauth.returnTo || "/", "cache-control": "no-store" });
  headers.append("set-cookie", await sessionCookie({ sub, provider: "linuxdo", username: user.username,
    name: user.name, epoch: owner?.value.epoch ?? null }, env));
  headers.append("set-cookie", LINUXDO_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0");
  return new Response(null, { status: 302, headers });
}
// Browsers cap cookie lifetimes at 400 days; every page load renews the session, so regular use never signs out.
async function sessionCookie(user, env) {
  const session = await signValue({ purpose: "session", exp: Date.now() + SESSION_SECONDS * 1000, user }, env);
  return COOKIE + "=" + session + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + SESSION_SECONDS;
}
// Lite accounts are created from an owner's invite code: files and the clipboard only.
const accountId = username => typeof username === "string" ? username.normalize("NFKC").toLowerCase() : "";
const inviteCode = code => typeof code === "string" ? code.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
const shownCode = code => code.match(/.{4}/g).join("-");
const randomText = bytes => base64(crypto.getRandomValues(new Uint8Array(bytes)));
// Optional per-link access password: undefined leaves the record unchanged, null/"" removes it.
function linkPassword(value) {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length < 4 || value.length > 128) {
    fail(400, "INVALID_LINK_PASSWORD", "访问密码需为 4 到 128 个字符");
  }
  return value;
}
async function linkPasswordRecord(password, env) {
  const salt = randomText(16);
  return { salt, hash: await passwordHash(password, salt, env) };
}
// Peppered with SESSION_SECRET: the stored hashes cannot be guessed offline from the database alone.
async function passwordHash(password, salt, env) {
  const key = await crypto.subtle.importKey("raw", encoder.encode("r2links-password-v1:" + env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return base64(await crypto.subtle.sign("HMAC", key, encoder.encode(salt + "\n" + password)));
}
const sessions = new WeakMap();
function currentSession(request, env) {
  if (!sessions.has(request)) sessions.set(request, loadSession(request, env));
  return sessions.get(request);
}
async function loadSession(request, env) {
  const session = await verifyValue(cookieValue(request, COOKIE), env, "session");
  const user = session?.user;
  if (!user) return null;
  if (user.limited) {
    // The account record is the source of truth, so deleting it ends its sessions.
    const account = await readRecord(env, ACCOUNTS + accountId(user.name));
    return account && account.value.key === user.key ? session : null;
  }
  if (isLinuxdoSub(user.sub)) {
    if (!linuxdoAllowed(env, user.sub)) return null;
    const owner = await readRecord(env, OWNERS + user.sub);
    return (owner?.value.epoch ?? null) === (user.epoch ?? null) ? session : null;
  }
  if (user.email) {
    if (!allowedEmail(user.email, env)) return null;
    // Revoking all sessions bumps the owner epoch; cookies minted before the first revoke carry no epoch.
    const owner = await readRecord(env, OWNERS + user.sub);
    return (owner?.value.epoch ?? null) === (user.epoch ?? null) ? session : null;
  }
  if (user.local === true) {
    const owner = await readRecord(env, OWNERS + user.sub);
    return owner?.value.local === true && owner.value.epoch === user.epoch ? session : null;
  }
  return null;
}
async function sessionUser(request, env) {
  return (await currentSession(request, env))?.user ?? null;
}
// Full accounts only. Handoffs, agent grants and account management must never accept a lite account.
async function currentUser(request, env) {
  const user = await sessionUser(request, env);
  return user?.limited ? null : user;
}
// Counted atomically before any secret is checked, so parallel guesses cannot exceed the limit.
async function countAttempt(request, env) {
  const now = Date.now();
  const attempt = env.DB.prepare(`INSERT INTO records (key, body, version) VALUES (?1, json_object('count', 1, 'resetAt', ?2), 1)
    ON CONFLICT(key) DO UPDATE SET body = CASE WHEN json_extract(body, '$.resetAt') <= ?3 THEN excluded.body
      ELSE json_set(body, '$.count', json_extract(body, '$.count') + 1) END, version = records.version + 1
    RETURNING json_extract(body, '$.count') AS count, json_extract(body, '$.resetAt') AS resetAt`);
  const limits = [["ip:" + (request.headers.get("cf-connecting-ip") || "unknown"), LOGIN_ATTEMPTS], ["all", LOGIN_ATTEMPTS_ALL]];
  for (const [key, limit] of limits) {
    const used = await attempt.bind(LOGINS + key, now + LOGIN_WINDOW_MS, now).first();
    if (used.count > limit) {
      fail(429, "TOO_MANY_ATTEMPTS", "尝试次数过多，请稍后再试", { "retry-after": String(Math.ceil((used.resetAt - now) / 1000)) });
    }
  }
}
async function accountCookie(account, env) {
  return { "set-cookie": await sessionCookie(
    { sub: "account:" + accountId(account.username), name: account.username, limited: true, key: account.key }, env) };
}
async function passwordLogin(request, env) {
  const input = await readJson(request, 4096);
  await countAttempt(request, env);
  const account = (await readRecord(env, ACCOUNTS + accountId(input.username)))?.value;
  const hash = await passwordHash(typeof input.password === "string" ? input.password : "", account?.salt ?? "", env);
  if (!account || !await equalSecret(hash, account.hash)) fail(401, "INVALID_CREDENTIALS", "用户名或密码不正确");
  return json({ authenticated: true }, 200, await accountCookie(account, env));
}
async function register(request, env) {
  const input = await readJson(request, 4096), now = Date.now();
  await countAttempt(request, env);
  const code = inviteCode(input.code), invalid = () => fail(400, "INVALID_INVITE", "邀请码无效或已过期");
  const invite = code ? await readRecord(env, INVITES + code) : null;
  if (!invite || invite.value.validUntil <= now) invalid();
  const username = typeof input.username === "string" ? input.username.normalize("NFKC").trim() : "";
  // A leading letter or digit keeps names such as ".." out of the account URLs.
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{1,31}$/u.test(username)) fail(400, "INVALID_USERNAME", "用户名需为 2 到 32 个字母、数字或 . _ -，并以字母或数字开头");
  if (typeof input.password !== "string" || input.password.length < 8 || input.password.length > 200) {
    fail(400, "INVALID_PASSWORD", "密码需为 8 到 200 个字符");
  }
  const salt = randomText(16);
  const account = { username, salt, hash: await passwordHash(input.password, salt, env), key: randomText(24), createdAt: now };
  // One statement turns the invite row into the account row: a code is spent exactly when its account exists.
  const id = ACCOUNTS + accountId(username);
  const claimed = await env.DB.prepare(`UPDATE OR IGNORE records SET key = ?1, body = ?2, version = 1
    WHERE key = ?3 AND json_extract(body, '$.validUntil') > ?4 RETURNING key`).bind(id, JSON.stringify(account), INVITES + code, now).first();
  if (!claimed) { if (await readRecord(env, id)) fail(409, "USERNAME_TAKEN", "用户名已被使用"); invalid(); }
  return json({ authenticated: true }, 201, await accountCookie(account, env));
}
async function accountsRoute(request, env, path, method) {
  if (path === "/api/accounts" && method === "GET") {
    const rows = await env.DB.prepare("SELECT key, body FROM records WHERE key >= ?1 AND key < ?2 LIMIT 500").bind(AUTH, AUTH + "\uffff").all();
    const accounts = [], invites = [], now = Date.now();
    for (const row of rows.results) {
      const value = JSON.parse(row.body);
      if (row.key.startsWith(ACCOUNTS)) accounts.push({ username: value.username, createdAt: value.createdAt });
      else if (value.validUntil > now) invites.push({ code: shownCode(row.key.slice(INVITES.length)), createdAt: value.createdAt, validUntil: value.validUntil });
    }
    return json({ accounts, invites });
  }
  if (path === "/api/invites" && method === "POST") {
    const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789", now = Date.now();
    const code = Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => letters[byte & 31]).join("");
    const invite = { createdAt: now, validUntil: now + INVITE_MS };
    await writeRecord(env, INVITES + code, invite, { etagDoesNotMatch: "*" });
    return json({ code: shownCode(code), ...invite }, 201);
  }
  const target = /^\/api\/(accounts|invites)\/([^/]+)$/.exec(path);
  if (target && method === "DELETE") {
    let name = "";
    try { name = decodeURIComponent(target[2]); } catch {}
    await deleteRecord(env, target[1] === "accounts" ? ACCOUNTS + accountId(name) : INVITES + inviteCode(name));
    return json({ deleted: true });
  }
  fail(404, "API_NOT_FOUND", "接口不存在");
}
async function equalSecret(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const values = await Promise.all([a, b].map(value => crypto.subtle.digest("SHA-256", encoder.encode(value))));
  const x = new Uint8Array(values[0]), y = new Uint8Array(values[1]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
async function authenticated(request, env) {
  const bearer = request.headers.get("authorization");
  if (bearer?.startsWith("Bearer ") && env.ADMIN_API_TOKEN?.length >= 32) {
    if (await equalSecret(bearer.slice(7), env.ADMIN_API_TOKEN)) return true;
  }
  return Boolean(await sessionUser(request, env));
}
function sameOrigin(request) {
  const origin = request.headers.get("origin");
  if ((origin && origin !== new URL(request.url).origin) || request.headers.get("sec-fetch-site") === "cross-site") {
    fail(403, "ORIGIN_DENIED", "请从本站页面操作");
  }
}
async function getFile(env, fileId) {
  const record = await readRecord(env, META + checkId(fileId));
  if (!record) fail(404, "NOT_FOUND", "文件不存在或已删除");
  return record;
}
async function getUpload(env, uploadId) {
  const record = await readRecord(env, SESSIONS + checkId(uploadId));
  if (!record) fail(404, "UPLOAD_NOT_FOUND", "上传任务不存在或已结束");
  if (record.value.deadline <= Date.now()) fail(410, "UPLOAD_EXPIRED", "上传任务已过期，请重新上传");
  return record.value;
}
async function listFiles(request, env, folder = null) {
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get("limit") || 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, "INVALID_LIMIT", "每页数量须为 1 至 100");
  let after = "";
  try { if (url.searchParams.get("cursor")) after = new TextDecoder().decode(unbase64(url.searchParams.get("cursor"))); }
  catch { fail(400, "INVALID_CURSOR", "分页游标无效"); }
  if (after && !after.startsWith(META)) fail(400, "INVALID_CURSOR", "分页游标无效");
  const page = await env.DB.prepare("SELECT key, body FROM records WHERE key >= ?1 AND key < ?2 AND key > ?3 AND (?5 IS NULL OR COALESCE(json_extract(body, '$.folder'), '') = ?5) ORDER BY key LIMIT ?4")
    .bind(META, META + "\uffff", after, limit + 1, folder).all();
  const rows = page.results.slice(0, limit);
  return json({ items: rows.map(row => publicRecord(JSON.parse(row.body), request, env)),
    nextCursor: page.results.length > limit ? base64(encoder.encode(rows.at(-1).key)) : null });
}
async function createUpload(request, env, cfg, authorizedFolder) {
  const input = await readJson(request);
  const name = validFilename(input.name);
  if (!Number.isSafeInteger(input.size) || input.size < 0 || input.size > cfg.maxBytes) {
    fail(400, "INVALID_SIZE", "文件大小无效或超过单文件上限");
  }
  const contentType = typeof input.contentType === "string" && input.contentType.length <= 128 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i.test(input.contentType)
    ? input.contentType : "application/octet-stream";
  const password = linkPassword(input.password);
  const value = { id: id(), name, size: input.size, contentType, ttlSeconds: ttl(input.ttlSeconds, cfg.defaultTtl),
    ...(password ? { password: await linkPasswordRecord(password, env) } : {}),
    maxDownloads: downloadLimit(input.maxDownloads),
    folder: authorizedFolder === undefined ? validFolder(input.folder) : checkedFolder(authorizedFolder),
    createdAt: Date.now(), deadline: Date.now() + UPLOAD_LIFETIME_MS };
  if (Object.hasOwn(input, "expiresAt")) {
    value.absoluteExpiresAt = absoluteExpiry(input.expiresAt);
    if (value.absoluteExpiresAt !== null && value.absoluteExpiresAt <= Date.now()) fail(400, "INVALID_EXPIRY", "到期时间应晚于当前时间");
  }
  const upload = input.size > 0 ? await env.FILES.createMultipartUpload(DATA + value.id,
    { httpMetadata: { contentType }, storageClass: "Standard" }) : null;
  value.uploadId = upload?.uploadId ?? null;
  try { await writeRecord(env, SESSIONS + value.id, value); }
  catch (error) { if (upload) await upload.abort(); throw error; }
  return json({ id: value.id, partSize: PART_BYTES, partCount: Math.ceil(value.size / PART_BYTES),
    expiresAt: new Date(value.deadline).toISOString() }, 201);
}
async function uploadPart(request, env, uploadId, partText) {
  const session = await getUpload(env, uploadId);
  const partNumber = Number(partText);
  const count = Math.ceil(session.size / PART_BYTES);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) fail(400, "INVALID_PART", "分块编号错误");
  const expected = Math.min(PART_BYTES, session.size - (partNumber - 1) * PART_BYTES);
  // Requests declaring the exact length stream straight into R2 without buffering;
  // chunked agents keep the measured fallback path.
  const length = request.headers.get("content-length");
  let body;
  if (length !== null && length !== String(expected)) fail(400, "PART_SIZE_MISMATCH", "分块大小不匹配");
  if (length !== null && request.body) {
    body = request.body;
  } else {
    body = await readBounded(request, expected);
    if (body.byteLength !== expected) fail(400, "PART_SIZE_MISMATCH", "分块大小不匹配");
  }
  try {
    return json(await env.FILES.resumeMultipartUpload(DATA + session.id, session.uploadId).uploadPart(partNumber, body));
  } catch (error) {
    // Workers may expose the numeric R2 code only at the end of the message.
    const code = Number(error.code || error.message?.match(/\((\d+)\)\s*$/)?.[1]);
    if (code === 10024 || error.code === "NoSuchUpload" || error.message === "NoSuchUpload") fail(410, "UPLOAD_GONE", "上传任务已失效，请重新上传");
    const status = Number(error.status ?? error.statusCode);
    if (error.retryable === true || code === 10001 || status === 429 || status === 408 ||
        (status >= 500 && status <= 599) || error.overloaded || error.disconnected ||
        /internal error|temporar|timed? ?out|network|rate limit/i.test(error.message || "")) {
      fail(503, "PART_UNAVAILABLE", "分块暂时无法写入，请重试当前分块");
    }
    fail(409, "PART_UPLOAD_FAILED", "存储服务拒绝了此分块，请检查上传任务");
  }
}
async function completeUpload(request, env, uploadId) {
  const existing = await readRecord(env, META + checkId(uploadId));
  if (existing) {
    if (existing.value.state === "deleting") fail(409, "FILE_DELETING", "文件正在删除");
    return json(publicRecord(existing.value, request, env));
  }
  const session = await getUpload(env, uploadId);
  const input = await readJson(request, 2 * 1024 * 1024);
  const count = Math.ceil(session.size / PART_BYTES);
  if (!Array.isArray(input.parts) || input.parts.length !== count || input.parts.some((part, i) =>
    !part || part.partNumber !== i + 1 || typeof part.etag !== "string" || !part.etag || part.etag.length > 256)) {
    fail(400, "INVALID_PARTS", "请按编号提交完整的分块列表");
  }
  let object = await env.FILES.head(DATA + session.id);
  if (!object) {
    if (count === 0) object = await env.FILES.put(DATA + session.id, new Uint8Array(), { storageClass: "Standard" });
    else {
      try { object = await env.FILES.resumeMultipartUpload(DATA + session.id, session.uploadId).complete(input.parts); }
      catch { fail(409, "COMPLETE_FAILED", "合并失败，请检查分块是否全部上传完成"); }
    }
  }
  if (object.size !== session.size) {
    await env.FILES.delete(DATA + session.id);
    await deleteRecord(env, SESSIONS + session.id);
    fail(422, "SIZE_MISMATCH", "合并文件大小校验失败，请重新上传");
  }
  const now = Date.now();
  const record = { id: session.id, name: session.name, size: session.size, contentType: session.contentType,
    createdAt: now, expiresAt: Object.hasOwn(session, "absoluteExpiresAt") ? session.absoluteExpiresAt : session.ttlSeconds === null ? null : now + session.ttlSeconds * 1000,
    folder: session.folder || "",
    maxDownloads: session.maxDownloads, downloads: 0, state: "ready", etag: object.httpEtag,
    ...(session.password ? { password: session.password } : {}) };
  await writeRecord(env, META + session.id, record, { etagDoesNotMatch: "*" });
  await deleteRecord(env, SESSIONS + session.id);
  return json(publicRecord(record, request, env), 201);
}
async function abortUpload(env, uploadId) {
  const sessionRecord = await readRecord(env, SESSIONS + checkId(uploadId));
  if (!sessionRecord) return json({ aborted: true });
  const session = sessionRecord.value;
  if (session.uploadId) {
    try { await env.FILES.resumeMultipartUpload(DATA + session.id, session.uploadId).abort(); }
    catch { /* Already completed/aborted: remove remaining unpublished data below. */ }
  }
  if (!await readRecord(env, META + session.id)) await env.FILES.delete(DATA + session.id);
  await deleteRecord(env, SESSIONS + session.id);
  return json({ aborted: true });
}
async function patchFile(request, env, fileId) {
  const record = await getFile(env, fileId);
  if (record.value.state === "deleting") fail(409, "FILE_DELETING", "文件正在删除");
  const input = await readJson(request);
  const hasTtl = Object.hasOwn(input, "ttlSeconds"), hasExtension = Object.hasOwn(input, "extendSeconds");
  const hasLimit = Object.hasOwn(input, "maxDownloads"), hasAbsolute = Object.hasOwn(input, "expiresAt");
  const reset = input.resetDownloads === true, hasPassword = Object.hasOwn(input, "password");
  if (Number(hasTtl) + Number(hasExtension) + Number(hasAbsolute) > 1 ||
      (!hasTtl && !hasExtension && !hasAbsolute && !hasLimit && !reset && !hasPassword)) fail(400, "INVALID_PATCH", "请提交有效期、延期秒数或下载次数上限");
  if (hasTtl) {
    const seconds = ttl(input.ttlSeconds);
    record.value.expiresAt = seconds === null ? null : Date.now() + seconds * 1000;
  } else if (hasExtension) {
    const seconds = ttl(input.extendSeconds);
    if (seconds === null || record.value.expiresAt === null) fail(400, "INVALID_EXTENSION", "长期有效文件无需延期");
    record.value.expiresAt = Math.max(Date.now(), record.value.expiresAt) + seconds * 1000;
  }
  if (hasAbsolute) record.value.expiresAt = absoluteExpiry(input.expiresAt);
  if (hasLimit) record.value.maxDownloads = downloadLimit(input.maxDownloads);
  if (reset) record.value.downloads = 0;
  if (hasPassword) {
    const password = linkPassword(input.password);
    if (password) record.value.password = await linkPasswordRecord(password, env);
    else delete record.value.password;
  }
  record.value.exhaustedAt = exhausted(record.value) ? record.value.exhaustedAt ?? Date.now() : null;
  await writeRecord(env, META + fileId, record.value, { etagMatches: record.etag });
  return json(publicRecord(record.value, request, env));
}
async function removeFile(env, fileId, existing) {
  const record = existing || await getFile(env, fileId);
  if (record.value.state !== "deleting") {
    record.value.state = "deleting";
    await writeRecord(env, META + fileId, record.value, { etagMatches: record.etag });
  }
  // Disable downloads first. A retry can finish deleting after an interrupted operation.
  await env.FILES.delete(DATA + fileId);
  await deleteRecord(env, META + fileId);
}
function rangeFor(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  let start, end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix); end = size - 1;
  } else {
    start = Number(match[1]); end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
  }
  return { offset: start, length: end - start + 1 };
}
async function consumeDownload(env, fileId, later, path) {
  // The limit check and increment are one atomic SQL statement, including concurrent requests.
  // A request is free when it continues a recent counted one from the same client: a later segment
  // always does, and a first segment does when a later segment that arrived before it already paid.
  // Continuation state is per client inside clients.k<hash>; entries age out after an hour and the
  // map is capped at 50 so popular unlimited files cannot grow rows without bound.
  const field = name => "json_extract(body, '$." + name + "')";
  const at = "json_extract(body, ?5 || '.at')", prepaid = "json_extract(body, ?5 || '.prepaid')";
  const free = "(coalesce(" + at + ", 0) > ?3 AND (?4 OR " + prepaid + "))";
  const count = field("downloads") + " + iif(" + free + ", 0, 1)";
  const kept = "(SELECT coalesce(json_group_object(key, json(value)), '{}') FROM (" +
    "SELECT key, value FROM json_each(body, '$.clients') " +
    "WHERE json_extract(value, '$.at') > ?3 AND fullkey <> ?5 " +
    "ORDER BY json_extract(value, '$.at') DESC LIMIT 49))";
  const entry = "json_object('at', iif(" + free + ", " + at + ", ?2), 'prepaid', iif(?4, iif(" + free + ", " + prepaid + ", 1), NULL))";
  const result = await env.DB.prepare("UPDATE records SET body = json_set(json_set(" +
    "json_remove(body, '$.lastDownloadAt', '$.prepaid'), " +
    "'$.clients', json(" + kept + "), " +
    "'$.downloads', " + count +
    ", '$.exhaustedAt', CASE WHEN " + count + " >= " + field("maxDownloads") + " THEN coalesce(" + field("exhaustedAt") + ", ?2) END)" +
    ", ?5, " + entry + "), version = version + 1" +
    " WHERE key = ?1 AND " + field("state") + " = 'ready' AND (" + field("expiresAt") + " IS NULL OR " + field("expiresAt") + " > ?2)" +
    " AND (" + field("maxDownloads") + " IS NULL OR " + field("downloads") + " < " + field("maxDownloads") + " OR " + free + ") RETURNING version")
    .bind(META + fileId, Date.now(), Date.now() - CONTINUE_MS, later ? 1 : 0, path).first();
  if (result) return;
  const record = await getFile(env, fileId);
  if (record.value.state === "deleting") fail(404, "NOT_FOUND", "文件已删除");
  if (isExpired(record.value)) fail(410, "FILE_EXPIRED", "分享链接已过期");
  if (exhausted(record.value)) fail(410, "DOWNLOAD_LIMIT_REACHED", "下载次数已用完");
  fail(409, "CONFLICT", "文件状态已变化，请重试");
}
// Segmented and resumed downloads are one download: for an hour after a counted request,
// ranges that skip the first byte are free and stay available even once the limit is used up.
// The window is per client IP, keyed by a salted hash so raw addresses are never stored.
const continues = (record, key) => record.clients?.[key]?.at > Date.now() - CONTINUE_MS;
async function downloadKey(env, request) {
  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(env.SESSION_SECRET + "\ndownload\n" + ip));
  const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
  return { key: "k" + hex, path: "$.clients.k" + hex };
}
function unlockCookie(fileId, token) {
  return "r2links_unlock=" + token + "; Path=/d/" + fileId + "/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400";
}
function unlockSign(env, fileId, salt, seconds) {
  return signValue({ purpose: "unlock", id: fileId, salt, exp: Date.now() + seconds * 1000 }, env);
}
function escapeHtml(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}
function passwordPage(record, fileId, next, message, status = 401) {
  const safe = value => escapeHtml(value);
  const error = message ? '<p class="error">' + safe(message) + "</p>" : "";
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>需要访问密码 · Batonbox</title><style>body{font-family:system-ui,sans-serif;max-width:480px;margin:16vh auto;padding:24px;color:#26332d;background:#f7f9f7}" +
    "h1{font-size:24px}p{line-height:1.7;color:#607067}form{display:flex;gap:8px}input{flex:1;padding:8px;font-size:16px}button{padding:8px 16px;font-size:16px}.error{color:#cf2e36}</style>" +
    "<h1>此文件需要访问密码</h1><p>" + safe(record.name) + "</p>" + error +
    '<form method="post" action="/d/' + safe(fileId) + '/unlock"><input type="hidden" name="next" value="' + safe(next) + '">' +
    '<input type="password" name="password" autocomplete="current-password" autofocus required><button type="submit">下载</button></form></html>';
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });
}
function unlockNext(record, fileId, value) {
  const prefix = "/d/" + fileId + "/";
  if (typeof value === "string" && value.startsWith(prefix)) return value;
  return prefix + encodeURIComponent(record.name);
}
// Per file and address only: link password guesses must never lock account logins out.
// Only wrong guesses are counted (atomically); a correct password writes nothing, so parallel
// Basic-auth ranges never lock themselves out, but it is still refused while the address is blocked.
async function checkLinkPassword(request, env, record, fileId, password) {
  const now = Date.now();
  const key = LOGINS + "unlock:" + fileId + ":" + (request.headers.get("cf-connecting-ip") || "unknown");
  const blocked = used => fail(429, "TOO_MANY_ATTEMPTS", "尝试次数过多，请稍后再试", { "retry-after": String(Math.ceil((used.resetAt - now) / 1000)) });
  if (typeof password === "string" && password && await linkPasswordMatches(password, record, env)) {
    const used = await env.DB.prepare("SELECT json_extract(body, '$.count') AS count, json_extract(body, '$.resetAt') AS resetAt FROM records WHERE key = ?1").bind(key).first();
    if (used && used.resetAt > now && used.count >= LOGIN_ATTEMPTS) blocked(used);
    return true;
  }
  const used = await env.DB.prepare(`INSERT INTO records (key, body, version) VALUES (?1, json_object('count', 1, 'resetAt', ?2), 1)
    ON CONFLICT(key) DO UPDATE SET body = CASE WHEN json_extract(body, '$.resetAt') <= ?3 THEN excluded.body
      ELSE json_set(body, '$.count', min(json_extract(body, '$.count') + 1, ?4)) END, version = records.version + 1
    RETURNING json_extract(body, '$.count') AS count, json_extract(body, '$.resetAt') AS resetAt`)
    .bind(key, now + LOGIN_WINDOW_MS, now, LOGIN_ATTEMPTS + 1).first();
  if (used.count > LOGIN_ATTEMPTS) blocked(used);
  return false;
}
async function linkPasswordMatches(password, record, env) {
  return equalSecret(await passwordHash(password, record.password.salt, env), record.password.hash);
}
const basicChallenge = { "www-authenticate": 'Basic realm="Batonbox", charset="UTF-8"' };
async function gateLinkPassword(request, env, record, fileId) {
  if (!record.password) return;
  // Site sessions manage every file, so logged-in users never need the link password.
  if (await sessionUser(request, env)) return;
  const html = request.headers.get("accept")?.includes("text/html");
  const denied = (code, message) => fail(401, code, message, basicChallenge);
  const url = new URL(request.url);
  const authorization = request.headers.get("authorization");
  if (authorization?.startsWith("Basic ")) {
    let text = "";
    try { text = new TextDecoder().decode(Uint8Array.from(atob(authorization.slice(6).trim()), c => c.charCodeAt(0))); } catch { /* treated as wrong */ }
    const password = text.slice(text.indexOf(":") + 1);
    if (await checkLinkPassword(request, env, record, fileId, password)) return;
    denied("INVALID_LINK_PASSWORD", "访问密码不正确");
  }
  const token = cookieValue(request, "r2links_unlock") || url.searchParams.get("t") || "";
  const value = token ? await verifyValue(token, env, "unlock") : null;
  if (value && value.id === fileId && value.salt === record.password.salt) return;
  if (html && request.method === "GET") {
    throw new LinkPasswordRequired(passwordPage(record, fileId, url.pathname));
  }
  denied("PASSWORD_REQUIRED", "此文件需要访问密码");
}
// The password page is a rendered response, not an error envelope, so it travels as its own type.
class LinkPasswordRequired extends Error {
  constructor(response) { super("password required"); this.response = response; }
}
async function unlock(request, env, fileId) {
  sameOrigin(request);
  const { value: record } = await getFile(env, fileId);
  if (record.state === "deleting") fail(404, "NOT_FOUND", "文件不存在或已删除");
  if (isExpired(record)) fail(410, "FILE_EXPIRED", "分享链接已过期");
  if (exhausted(record)) fail(410, "DOWNLOAD_LIMIT_REACHED", "下载次数已用完");
  const form = await request.formData();
  const next = unlockNext(record, fileId, form.get("next"));
  if (!record.password) return new Response(null, { status: 303, headers: { location: next } });
  if (!await checkLinkPassword(request, env, record, fileId, form.get("password"))) {
    return passwordPage(record, fileId, next, "访问密码不正确");
  }
  const token = await unlockSign(env, fileId, record.password.salt, 86400);
  return new Response(null, { status: 303, headers: { location: next, "set-cookie": unlockCookie(fileId, token) } });
}
async function download(request, env, fileId) {
  const { value: record } = await getFile(env, fileId);
  if (record.state === "deleting") fail(404, "NOT_FOUND", "文件不存在或已删除");
  if (isExpired(record)) fail(410, "FILE_EXPIRED", "分享链接已过期");
  await gateLinkPassword(request, env, record, fileId);
  const { key, path } = await downloadKey(env, request);
  const client = record.clients?.[key];
  const usedUp = () => fail(410, "DOWNLOAD_LIMIT_REACHED", "下载次数已用完");
  if (exhausted(record) && !continues(record, key)) usedUp();
  // The record already knows size and etag, so most downloads skip the R2 head round trip.
  const object = record.etag ? { size: record.size, httpEtag: record.etag } : await env.FILES.head(DATA + fileId);
  if (!object) fail(404, "NOT_FOUND", "文件不存在或已删除");
  const fallback = record.name.replace(/[^a-zA-Z0-9._-]/g, "_") || "download";
  const utf8name = encodeURIComponent(record.name).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "content-disposition": "attachment; filename=\"" + fallback + "\"; filename*=UTF-8''" + utf8name,
    "content-length": String(object.size), "accept-ranges": "bytes", etag: object.httpEtag,
    "cache-control": "private, no-store, max-age=0", "cdn-cache-control": "no-store",
    "content-security-policy": "default-src 'none'; sandbox", "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  const ifNone = request.headers.get("if-none-match");
  if (ifNone && ifNone.split(",").some(tag => tag.trim().replace(/^W\//, "") === object.httpEtag || tag.trim() === "*")) {
    headers.delete("content-length"); return new Response(null, { status: 304, headers });
  }
  let range;
  const rangeHeader = request.headers.get("range"), ifRange = request.headers.get("if-range");
  if (request.method !== "HEAD" && rangeHeader && (!ifRange || ifRange === object.httpEtag)) {
    range = rangeFor(rangeHeader, object.size);
    if (!range) fail(416, "INVALID_RANGE", "请求的字节范围无效", { "content-range": "bytes */" + object.size });
    headers.set("content-length", String(range.length));
    headers.set("content-range", "bytes " + range.offset + "-" + (range.offset + range.length - 1) + "/" + object.size);
  }
  const later = range?.offset > 0;
  if (exhausted(record) && !later && !client?.prepaid) usedUp();
  if (request.method === "HEAD") return new Response(null, { headers });
  const body = await env.FILES.get(DATA + fileId, range ? { range } : undefined);
  if (!body) fail(404, "NOT_FOUND", "文件不存在或已删除");
  if (!(later && continues(record, key))) {
    try { await consumeDownload(env, fileId, later, path); }
    catch (error) { await body.body.cancel(); throw error; }
  }
  return new Response(body.body, { status: range ? 206 : 200, headers });
}
async function collaborationRoute(request, env, url) {
  const folder = checkedFolder(url.searchParams.get("folder") ?? "");
  const { pathname } = url;
  const { method } = request;
  if (method === "GET") {
    if (pathname === "/api/clipboard") return json(await getClipboard(env, folder));
    if (pathname === "/api/handoffs") {
      const options = {};
      for (const field of ["status", "cursor"]) if (url.searchParams.has(field)) options[field] = url.searchParams.get(field);
      if (url.searchParams.has("limit")) options.limit = Number(url.searchParams.get("limit"));
      return json(await listHandoffs(env, folder, options));
    }
    const revisions = /^\/api\/handoffs\/([^/]+)\/revisions$/.exec(pathname);
    if (revisions) return json(await listHandoffRevisions(env, folder, revisions[1]));
    const detail = /^\/api\/handoffs\/([^/]+)$/.exec(pathname);
    if (detail) return json(await getHandoff(env, folder, detail[1]));
  }
  // Authentication and same-origin checks run before dispatch. The browser supplies no actor identity.
  const user = await sessionUser(request, env);
  const actor = user ? { id: "user:" + user.sub, label: user.name || "站点用户" } :
    { id: "admin:api", label: "管理 API" };
  if (method === "PUT" && pathname === "/api/clipboard") {
    const input = await readJson(request, 400 * 1024);
    return json(await setClipboard(env, folder, input, actor.label));
  }
  if (method === "POST" && pathname === "/api/handoffs") {
    return json(await createHandoff(env, folder, actor, await readJson(request, 400 * 1024)), 201);
  }
  const patchTarget = /^\/api\/handoffs\/([^/]+)$/.exec(pathname);
  if (method === "PATCH" && patchTarget) {
    return json(await updateHandoff(env, folder, actor, patchTarget[1], await readJson(request, 400 * 1024)));
  }
  const action = /^\/api\/handoffs\/([^/]+)\/(claim|return|complete|finalize)$/.exec(pathname);
  if (method === "POST" && action) {
    const [, id, operation] = action;
    if (operation === "claim") return json(await claimHandoff(env, folder, actor, id));
    if (operation === "finalize") {
      const input = request.body ? await readJson(request) : {};
      return json(await finalizeHandoff(env, folder, actor, id, input));
    }
    if (operation === "return") {
      const input = request.body ? await readJson(request) : {};
      return json(await returnHandoff(env, folder, actor, id, {
        allowReassign: true, expectedClaimant: input.expectedClaimant
      }));
    }
    return json(await completeHandoff(env, folder, actor, id, await readJson(request)));
  }
  fail(404, "API_NOT_FOUND", "接口不存在");
}
// ---- Passkeys (WebAuthn). Challenges ride in a 5-minute signed cookie; credentials are keyed
// by credential id under PASSKEYS with a snapshot of the principal, re-validated at login.
function canonicalOrigin(request, env) {
  return (env.PUBLIC_BASE_URL || new URL(request.url).origin).replace(/\/$/, "");
}
async function passkeysExist(env) {
  return Boolean(await env.DB.prepare("SELECT 1 FROM records WHERE key >= ?1 AND key < ?2 LIMIT 1")
    .bind(PASSKEYS, PASSKEYS + "\uffff").first());
}
// Folder candidates merge every place a folder can exist: file META records, clipboard
// keys (JSON-encoded suffix), and — owner sessions only — handoff records plus the
// caller's own OAuth grant folders. Empty string and non-strings are never candidates.
async function listFolders(env, user) {
  const folders = new Set();
  const add = value => { if (typeof value === "string" && value !== "") folders.add(value); };
  const meta = await env.DB.prepare("SELECT DISTINCT json_extract(body, '$.folder') AS folder FROM records WHERE key >= ?1 AND key < ?2")
    .bind(META, META + "\uffff").all();
  for (const row of meta.results) add(row.folder);
  const clipboards = await env.DB.prepare("SELECT key FROM records WHERE key >= ?1 AND key < ?2")
    .bind(ROOT + "clipboards/", ROOT + "clipboards/\uffff").all();
  for (const row of clipboards.results) {
    try { add(JSON.parse(row.key.slice((ROOT + "clipboards/").length))); } catch { /* not a folder key */ }
  }
  if (!user.limited) {
    const handoffs = ROOT + "handoffs/";
    const grouped = await env.DB.prepare("SELECT DISTINCT json_extract(body, '$.folder') AS folder FROM records WHERE key >= ?1 AND key < ?2")
      .bind(handoffs, handoffs + "\uffff").all();
    for (const row of grouped.results) add(row.folder);
    if (env.OAUTH_PROVIDER?.listUserGrants) {
      let cursor;
      do {
        const page = await env.OAUTH_PROVIDER.listUserGrants(oauthUserId(user.sub), { limit: 30, cursor });
        for (const grant of page.items || []) add(grant.metadata?.folder);
        cursor = page.cursor || undefined;
      } while (cursor);
    }
  }
  return [...folders].sort().slice(0, 50);
}
function passkeyRpId(request, env) {
  return new URL(canonicalOrigin(request, env)).hostname;
}
function passkeyLabel(value) {
  const label = typeof value === "string" ? value.trim().slice(0, 40) : "";
  return label || "通行密钥";
}
function passkeyName(value) {
  const name = typeof value === "string" ? value.trim().slice(0, 32) : "";
  return name || "管理员";
}
function principalSnapshot(user) {
  if (user.local === true) return { sub: user.sub, name: user.name || "", local: true };
  if (isLinuxdoSub(user.sub)) return { sub: user.sub, provider: "linuxdo", username: user.username, name: user.name || "" };
  return { sub: user.sub, email: user.email, name: user.name || "", picture: user.picture || "" };
}
async function passkeysOf(env, sub) {
  const rows = await env.DB.prepare("SELECT body FROM records WHERE key >= ?1 AND key < ?2 AND json_extract(body, '$.sub') = ?3 LIMIT 100")
    .bind(PASSKEYS, PASSKEYS + "\uffff", sub).all();
  return rows.results.map(row => JSON.parse(row.body));
}
async function revalidatePrincipal(env, snapshot) {
  if (snapshot?.local === true) {
    const owner = await readRecord(env, OWNERS + snapshot.sub);
    if (!owner || owner.value.local !== true) return null;
    return { sub: snapshot.sub, name: owner.value.name, local: true, epoch: owner.value.epoch };
  }
  if (isLinuxdoSub(snapshot?.sub)) {
    if (!linuxdoAllowed(env, snapshot.sub)) return null;
    const owner = await readRecord(env, OWNERS + snapshot.sub);
    return { sub: snapshot.sub, provider: "linuxdo", username: snapshot.username,
      name: snapshot.name || "", epoch: owner?.value.epoch ?? null };
  }
  if (typeof snapshot?.email === "string") {
    if (!allowedEmail(snapshot.email, env)) return null;
    const owner = await readRecord(env, OWNERS + snapshot.sub);
    return { sub: snapshot.sub, email: snapshot.email, name: snapshot.name || "",
      picture: snapshot.picture || "", epoch: owner?.value.epoch ?? null };
  }
  return null;
}
function webauthnChallengeCookie(value, env) {
  return signValue({ purpose: "webauthn", exp: Date.now() + 300000, ...value }, env)
    .then(signed => WEBAUTHN_COOKIE + "=" + signed + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=300");
}
const CLEAR_WEBAUTHN = WEBAUTHN_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0";
// Verification failures are 401 responses with the challenge cookie cleared, per the single-use design.
async function passkeyAttempt(request, env, run) {
  const headers = new Headers({ "set-cookie": CLEAR_WEBAUTHN });
  try {
    return await run(headers);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers });
  }
}
function webauthnState(request, env, kind) {
  return verifyValue(cookieValue(request, WEBAUTHN_COOKIE), env, "webauthn")
    .then(state => {
      if (!state || state.kind !== kind) fail(401, "WEBAUTHN_STATE_INVALID", "通行密钥请求已失效，请重试");
      return state;
    });
}
// A challenge is consumed exactly once, and only after the proof verifies: a failed attempt
// leaves nothing behind, while a replayed one finds the row already claimed.
async function consumeChallenge(env, state) {
  const now = Date.now();
  const claimed = state.exp > now && await env.DB.prepare(`INSERT INTO records (key, body, version)
    VALUES (?1, json_object('resetAt', ?2), 1) ON CONFLICT(key) DO NOTHING RETURNING version`)
    .bind(LOGINS + "webauthn:" + state.challenge, state.exp).first();
  if (!claimed) fail(401, "WEBAUTHN_STATE_INVALID", "通行密钥请求已失效，请重试");
}
async function registrationOptionsFor(request, env, user) {
  const existing = await passkeysOf(env, user.sub);
  return generateRegistrationOptions({
    rpName: "Batonbox", rpID: passkeyRpId(request, env),
    userName: user.email || (isLinuxdoSub(user.sub) ? "@" + user.username : user.sub), userID: encoder.encode(user.sub),
    userDisplayName: user.name || user.email || "",
    authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    excludeCredentials: existing.map(item => ({ id: item.id, ...(item.transports?.length ? { transports: item.transports } : {}) })),
  });
}
function passkeyRecord(info, user, label) {
  const { credential } = info;
  return { id: credential.id, sub: user.sub, user: principalSnapshot(user),
    publicKey: base64(credential.publicKey), counter: credential.counter,
    transports: credential.transports ?? [], label: passkeyLabel(label),
    createdAt: Date.now(), lastUsedAt: null };
}
async function storePasskey(env, info, user, label) {
  const value = passkeyRecord(info, user, label);
  await writeRecord(env, PASSKEYS + value.id, value, { etagDoesNotMatch: "*" });
}
async function verifyRegistration(request, env, input, state) {
  const verification = await verifyRegistrationResponse({
    response: input.response, expectedChallenge: state.challenge,
    expectedOrigin: canonicalOrigin(request, env), expectedRPID: passkeyRpId(request, env),
  }).catch(() => ({ verified: false }));
  if (!verification.verified) fail(401, "PASSKEY_INVALID", "通行密钥校验失败，请重试");
  return verification.registrationInfo;
}
async function setupPasskeyOptions(request, env) {
  if (!setupToken(env)) fail(404, "SETUP_UNAVAILABLE", "未配置设置口令");
  const input = await readJson(request, 16384);
  await countAttempt(request, env);
  if (typeof input.token !== "string" || !await equalSecret(input.token, setupToken(env))) {
    fail(401, "INVALID_SETUP_TOKEN", "设置口令不正确");
  }
  const name = passkeyName(input.name);
  const options = await registrationOptionsFor(request, env, { sub: "local:owner", name, local: true });
  return json(options, 200, { "set-cookie": await webauthnChallengeCookie(
    { kind: "register", challenge: options.challenge, sub: "local:owner", setup: true, name }, env) });
}
async function setupPasskeyVerify(request, env) {
  if (!setupToken(env)) fail(404, "SETUP_UNAVAILABLE", "未配置设置口令");
  const input = await readJson(request, 262144);
  return passkeyAttempt(request, env, async headers => {
    const state = await webauthnState(request, env, "register");
    if (state.setup !== true || state.sub !== "local:owner") fail(401, "WEBAUTHN_STATE_INVALID", "通行密钥请求已失效，请重试");
    const info = await verifyRegistration(request, env, input, state);
    await consumeChallenge(env, state);
    const id = OWNERS + "local:owner";
    let owner = await readRecord(env, id);
    if (!owner) {
      const name = state.name || "管理员";
      // The owner row and its first credential commit or roll back together, so a retry after
      // a crash midway never leaves an owner with no way to log in.
      await env.DB.batch([
        env.DB.prepare("INSERT INTO records (key, body, version) VALUES (?1, ?2, 1) ON CONFLICT(key) DO NOTHING")
          .bind(id, JSON.stringify({ local: true, name, epoch: randomText(16), createdAt: Date.now() })),
        env.DB.prepare("INSERT INTO records (key, body, version) VALUES (?1, ?2, 1)")
          .bind(PASSKEYS + info.credential.id, JSON.stringify(
            passkeyRecord(info, { sub: "local:owner", name, local: true }, input.label))),
      ]);
      owner = await readRecord(env, id);
    } else {
      await storePasskey(env, info, { sub: "local:owner", name: owner.value.name, local: true }, input.label);
    }
    const user = { sub: "local:owner", name: owner.value.name, local: true };
    headers.append("set-cookie", await sessionCookie({ ...user, epoch: owner.value.epoch }, env));
    return json({ authenticated: true }, 200, headers);
  });
}
async function passkeyRegisterOptions(request, env) {
  const user = await currentUser(request, env);
  if (!user) fail(401, "UNAUTHORIZED", "请先登录");
  const options = await registrationOptionsFor(request, env, user);
  return json(options, 200, { "set-cookie": await webauthnChallengeCookie(
    { kind: "register", challenge: options.challenge, sub: user.sub, setup: false }, env) });
}
async function passkeyRegisterVerify(request, env) {
  const user = await currentUser(request, env);
  if (!user) fail(401, "UNAUTHORIZED", "请先登录");
  const input = await readJson(request, 262144);
  return passkeyAttempt(request, env, async headers => {
    const state = await webauthnState(request, env, "register");
    if (state.setup !== false || state.sub !== user.sub) fail(401, "WEBAUTHN_STATE_INVALID", "通行密钥请求已失效，请重试");
    const info = await verifyRegistration(request, env, input, state);
    await consumeChallenge(env, state);
    await storePasskey(env, info, principalSnapshot(user), input.label);
    return json({ added: true }, 200, headers);
  });
}
async function passkeyList(request, env) {
  const user = await currentUser(request, env);
  if (!user) fail(401, "UNAUTHORIZED", "请先登录");
  const items = await passkeysOf(env, user.sub);
  return json(items.map(({ id, label, createdAt, lastUsedAt }) => ({ id, label, createdAt, lastUsedAt })));
}
async function passkeyDelete(request, env, credentialId) {
  const user = await currentUser(request, env);
  if (!user) fail(401, "UNAUTHORIZED", "请先登录");
  if (user.local === true) {
    // One statement so two racing deletes of the last two keys cannot both pass the count check.
    const deleted = await env.DB.prepare(`DELETE FROM records WHERE key = ?1 AND json_extract(body, '$.sub') = ?2
      AND EXISTS (SELECT 1 FROM records WHERE key >= ?3 AND key < ?4 AND key <> ?1 AND json_extract(body, '$.sub') = ?2)
      RETURNING version`).bind(PASSKEYS + credentialId, user.sub, PASSKEYS, PASSKEYS + "\uffff").first();
    if (!deleted) {
      const record = await readRecord(env, PASSKEYS + credentialId);
      if (!record || record.value.sub !== user.sub) fail(404, "PASSKEY_UNKNOWN", "通行密钥不存在");
      fail(409, "LAST_PASSKEY", "这是最后一个通行密钥，删除后将无法登录");
    }
    return json({ deleted: true });
  }
  const record = await readRecord(env, PASSKEYS + credentialId);
  if (!record || record.value.sub !== user.sub) fail(404, "PASSKEY_UNKNOWN", "通行密钥不存在");
  await deleteRecord(env, PASSKEYS + credentialId);
  return json({ deleted: true });
}
async function passkeyLoginOptions(request, env) {
  const options = await generateAuthenticationOptions({ rpID: passkeyRpId(request, env), userVerification: "preferred" });
  return json(options, 200, { "set-cookie": await webauthnChallengeCookie(
    { kind: "login", challenge: options.challenge }, env) });
}
async function passkeyLoginVerify(request, env) {
  const input = await readJson(request, 262144);
  return passkeyAttempt(request, env, async headers => {
    const state = await webauthnState(request, env, "login");
    const id = typeof input.response?.id === "string" ? input.response.id : "";
    const record = id ? await readRecord(env, PASSKEYS + id) : null;
    if (!record) fail(401, "PASSKEY_UNKNOWN", "通行密钥未注册");
    const stored = record.value;
    const verification = await verifyAuthenticationResponse({
      response: input.response, expectedChallenge: state.challenge,
      expectedOrigin: canonicalOrigin(request, env), expectedRPID: passkeyRpId(request, env),
      credential: { id: stored.id, publicKey: unbase64(stored.publicKey), counter: stored.counter, transports: stored.transports },
    }).catch(() => ({ verified: false }));
    if (!verification.verified) fail(401, "PASSKEY_INVALID", "通行密钥校验失败，请重试");
    // The snapshot is only a hint: the principal is re-validated against live records at every login.
    const user = await revalidatePrincipal(env, stored.user);
    if (!user) fail(403, "ACCOUNT_NOT_ALLOWED", "此账号没有文件管理权限");
    await consumeChallenge(env, state);
    stored.counter = verification.authenticationInfo.newCounter;
    stored.lastUsedAt = Date.now();
    try {
      await writeRecord(env, PASSKEYS + id, stored, { etagMatches: record.etag });
    } catch (error) {
      if (error instanceof ApiError && error.code === "CONFLICT") {
        fail(401, "PASSKEY_CHANGED", "凭据状态已变化，请重新登录");
      }
      throw error;
    }
    headers.append("set-cookie", await sessionCookie(user, env));
    return json({ authenticated: true }, 200, headers);
  });
}
function loginReturnTo(url) {
  const next = safeNext(url.searchParams.get("next"), url.origin);
  if (next) return next;
  const view = url.searchParams.get("view");
  if (["upload", "downloads", "collaboration", "clipboard"].includes(view)) {
    const folder = checkedFolder(url.searchParams.get("folder") ?? "");
    const query = new URLSearchParams();
    if (folder) query.set("folder", folder);
    const path = view === "collaboration" ? "/collaboration.html" : "/";
    const section = view === "downloads" || view === "clipboard" ? "#" + view : "";
    return path + (query.size ? "?" + query : "") + section;
  }
  return "/";
}
async function handle(request, env) {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  if (!path.startsWith("/api/") && !path.startsWith("/d/")) {
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return json({ name: "Batonbox", version: VERSION });
  }
  const cfg = config(env);
  if (path === "/api/health" && method === "GET") {
    await env.DB.prepare("SELECT key FROM records LIMIT 1").first();
    return json({ status: "ok", version: VERSION });
  }
  const unlockPost = /^\/d\/([^/]+)\/unlock$/.exec(path);
  if (unlockPost && method === "POST") return unlock(request, env, checkId(unlockPost[1]));
  const direct = /^\/d\/([^/]+)(?:\/[^/]+)?$/.exec(path);
  if (direct && ["GET", "HEAD"].includes(method)) return download(request, env, checkId(direct[1]));
  if (path.startsWith("/api/")) {
    if (!["GET", "HEAD"].includes(method)) sameOrigin(request);
    if (path === "/api/auth/google" && method === "GET") {
      if (!googleEnabled(env)) fail(404, "GOOGLE_DISABLED", "未配置 Google 登录");
      return googleLogin(request, env, loginReturnTo(url));
    }
    if (path === "/api/auth/linuxdo" && method === "GET") {
      if (!linuxdoEnabled(env)) fail(404, "LINUXDO_DISABLED", "未配置 Linux.do 登录");
      return linuxdoLogin(request, env, loginReturnTo(url));
    }
    if (path === "/api/auth/google/callback" && method === "GET") {
      if (!googleEnabled(env)) fail(404, "GOOGLE_DISABLED", "未配置 Google 登录");
      return googleCallback(request, env);
    }
    if (path === "/api/auth/linuxdo/callback" && method === "GET") {
      if (!linuxdoEnabled(env)) fail(404, "LINUXDO_DISABLED", "未配置 Linux.do 登录");
      return linuxdoCallback(request, env);
    }
    if (path === "/api/auth/passkey/options" && method === "POST") return passkeyLoginOptions(request, env);
    if (path === "/api/auth/passkey/verify" && method === "POST") return passkeyLoginVerify(request, env);
    if (path === "/api/setup/passkey/options" && method === "POST") return setupPasskeyOptions(request, env);
    if (path === "/api/setup/passkey/verify" && method === "POST") return setupPasskeyVerify(request, env);
    if (path === "/api/auth/password" && method === "POST") return passwordLogin(request, env);
    if (path === "/api/auth/register" && method === "POST") return register(request, env);
    if (path === "/api/session") {
      if (method === "GET") {
        const session = await currentSession(request, env);
        // Renew at most once a day so ordinary polling does not resend the cookie.
        const renew = session && session.exp - Date.now() < (SESSION_SECONDS - 86400) * 1000;
        const { key, ...user } = session?.user ?? {};
        // The login form only appears once the owner has issued an invite.
        const passwordLogin = Boolean(await env.DB.prepare("SELECT 1 FROM records WHERE key >= ?1 AND key < ?2 LIMIT 1")
          .bind(AUTH, AUTH + "\uffff").first());
        const passkeyLogin = await passkeysExist(env);
        const google = googleEnabled(env);
        const linuxdo = linuxdoEnabled(env);
        const localOwner = Boolean((await readRecord(env, OWNERS + "local:owner"))?.value.local === true);
        return json({ authenticated: await authenticated(request, env), maxFileBytes: cfg.maxBytes,
          user: session ? user : null, loginUrl: google ? "/api/auth/google" : null, passwordLogin,
          googleLogin: google, linuxdoLogin: linuxdo, passkeyLogin, setupRequired: !localOwner && !google && !linuxdo, setupAvailable: Boolean(setupToken(env)),
          canonicalOrigin: canonicalOrigin(request, env),
          defaultTtlSeconds: cfg.defaultTtl, partSize: PART_BYTES, expiredRetentionSeconds: cfg.retention },
          200, renew ? { "set-cookie": await sessionCookie(session.user, env) } : {});
      }
      if (method === "DELETE") return json({ authenticated: false }, 200,
        { "set-cookie": COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
    }
    if (path === "/api/session/revoke" && method === "POST") {
      // Session-only: the admin bearer token must not be able to rotate account credentials.
      const user = await sessionUser(request, env);
      if (!user) fail(401, "UNAUTHORIZED", "请先登录");
      if (user.limited) {
        const id = ACCOUNTS + accountId(user.name);
        const account = await readRecord(env, id);
        if (account) {
          account.value.key = randomText(24);
          await writeRecord(env, id, account.value, { etagMatches: account.etag });
        }
      } else {
        // Read-modify-write keeps the local owner's name/local marker and any future fields.
        const id = OWNERS + user.sub;
        const owner = await readRecord(env, id);
        await writeRecord(env, id, { ...(owner?.value ?? {}), epoch: randomText(16) },
          owner ? { etagMatches: owner.etag } : undefined);
      }
      return json({ authenticated: false }, 200,
        { "set-cookie": COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" });
    }
    if (path === "/api/folders" && method === "GET") {
      // Real login sessions only: anonymous and bearer-token-only requests get no enumeration.
      const user = await sessionUser(request, env);
      if (!user) fail(401, "UNAUTHORIZED", "请先登录");
      return json({ items: await listFolders(env, user) });
    }
    if (!await authenticated(request, env)) fail(401, "UNAUTHORIZED", "请先登录");
    const ownerOnly = /^\/api\/(handoffs|accounts|invites|passkeys)(\/|$)/.exec(path);
    if (ownerOnly && (await sessionUser(request, env))?.limited) fail(403, "ACCOUNT_LIMITED", "此账号只能使用文件和粘贴板");
    if (ownerOnly && ownerOnly[1] === "passkeys") {
      if (path === "/api/passkeys" && method === "GET") return passkeyList(request, env);
      if (path === "/api/passkeys/options" && method === "POST") return passkeyRegisterOptions(request, env);
      if (path === "/api/passkeys/verify" && method === "POST") return passkeyRegisterVerify(request, env);
      const credential = /^\/api\/passkeys\/([^/]+)$/.exec(path);
      if (credential && method === "DELETE") return passkeyDelete(request, env, credential[1]);
      fail(404, "API_NOT_FOUND", "接口不存在");
    }
    if (ownerOnly && ownerOnly[1] !== "handoffs") return accountsRoute(request, env, path, method);
    if (path === "/api/clipboard" || path === "/api/handoffs" || path.startsWith("/api/handoffs/")) {
      return collaborationRoute(request, env, url);
    }
    if (path === "/api/dashboard" && method === "GET") return dashboardPage(request, env, META, publicRecord);
    if (path === "/api/files" && method === "GET") {
      const folder = url.searchParams.has("folder") ? checkedFolder(url.searchParams.get("folder")) : null;
      return listFiles(request, env, folder);
    }
    if (path === "/api/uploads" && method === "POST") return createUpload(request, env, cfg);
    let match = /^\/api\/uploads\/([^/]+)\/parts\/(\d+)$/.exec(path);
    if (match && method === "PUT") return uploadPart(request, env, checkId(match[1]), match[2]);
    match = /^\/api\/uploads\/([^/]+)\/complete$/.exec(path);
    if (match && method === "POST") return completeUpload(request, env, checkId(match[1]));
    match = /^\/api\/uploads\/([^/]+)$/.exec(path);
    if (match && method === "DELETE") return abortUpload(env, checkId(match[1]));
    match = /^\/api\/files\/([^/]+)$/.exec(path);
    if (match) {
      const fileId = checkId(match[1]);
      if (method === "GET") return json(publicRecord((await getFile(env, fileId)).value, request, env));
      if (method === "PATCH") return patchFile(request, env, fileId);
      if (method === "DELETE") {
        const record = await readRecord(env, META + fileId);
        if (record) await removeFile(env, fileId, record);
        return json({ deleted: true });
      }
    }
    fail(404, "API_NOT_FOUND", "接口不存在");
  }
  fail(404, "NOT_FOUND", "文件不存在或已删除");
}
async function fetchHandler(request, env) {
  let response;
  try { response = await handle(request, env); }
  catch (error) {
    if (error instanceof LinkPasswordRequired) {
      const page = new Headers(error.response.headers);
      page.set("x-content-type-options", "nosniff");
      page.set("cache-control", "private, no-store, max-age=0");
      return new Response(error.response.body, { status: error.response.status, headers: page });
    }
    const known = error instanceof ApiError;
    if (!known) logFailure("r2links request failed", request, error);
    const code = known ? error.code : "INTERNAL_ERROR", message = known ? error.message : "服务暂时出错，请重试";
    const url = new URL(request.url);
    if (url.pathname === "/api/auth/google/callback" && code !== "GOOGLE_DISABLED") {
      response = new Response(null, { status: 303, headers: { location: "/?login_error=" + encodeURIComponent(code),
        "set-cookie": OAUTH_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
    } else if (url.pathname === "/api/auth/linuxdo/callback" && code !== "LINUXDO_DISABLED") {
      response = new Response(null, { status: 303, headers: { location: "/?login_error=" + encodeURIComponent(code),
        "set-cookie": LINUXDO_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
    } else if (url.pathname.startsWith("/d/") && request.headers.get("accept")?.includes("text/html")) {
      const safe = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      response = new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>分享无法下载 · Batonbox</title><style>body{font-family:system-ui,sans-serif;max-width:480px;margin:16vh auto;padding:24px;color:#26332d;background:#f7f9f7}h1{font-size:24px}p{line-height:1.7;color:#607067}a{color:#236b4e}</style><h1>' + safe + '</h1><p>请联系文件分享者更新链接或分享设置。</p><a href="/">返回首页</a></html>',
        { status: known ? error.status : 500, headers: { ...(known ? error.headers : {}),
          "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" } });
    } else {
      response = Response.json({ error: { code, message } }, { status: known ? error.status : 500, headers: known ? error.headers : {} });
    }
  }
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  if (new URL(request.url).pathname.startsWith("/api/") || response.status >= 400) {
    headers.set("cache-control", "private, no-store, max-age=0");
  }
  // HEAD responses never include a body, including expiration/error responses.
  return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
}
async function cleanup(env) {
  const cfg = config(env), now = Date.now();
  let deleted = 0, aborted = 0;
  // Bounded work keeps each Cron invocation below Workers Free's 50-subrequest limit.
  // Each branch reads its own index; the unary plus keeps the planner off the primary-key range scan.
  const cutoff = now - cfg.retention * 1000, inFiles = "AND +key >= ?1 AND +key < ?2";
  const files = await env.DB.prepare(`SELECT key FROM records WHERE json_extract(body, '$.state') = 'deleting' ${inFiles}
    UNION ALL SELECT key FROM records WHERE json_extract(body, '$.expiresAt') <= ?3 ${inFiles}
    UNION ALL SELECT key FROM records WHERE json_extract(body, '$.downloads') >= json_extract(body, '$.maxDownloads')
      AND coalesce(json_extract(body, '$.exhaustedAt'), json_extract(body, '$.createdAt')) <= ?3 ${inFiles}
    LIMIT 4`).bind(META, META + "\uffff", cutoff).all();
  for (const [prefix, field] of [[LOGINS, "resetAt"], [INVITES, "validUntil"]]) {
    await env.DB.prepare("DELETE FROM records WHERE key >= ?1 AND key < ?2 AND json_extract(body, '$." + field + "') <= ?3")
      .bind(prefix, prefix + "\uffff", now).run();
  }
  for (const row of files.results) {
    const fresh = await readRecord(env, row.key);
    if (fresh && (fresh.value.state === "deleting" ||
      (fresh.value.expiresAt !== null && fresh.value.expiresAt <= cutoff) ||
      (exhausted(fresh.value) && (fresh.value.exhaustedAt ?? fresh.value.createdAt) <= cutoff))) {
      try { await removeFile(env, fresh.value.id, fresh); deleted++; }
      catch (error) { if (!(error instanceof ApiError && error.code === "CONFLICT")) throw error; }
    }
  }
  const sessions = await env.DB.prepare("SELECT body FROM records WHERE key >= ?1 AND key < ?2 AND json_extract(body, '$.deadline') <= ?3 LIMIT 4")
    .bind(SESSIONS, SESSIONS + "\uffff", now).all();
  for (const row of sessions.results) {
    await abortUpload(env, JSON.parse(row.body).id); aborted++;
  }
  const prunedRevisions = await cleanupHandoffRevisions(env, now);
  return { deleted, aborted, prunedRevisions };
}
export default {
  fetch: fetchHandler,
  async scheduled(event, env, context) { context.waitUntil(cleanup(env)); },
};
export { cleanup, PART_BYTES, ROOT, META, DATA, SESSIONS, OWNERS, readRecord, writeRecord };

export { ApiError, VERSION, logFailure, config, readJson, signValue, verifyValue, googleEnabled, googleLogin, currentUser, allowedEmail,
  sameOrigin, validFolder, listFiles, getFile, publicRecord, createUpload, uploadPart, completeUpload, abortUpload,
  passkeysExist, listFolders, oauthUserId };
