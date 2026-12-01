import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { bundleWorker } from './bundle.js';

const origin = 'https://files.example.test';
const callback = 'http://127.0.0.1:8910/callback';
const linuxdoUser = { id: 1189, username: 'qa_linuxdo', name: 'QA Linuxdo', active: true, silenced: false };
const bundled = await bundleWorker('src/index.js');

function miniflareOptions(persist, bindings, upstream) {
  return convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: 'src/index.js', contents: bundled }],
    compatibilityDate: '2026-11-12',
    r2Buckets: ['FILES'], d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
    bindings,
    resourcePersistencePath: persist,
    outboundService: upstream,
  });
}
async function migrate(mf) {
  const db = await mf.getD1Database('DB');
  const migrationsDir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort()) {
    await db.batch(readFileSync(new URL(file, migrationsDir), 'utf8').split(';')
      .filter(statement => statement.trim()).map(statement => db.prepare(statement)));
  }
}
function cookieOf(response, name) {
  return response.headers.getSetCookie().find(cookie => cookie.startsWith(name + '='))?.split(';')[0];
}
function upstreamFactory(state) {
  return request => {
    const url = new URL(request.url);
    if (url.hostname !== 'connect.linux.do') return new Response(null, { status: 404 });
    if (state.redirect === url.pathname) return Response.redirect('https://unexpected.example.test', 302);
    if (url.pathname === '/oauth2/token') return Response.json({ access_token: 'qa-linuxdo-access' });
    if (url.pathname === '/api/user') return Response.json(linuxdoUser);
    return new Response(null, { status: 404 });
  };
}
async function linuxdoLogin(mf, next) {
  const login = await mf.dispatchFetch(origin + '/api/auth/linuxdo?next=' + encodeURIComponent(next), { redirect: 'manual' });
  assert.equal(login.status, 302);
  const target = new URL(login.headers.get('location'));
  assert.equal(target.hostname, 'connect.linux.do');
  const callbackUrl = new URL(target.searchParams.get('redirect_uri'));
  callbackUrl.search = new URLSearchParams({ code: 'qa-code', state: target.searchParams.get('state') });
  const response = await mf.dispatchFetch(callbackUrl, {
    redirect: 'manual', headers: { cookie: cookieOf(login, '__Host-r2links_linuxdo') },
  });
  return response;
}
async function registerAndAuthorizePath(mf) {
  const registered = await mf.dispatchFetch(origin + '/agent/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Linuxdo QA', redirect_uris: [callback], token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.client_id, response_type: 'code', scope: 'files:read', redirect_uri: callback,
    resource: origin + '/mcp', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), state: 'qa-state',
  });
  return { client, verifier, path: '/agent/authorize?' + params };
}

test('workerd Linux.do login completes MCP OAuth and revocation survives setOptions storage', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'batonbox-linuxdo-workerd-'));
  const upstreamState = { redirect: null };
  const bindings = {
    SESSION_SECRET: 'linuxdo-workerd-session-secret-at-least-32',
    LINUXDO_CLIENT_ID: 'linuxdo-workerd-client', LINUXDO_CLIENT_SECRET: 'linuxdo-workerd-secret',
    ALLOWED_LINUXDO_IDS: '1189',
    GOOGLE_CLIENT_ID: 'google-workerd-client', GOOGLE_CLIENT_SECRET: 'google-workerd-secret',
    ALLOWED_EMAILS: 'owner@example.test',
  };
  const upstream = upstreamFactory(upstreamState);
  const mf = new Miniflare(miniflareOptions(persist, bindings, upstream));
  t.after(async () => { await mf.dispose(); rmSync(persist, { recursive: true, force: true }); });
  await migrate(mf);

  // With both Google and Linux.do configured and no passkeys, the authorize page must
  // return home for a provider choice instead of jumping straight to Google.
  const first = await registerAndAuthorizePath(mf);
  const bounced = await mf.dispatchFetch(origin + first.path, { redirect: 'manual' });
  assert.equal(bounced.status, 302);
  assert.equal(bounced.headers.get('location'), '/?next=' + encodeURIComponent(first.path));

  // Redirects from either upstream endpoint are rejected rather than followed.
  for (const [path, code] of [
    ['/oauth2/token', 'LINUXDO_TOKEN_FAILED'],
    ['/api/user', 'LINUXDO_USERINFO_FAILED'],
  ]) {
    upstreamState.redirect = path;
    const failed = await linuxdoLogin(mf, '/');
    assert.equal(failed.status, 303);
    assert.equal(failed.headers.get('location'), '/?login_error=' + code);
  }
  upstreamState.redirect = null;

  // Login returns to the exact authorize URL, the consent page renders, and approval
  // produces a PKCE access token accepted by /mcp.
  const login = await linuxdoLogin(mf, first.path);
  assert.equal(login.status, 302);
  assert.equal(login.headers.get('location'), first.path);
  const session = cookieOf(login, '__Host-r2links_session');
  assert.ok(session);
  const consent = await mf.dispatchFetch(origin + first.path, { headers: { cookie: session } });
  assert.equal(consent.status, 200);
  const html = await consent.text();
  assert.ok(html.includes('Linuxdo QA'));
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle);
  const binding = consent.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const form = new URLSearchParams({ handle, decision: 'approve', folder: '联调', scope: 'files:read' });
  const approved = await mf.dispatchFetch(origin + '/agent/authorize', {
    method: 'POST', redirect: 'manual', headers: { cookie: session + '; ' + binding, origin }, body: form,
  });
  assert.equal(approved.status, 303, await approved.text());
  const redirected = new URL(approved.headers.get('location'));
  assert.equal(redirected.origin + redirected.pathname, callback);
  assert.equal(redirected.searchParams.get('state'), 'qa-state');
  const tokenResponse = await mf.dispatchFetch(origin + '/agent/token', {
    method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: first.client.client_id, redirect_uri: callback,
      code: redirected.searchParams.get('code'), code_verifier: first.verifier, resource: origin + '/mcp',
    }),
  });
  if (tokenResponse.status !== 200) assert.fail(await tokenResponse.text());
  const token = (await tokenResponse.json()).access_token;
  assert.ok(token);
  const rpc = () => mf.dispatchFetch(origin + '/mcp', {
    method: 'POST', headers: {
      authorization: 'Bearer ' + token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal((await rpc()).status, 200);

  // Restart the runtime with the allowlist changed but the same persistent D1/KV/R2 root.
  await mf.setOptions(miniflareOptions(persist, { ...bindings, ALLOWED_LINUXDO_IDS: '42' }, upstream));
  assert.equal((await rpc()).status, 403);
  const files = await mf.dispatchFetch(origin + '/api/files', { headers: { cookie: session } });
  assert.equal(files.status, 401);
});

test('workerd unauthenticated authorize with Linux.do only returns home', async t => {
  const persist = mkdtempSync(join(tmpdir(), 'batonbox-linuxdo-only-'));
  const mf = new Miniflare(miniflareOptions(persist, {
    SESSION_SECRET: 'linuxdo-workerd-session-secret-at-least-32',
    LINUXDO_CLIENT_ID: 'linuxdo-workerd-client', LINUXDO_CLIENT_SECRET: 'linuxdo-workerd-secret',
    ALLOWED_LINUXDO_IDS: '1189',
  }, upstreamFactory({ redirect: null })));
  t.after(async () => { await mf.dispose(); rmSync(persist, { recursive: true, force: true }); });
  await migrate(mf);
  const { path } = await registerAndAuthorizePath(mf);
  const response = await mf.dispatchFetch(origin + path, { redirect: 'manual' });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), '/?next=' + encodeURIComponent(path));
});
