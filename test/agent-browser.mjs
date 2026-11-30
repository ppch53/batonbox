// Local Worker, temporary OAuth clients and mocked external services.
// The browser supplies its own Origin, cookies and navigation headers.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const fixtureClient = 'https://client.example.test/oauth/client.json';
const receiver = createServer((_req, res) => res.end('QA callback'));
receiver.listen(0, '127.0.0.1');
await once(receiver, 'listening');
const callback = 'http://127.0.0.1:' + receiver.address().port + '/connected';
const source = path => readFile(new URL(path, import.meta.url), 'utf8');
const config = JSON.parse(await source('../wrangler.jsonc'));
// workerd cannot resolve bare npm imports, so the whole worker is bundled like wrangler deploy does.
const { bundleWorker } = await import('./bundle.js');
const modules = [{ type: 'ESModule', path: 'src/index.js', contents: await bundleWorker('src/index.js') }];
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyUrl = 'https://client.example.test/oauth/jwks.json';
function clientAssertion(issuer) {
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const header = encode({ alg: 'RS256', kid: 'qa' });
  const payload = encode({ iss: fixtureClient, sub: fixtureClient, aud: issuer,
    jti: randomUUID(), exp: Math.floor(Date.now() / 1000) + 60 });
  const input = header + '.' + payload;
  return input + '.' + sign('sha256', Buffer.from(input), privateKey).toString('base64url');
}
const clientMetadata = {
  client_id: fixtureClient, client_name: 'Metadata QA', redirect_uris: [callback],
  token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  jwks_uri: keyUrl,
};
let metadataReads = 0;
const mf = new Miniflare(convertV4MiniflareOptions({
  host: '127.0.0.1', port: 0, modules, compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags || [],
  r2Buckets: ['FILES'], d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
  bindings: { SESSION_SECRET: 'temporary-agent-browser-qa-session-secret',
    GOOGLE_CLIENT_ID: 'browser-qa', GOOGLE_CLIENT_SECRET: 'browser-qa', ALLOWED_EMAILS: 'qa@example.test' },
  outboundService(request) {
    if (request.url === keyUrl) return Response.json({ keys: [{ ...publicKey.export({format:'jwk'}), kid: 'qa', alg: 'RS256' }] });
    if (request.url === fixtureClient) {
      metadataReads++;
      return Response.json(clientMetadata);
    }
    if (request.url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'qa-google' });
    if (request.url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({
      sub: 'browser-qa', email: 'qa@example.test', email_verified: true,
    });
    return new Response(null, { status: 404 });
  },
}));
let browser;
try {
  const origin = (await mf.ready).origin;
  // The mirrored production schema: googleCallback and session validation read owner rows from D1.
  const db = await mf.getD1Database('DB');
  for (const migration of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    for (const statement of (await source('../migrations/' + migration)).split(';').map(s => s.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  const metadata = await (await fetch(origin + '/.well-known/oauth-authorization-server')).json();
  const registered = await fetch(metadata.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callback], client_name: 'Registered QA', token_endpoint_auth_method: 'none' }),
  });
  assert.equal(registered.status, 201);
  const {client_id: registeredId} = await registered.json();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  async function submit(path, name) {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path && r.request().method() === 'POST'),
      page.getByRole('button', { name, exact: true }).click(),
    ]);
    const submittedOrigin = await response.request().headerValue('origin');
    assert.equal(response.status(), 303, 'Form POST ' + path + ' returned ' + response.status() + ' with Origin ' + submittedOrigin);
    assert.equal(submittedOrigin, origin);
  }
  const cases = [[registeredId, 'Registered QA', 'none'], [fixtureClient, 'Metadata QA', 'none'],
    [fixtureClient, 'Metadata QA', 'private_key_jwt']];
  for (const [client, name, method] of cases) {
    if (client === fixtureClient) assert.equal(metadata.client_id_metadata_document_supported, true);
    const verifier = randomBytes(32).toString('base64url');
    const auth = new URL(metadata.authorization_endpoint);
    auth.search = new URLSearchParams({ client_id: client, response_type: 'code', redirect_uri: callback,
      resource: origin + '/mcp', scope: 'files:read', state: 'qa-state', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    if (client === registeredId) {
      const login = await page.request.get(auth.href, { maxRedirects: 0 });
      assert.equal(login.status(), 302);
      const upstream = new URL(login.headers().location);
      assert.equal(upstream.hostname, 'accounts.google.com');
      const back = new URL(upstream.searchParams.get('redirect_uri'));
      assert.equal(back.origin, origin);
      back.search = new URLSearchParams({ code: 'qa-login', state: upstream.searchParams.get('state') });
      await page.goto(back.href);
    } else await page.goto(auth.href);
    assert.equal(new URL(page.url()).pathname, '/agent/authorize');
    await page.getByRole('heading', { name, exact: true }).waitFor();
    await submit('/agent/authorize', '拒绝');
    await page.waitForURL(u => u.origin + u.pathname === callback);
    const denied = new URL(page.url()).searchParams;
    assert.equal(denied.get('error'), 'access_denied');
    assert.equal(denied.get('iss'), metadata.issuer);
    assert.equal(denied.get('state'), 'qa-state');
    await page.goto(auth.href);
    await submit('/agent/authorize', '允许访问');
    await page.waitForURL(u => u.origin + u.pathname === callback);
    const result = new URL(page.url()).searchParams;
    assert.equal(result.get('state'), 'qa-state');
    assert.equal(result.get('iss'), metadata.issuer);
    const tokenForm = new URLSearchParams({
      grant_type: 'authorization_code', client_id: client, redirect_uri: callback, code: result.get('code'),
      code_verifier: verifier, resource: origin + '/mcp',
    });
    if (method === 'private_key_jwt') {
      assert.ok(metadata.token_endpoint_auth_methods_supported.includes(method));
      tokenForm.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
      tokenForm.set('client_assertion', clientAssertion(metadata.issuer));
    }
    const exchange = await fetch(metadata.token_endpoint, { method: 'POST', body: tokenForm });
    assert.equal(exchange.status, 200);
    const { access_token } = await exchange.json();
    const listTools = () => fetch(origin + '/mcp', { method: 'POST', headers: {
      authorization: 'Bearer ' + access_token, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
    const tools = await listTools();
    assert.equal(tools.status, 200);
    assert.ok((await tools.json()).result.tools.some(t => t.name === 'list_files'));
    await page.goto(origin + '/agent/grants');
    await submit('/agent/grants', '撤销授权');
    assert.equal((await listTools()).status, 401);
    console.log(name + ' (' + method + '): real browser deny, approve, PKCE, MCP tools and revoke passed.');
  }

  // Mixed mode: a passkey row exists, so unauthenticated /agent/* requests bounce through
  // home's admin-only login instead of going straight to Google.
  await db.prepare("INSERT INTO records (key, body, version) VALUES (?1, '{}', 1)")
    .bind('_r2links/v1/passkeys/qa-mixed-mode').run();
  const mixedContext = await browser.newContext();
  const mixedPage = await mixedContext.newPage();
  // Miniflare here has no assets binding, so emulate it: real public/ files locally,
  // everything else (/api/*, /agent/*) continues to the worker.
  const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml' };
  await mixedContext.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.continue();
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const local = fileURLToPath(new URL('../public/' + file, import.meta.url));
    if (!file.includes('..') && existsSync(local) && statSync(local).isFile()) {
      return route.fulfill({ path: local, contentType: mime[extname(local)] || 'application/octet-stream' });
    }
    return route.continue();
  });
  // The /api/auth/google → Google hop is a server redirect, so it never reaches the
  // router: abort the document navigation and replay it headlessly instead.
  await mixedContext.route(origin + '/api/auth/google*', route => route.abort());
  const mixedAuth = new URL(metadata.authorization_endpoint);
  mixedAuth.search = new URLSearchParams({ client_id: registeredId, response_type: 'code',
    redirect_uri: callback, resource: origin + '/mcp', scope: 'files:read', state: 'qa-state',
    code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(randomBytes(32)).digest('base64url') });
  // The 302 → /?next= hop happens inside the network layer, so assert it headlessly,
  // then drive the real home page navigation (which the assets route does intercept).
  const bounced = await mixedContext.request.get(mixedAuth.href, { maxRedirects: 0 });
  assert.equal(bounced.status(), 302);
  assert.equal(bounced.headers().location, '/?next=' + encodeURIComponent(mixedAuth.pathname + mixedAuth.search));
  await mixedPage.goto(origin + bounced.headers().location);
  await mixedPage.locator('#login-dialog[open]').waitFor();
  // Admin-only dialog: no lite password form, no register toggle.
  assert.equal(await mixedPage.locator('#login-form').isVisible(), false);
  assert.equal(await mixedPage.locator('#login-mode').isVisible(), false);
  const [googleRequest] = await Promise.all([
    mixedPage.waitForRequest(r => r.url().startsWith(origin + '/api/auth/google')),
    mixedPage.locator('#login-google').click(),
  ]);
  const googleRedirect = await mixedContext.request.get(googleRequest.url(), { maxRedirects: 0 });
  assert.equal(googleRedirect.status(), 302);
  const upstream = new URL(googleRedirect.headers().location);
  assert.equal(upstream.hostname, 'accounts.google.com');
  const mixedBack = new URL(upstream.searchParams.get('redirect_uri'));
  assert.equal(mixedBack.origin, origin);
  mixedBack.search = new URLSearchParams({ code: 'qa-login', state: upstream.searchParams.get('state') });
  await mixedPage.goto(mixedBack.href);
  // The signed returnTo lands back on the full original authorize query.
  await mixedPage.waitForURL(u => u.pathname === '/agent/authorize');
  assert.equal(new URL(mixedPage.url()).search, mixedAuth.search);
  await mixedPage.getByRole('heading', { name: 'Registered QA', exact: true }).waitFor();
  // Server-rendered folder candidates: 未分组 first.
  const firstOption = mixedPage.locator('#folder-candidates option').first();
  assert.equal(await firstOption.getAttribute('value'), '');
  const grantFolder = 'QA 组/特殊 "x"';
  await mixedPage.locator('input[name="folder"]').fill(grantFolder);
  const [approved] = await Promise.all([
    mixedPage.waitForResponse(r => r.url() === origin + '/agent/authorize' && r.request().method() === 'POST'),
    mixedPage.getByRole('button', { name: '允许访问', exact: true }).click(),
  ]);
  assert.equal(approved.status(), 303);
  await mixedPage.waitForURL(u => u.origin + u.pathname === callback);
  // After approving, GET /api/folders (index.js → OAUTH_PROVIDER wiring) lists the grant folder.
  const foldersResponse = await mixedContext.request.get(origin + '/api/folders');
  assert.equal(foldersResponse.status(), 200);
  const folderItems = (await foldersResponse.json()).data.items;
  assert.ok(folderItems.includes(grantFolder), JSON.stringify(folderItems));

  // /agent/grants: strict CSP plus the copy button with its manual fallback dialog.
  const grantsPage = await mixedContext.request.get(origin + '/agent/grants');
  const csp = grantsPage.headers()['content-security-policy'];
  assert.ok(csp.includes("script-src 'self'") && !csp.includes('unsafe-inline'), csp);
  await mixedContext.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await mixedPage.goto(origin + '/agent/grants');
  await mixedPage.locator('#mcp-copy').click();
  await mixedPage.waitForFunction(() => document.getElementById('mcp-copy').textContent === '已复制');
  assert.equal(await mixedPage.evaluate(() => navigator.clipboard.readText()), origin + '/mcp');
  await mixedPage.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: () => Promise.reject(new DOMException('denied', 'NotAllowedError')),
    });
  });
  await mixedPage.reload();
  await mixedPage.locator('#mcp-copy').click();
  await mixedPage.locator('#copy-fallback[open]').waitFor();
  assert.equal(await mixedPage.locator('#copy-fallback textarea').inputValue(), origin + '/mcp');
  await mixedPage.locator('#copy-fallback button').click();
  // Revoking from the grants page still works in mixed mode.
  const [revoked] = await Promise.all([
    mixedPage.waitForResponse(r => r.url() === origin + '/agent/grants' && r.request().method() === 'POST'),
    mixedPage.getByRole('button', { name: '撤销授权', exact: true }).click(),
  ]);
  assert.equal(revoked.status(), 303);
  const afterRevoke = await mixedContext.request.get(origin + '/api/folders');
  assert.ok(!(await afterRevoke.json()).data.items.includes(grantFolder));
  await mixedContext.close();
  console.log('mixed mode: next round trip via Google button, folder datalist, /api/folders grants, grants copy + fallback passed.');

  // Local passkey admin (no Google): a second instance with SETUP_TOKEN only. The OAuth
  // library rejects a "local:owner" userId with a colon, so approvals used to 500.
  const mf2 = new Miniflare(convertV4MiniflareOptions({
    host: 'localhost', port: 0, modules, compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags || [],
    r2Buckets: ['FILES'], d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
    bindings: { SESSION_SECRET: 'temporary-agent-browser-qa-session-secret', SETUP_TOKEN: 'qa-local-setup-token' },
    outboundService() { return new Response(null, { status: 404 }); },
  }));
  try {
    const origin2 = (await mf2.ready).origin.replace('127.0.0.1', 'localhost');
    const db2 = await mf2.getD1Database('DB');
    for (const migration of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
      for (const statement of (await source('../migrations/' + migration)).split(';').map(s => s.trim()).filter(Boolean)) {
        await db2.prepare(statement).run();
      }
    }
    const metadata2 = await (await fetch(origin2 + '/.well-known/oauth-authorization-server')).json();
    const registered2 = await fetch(metadata2.registration_endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [callback], client_name: 'Registered QA', token_endpoint_auth_method: 'none' }),
    });
    assert.equal(registered2.status, 201);
    const { client_id: registeredId2 } = await registered2.json();

    const localContext = await browser.newContext();
    const localPage = await localContext.newPage();
    await localContext.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin2) return route.continue();
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const local = fileURLToPath(new URL('../public/' + file, import.meta.url));
      if (!file.includes('..') && existsSync(local) && statSync(local).isFile()) {
        return route.fulfill({ path: local, contentType: mime[extname(local)] || 'application/octet-stream' });
      }
      return route.continue();
    });
    const cdp = await localContext.newCDPSession(localPage);
    await cdp.send('WebAuthn.enable');
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });

    // Create the local admin through the real home setup dialog.
    await localPage.goto(origin2 + '/');
    await localPage.locator('#setup-dialog[open]').waitFor();
    await localPage.locator('#setup-token').fill('qa-local-setup-token');
    await localPage.locator('#setup-submit').click();
    await localPage.locator('#user-profile-chip').waitFor();
    await localPage.locator('#user-profile-chip summary').click();
    await localPage.locator('#btn-google-logout').click();
    await localPage.locator('#logout-dialog button.logout-confirm').click();
    await localPage.locator('#btn-google-login-top:visible').waitFor();

    const verifier2 = randomBytes(32).toString('base64url');
    const localAuth = new URL(metadata2.authorization_endpoint);
    localAuth.search = new URLSearchParams({ client_id: registeredId2, response_type: 'code',
      redirect_uri: callback, resource: origin2 + '/mcp', scope: 'files:read collab:read',
      state: 'qa-state', code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier2).digest('base64url') });
    const bounced2 = await localContext.request.get(localAuth.href, { maxRedirects: 0 });
    assert.equal(bounced2.status(), 302);
    assert.equal(bounced2.headers().location, '/?next=' + encodeURIComponent(localAuth.pathname + localAuth.search));
    await localPage.goto(origin2 + bounced2.headers().location);
    await localPage.locator('#login-dialog[open]').waitFor();
    assert.equal(await localPage.locator('#login-passkey').isVisible(), true);
    await localPage.locator('#login-passkey').click();
    await localPage.waitForURL(u => u.pathname === '/agent/authorize');
    assert.equal(new URL(localPage.url()).search, localAuth.search);
    await localPage.getByRole('heading', { name: 'Registered QA', exact: true }).waitFor();
    const localFolder = '本地QA组';
    await localPage.locator('input[name="folder"]').fill(localFolder);
    const [localApproved] = await Promise.all([
      localPage.waitForResponse(r => r.url() === origin2 + '/agent/authorize' && r.request().method() === 'POST'),
      localPage.getByRole('button', { name: '允许访问', exact: true }).click(),
    ]);
    assert.equal(localApproved.status(), 303, 'local-owner consent must not 500');
    await localPage.waitForURL(u => u.origin + u.pathname === callback);
    const localResult = new URL(localPage.url()).searchParams;
    const exchange2 = await fetch(metadata2.token_endpoint, { method: 'POST', body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: registeredId2, redirect_uri: callback,
      code: localResult.get('code'), code_verifier: verifier2, resource: origin2 + '/mcp' }) });
    assert.equal(exchange2.status, 200);
    const { access_token: localToken } = await exchange2.json();
    const mcpCall = () => fetch(origin2 + '/mcp', { method: 'POST', headers: {
      authorization: 'Bearer ' + localToken, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'get_workspace_context', arguments: {} } }) });
    const called = await mcpCall();
    assert.equal(called.status, 200);
    assert.ok((await called.json()).result);
    const localFolders = await localContext.request.get(origin2 + '/api/folders');
    assert.ok((await localFolders.json()).data.items.includes(localFolder));
    await localPage.goto(origin2 + '/agent/grants');
    await localPage.locator('.grant-list li').waitFor();
    const [localRevoked] = await Promise.all([
      localPage.waitForResponse(r => r.url() === origin2 + '/agent/grants' && r.request().method() === 'POST'),
      localPage.getByRole('button', { name: '撤销授权', exact: true }).click(),
    ]);
    assert.equal(localRevoked.status(), 303);
    assert.equal((await mcpCall()).status, 401);
    const foldersAfter = await localContext.request.get(origin2 + '/api/folders');
    assert.ok(!(await foldersAfter.json()).data.items.includes(localFolder));
    await localContext.close();
    console.log('local passkey admin: setup, next bounce, consent approve (no 500), PKCE token, MCP call, folder grant and revoke passed.');
  } finally {
    await mf2.dispose();
  }

  assert.ok(metadataReads > 0);
} finally {
  receiver.close();
  try { await browser?.close(); } finally { await mf.dispose(); }
}
