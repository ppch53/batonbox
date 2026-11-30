// Generate clean README screenshots against local in-process test doubles only.
import http from 'node:http';
import { once } from 'node:events';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import worker from '../src/worker.js';
import { mcp } from '../src/mcp.js';
import { createHandoff } from '../src/handoffs.js';
import { MemoryR2 } from './memory-r2.js';
import { SqliteD1 } from './sqlite-d1.js';
import { bundleWorker } from './bundle.js';

const imageDir = fileURLToPath(new URL('../docs/images/', import.meta.url));
await mkdir(imageDir, { recursive: true });
const assetRoot = resolve(fileURLToPath(new URL('../public/', import.meta.url)));
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const env = {
  FILES: new MemoryR2(),
  DB: new SqliteD1(),
  SESSION_SECRET: 'readme-screenshots-local-secret-0123456789abcdef',
  ADMIN_API_TOKEN: 'readme-screenshots-admin-token-0123456789abcdef',
  GOOGLE_CLIENT_ID: 'readme-demo.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'readme-demo-not-a-secret',
  ALLOWED_EMAILS: 'demo@example.com',
  PUBLIC_BASE_URL: 'https://files.example.com',
  ASSETS: { async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    const file = resolve(assetRoot, '.' + (path === '/' ? '/index.html' : path === '/collaboration' ? '/collaboration.html' : path));
    if (!file.startsWith(assetRoot + '/') || file.includes('..')) return new Response('Not found', { status: 404 });
    try {
      const bytes = await readFile(file);
      return new Response(bytes, { headers: { 'content-type': mime[extname(file)] || 'application/octet-stream' } });
    } catch { return new Response('Not found', { status: 404 }); }
  } },
};

const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (url === 'https://oauth2.googleapis.com/token') return Promise.resolve(Response.json({ access_token: 'readme-demo-google-token' }));
  if (url === 'https://openidconnect.googleapis.com/v1/userinfo') return Promise.resolve(Response.json({
    sub: 'readme-demo-account', email: 'demo@example.com', email_verified: true, name: 'Demo',
  }));
  return nativeFetch(input, init);
};

const server = http.createServer(async (req, res) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    if (headers.has('cookie')) headers.set('cookie', headers.get('cookie').replaceAll('preview-r2links_', '__Host-r2links_'));
    const origin = headers.get('origin') || ((headers.get('x-forwarded-proto') || 'http') + '://' + (headers.get('x-forwarded-host') || req.headers.host));
    const request = new Request(origin + req.url, {
      method: req.method,
      headers,
      ...(!['GET', 'HEAD'].includes(req.method) ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
    });
    const response = await worker.fetch(request, env);
    const out = new Headers(response.headers);
    const cookies = out.getSetCookie();
    out.delete('set-cookie');
    const target = out.get('location');
    if (target?.startsWith('https://accounts.google.com/')) {
      const state = new URL(target).searchParams.get('state');
      out.set('location', '/api/auth/google/callback?code=readme-demo&state=' + encodeURIComponent(state));
    }
    for (const [name, value] of out) res.setHeader(name, value);
    if (cookies.length) {
      res.setHeader('set-cookie', cookies.map(value => value.replaceAll('__Host-r2links_', 'preview-r2links_').replace(/; Secure/gi, '')));
    }
    res.statusCode = response.status;
    if (response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
  } catch (error) {
    res.statusCode = 500;
    res.end(error.stack || error.message);
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;

async function api(path, { method = 'GET', json, body, headers = {} } = {}) {
  const response = await nativeFetch(origin + path, {
    method,
    headers: {
      authorization: 'Bearer ' + env.ADMIN_API_TOKEN,
      ...(json !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(json !== undefined ? { body: JSON.stringify(json) } : body !== undefined ? { body } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new Error(method + ' ' + path + ' -> ' + response.status + ' ' + JSON.stringify(payload));
  return payload?.data;
}

async function uploadDemoFile({ name, folder = '', size, contentType = 'application/octet-stream', ttlSeconds = 604800, expiresAt, maxDownloads = null, password = '' }) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + name.length) % 251;
  const task = await api('/api/uploads', { method: 'POST', json: {
    name, size, contentType, folder, ttlSeconds, maxDownloads,
    ...(expiresAt ? { expiresAt } : {}),
    ...(password ? { password } : {}),
  } });
  const parts = [];
  if (size) {
    const part = await api(`/api/uploads/${task.id}/parts/1`, {
      method: 'PUT', body: bytes, headers: { 'content-type': 'application/octet-stream' },
    });
    parts.push(part);
  }
  return api(`/api/uploads/${task.id}/complete`, { method: 'POST', json: { parts } });
}

async function callMcp(name, args, { folder = '周报', agent = 'claude-demo', agentName = 'Claude' } = {}) {
  const response = await mcp(new Request('https://files.example.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), env, {
    auth: { scope: ['files:read', 'files:write', 'collab:read', 'collab:write'] },
    props: { email: 'demo@example.com', folder, agent, agentName },
  });
  const body = await response.json();
  if (body.error) throw new Error(name + ': ' + body.error.message);
  const result = body.result;
  if (!result || result.isError) throw new Error(name + ': ' + (result?.content?.[0]?.text || 'MCP call failed'));
  return result.structuredContent;
}

const soon = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
const files = {};
files.sales = await uploadDemoFile({ name: 'sales-export.csv', folder: '周报', size: 243_118, contentType: 'text/csv', ttlSeconds: 604800, maxDownloads: 5 });
files.notes = await uploadDemoFile({ name: 'weekly-notes.md', folder: '周报', size: 18_204, contentType: 'text/markdown', ttlSeconds: 259200, password: 'demo-pass-2026' });
files.mock = await uploadDemoFile({ name: 'homepage-mock.png', folder: '设计稿', size: 1_438_221, contentType: 'image/png', ttlSeconds: null });
files.guide = await uploadDemoFile({ name: 'brand-guide.pdf', folder: '设计稿', size: 2_304_882, contentType: 'application/pdf', ttlSeconds: 604800, expiresAt: soon });
files.runbook = await uploadDemoFile({ name: 'agent-runbook.json', folder: '资料', size: 84_120, contentType: 'application/json', ttlSeconds: 604800, maxDownloads: 2 });
files.minutes = await uploadDemoFile({ name: 'meeting-notes.txt', size: 12_480, contentType: 'text/plain', ttlSeconds: 604800 });
files.result = await uploadDemoFile({ name: 'weekly-result.csv', folder: '周报', size: 118_430, contentType: 'text/csv', ttlSeconds: 604800 });
if (!files.sales.url.startsWith('https://files.example.com/')) throw new Error('demo direct link is not canonical: ' + files.sales.url);

await api('/api/clipboard?folder=' + encodeURIComponent('周报'), { method: 'PUT', json: {
  version: 0,
  text: '周报接力备注\n\n1. 输入文件：sales-export.csv\n2. 验收重点：客户编号去重、异常行保留、结果列名固定\n3. Agent B 交付后请人工抽查前 20 行',
} });

const human = { id: 'user:readme-demo', label: 'Demo' };
const handoffBase = '任务：整理 11 月销售周报\n\n输入文件：sales-export.csv\n\n要求：\n1. 按客户名称去重，保留最新一条订单。\n2. 汇总每周收入和订单数。\n3. 标记金额异常或缺少客户编号的行。\n4. 输出 result.csv，并在交付说明里写清异常行数量。\n';
const review = await createHandoff(env, '周报', human, { instruction: handoffBase, inputFileIds: [files.sales.id] });
await new Promise(resolve => setTimeout(resolve, 3));
const claudeEdit = await callMcp('update_handoff', {
  id: review.id,
  expectedRevision: 1,
  summary: 'Claude：收紧去重口径，并删除尚未定义的异常描述。',
  edits: [
    { find: '按客户名称去重，保留最新一条订单。', replace: '按客户编号去重；若同一客户有多条订单，保留 updated_at 最新的一条。', comment: 'Claude：客户名称可能中英文混写，用编号更稳定。' },
    { find: '金额异常或', replace: '', comment: 'Claude：建议先明确“异常”的阈值。' }
  ],
}, { agent: 'claude-review', agentName: 'Claude' });
await callMcp('update_handoff', {
  id: review.id,
  expectedRevision: 2,
  summary: 'Codex：补充固定列名和人工复核要求，避免下游脚本读取失败。',
  edits: [
    { find: '4. 输出 result.csv', replace: '4. 输出 result.csv，列名保持 customer_id,amount,currency,order_count', comment: 'Codex：下游脚本按固定列名读取。' },
    { find: '并在交付说明里写清异常行数量。', replace: '并在交付说明里写清需要人工复核的行数。', comment: 'Codex：异常阈值未定前先人工复核。' },
    { append: '\n5. 对无法确定的行保留原文并加上 review_flag=true。', comment: 'Codex：避免静默丢行。' },
  ],
}, { agent: 'codex-review', agentName: 'Codex' });

await new Promise(resolve => setTimeout(resolve, 3));
const claimed = await createHandoff(env, '周报', human, {
  instruction: '任务：检查本周失败任务日志\n\n请下载 weekly-notes.md，归纳三类最常见错误，给出每类的示例行号和下一步排查建议。',
  inputFileIds: [files.notes.id],
});
await callMcp('claim_handoff', { id: claimed.id }, { agent: 'codex-worker', agentName: 'Codex' });

await new Promise(resolve => setTimeout(resolve, 3));
const completed = await createHandoff(env, '周报', human, {
  instruction: '任务：生成销售周报摘要\n\n根据 sales-export.csv 输出一份摘要 CSV，包含客户数、订单数和收入合计。',
  inputFileIds: [files.sales.id],
});
await callMcp('claim_handoff', { id: completed.id }, { agent: 'claude-worker', agentName: 'Claude' });
await callMcp('complete_handoff', { id: completed.id, resultFileIds: [files.result.id] }, { agent: 'claude-worker', agentName: 'Claude' });

async function shoot(page, name, options = {}) {
  await page.screenshot({ path: imageDir + name, ...options });
  console.log(name);
}

async function login(page) {
  await page.goto(origin + '/');
  await page.locator('#btn-google-login-top:enabled').click();
  await page.locator('#user-profile-chip').waitFor();
}

async function waitHome(page) {
  await page.goto(origin + '/?folder=' + encodeURIComponent('周报'));
  await page.locator('.file-item').nth(5).waitFor();
  await page.waitForFunction(() => document.querySelector('#clipboard-text')?.value.includes('周报接力备注'));
  await page.waitForTimeout(500);
}

let browser;
let mf;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  await login(page);
  await waitHome(page);
  await shoot(page, 'home-light.png', { fullPage: true });

  await page.locator('#btn-theme-toggle').click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  await page.mouse.move(720, 500);
  await page.waitForTimeout(350);
  await shoot(page, 'home-dark.png', { fullPage: true });
  await page.locator('#btn-theme-toggle').click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');

  const storage = await context.storageState();
  const mobileContext = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, storageState: storage,
  });
  const mobile = await mobileContext.newPage();
  await mobile.goto(origin + '/?folder=' + encodeURIComponent('周报'));
  await mobile.locator('.file-item').nth(5).waitFor();
  await mobile.waitForTimeout(500);
  await shoot(mobile, 'home-mobile.png');
  await mobileContext.close();

  await page.goto(origin + '/collaboration?folder=' + encodeURIComponent('周报'));
  await page.locator('.task-card').nth(2).waitFor();
  await page.waitForTimeout(500);
  await shoot(page, 'handoff-list.png');

  await page.locator(`button[data-detail="${review.id}"]`).first().click();
  await page.locator('.annotated-doc').waitFor();
  await page.locator('#toggle-history').click();
  await page.locator('.history-list').waitFor();
  await page.waitForTimeout(400);
  await shoot(page, 'handoff-review.png');

  // OAuth authorize page: real workerd runtime and OAuth provider, still fully local/mocked.
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  const modules = [{ type: 'ESModule', path: 'src/index.js', contents: await bundleWorker('src/index.js') }];
  mf = new Miniflare(convertV4MiniflareOptions({
    host: '127.0.0.1', port: 0, modules,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags || [],
    r2Buckets: ['FILES'], d1Databases: ['DB'], kvNamespaces: ['OAUTH_KV'],
    bindings: {
      SESSION_SECRET: 'readme-authorize-local-session-secret-0123456789',
      GOOGLE_CLIENT_ID: 'readme-demo', GOOGLE_CLIENT_SECRET: 'readme-demo', ALLOWED_EMAILS: 'demo@example.com',
    },
    outboundService(request) {
      if (request.url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'readme-demo-google' });
      if (request.url === 'https://openidconnect.googleapis.com/v1/userinfo') return Response.json({
        sub: 'readme-demo-account', email: 'demo@example.com', email_verified: true, name: 'Demo',
      });
      return new Response(null, { status: 404 });
    },
  }));
  const oauthOrigin = (await mf.ready).origin;
  const db = await mf.getD1Database('DB');
  for (const migration of readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()) {
    for (const statement of (await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8')).split(';').map(s => s.trim()).filter(Boolean)) {
      await db.prepare(statement).run();
    }
  }
  for (const folder of ['周报', '设计稿', '资料']) {
    await db.prepare('INSERT INTO records (key, body, version) VALUES (?1, ?2, 1)')
      .bind('_r2links/v1/clipboards/' + JSON.stringify(folder), JSON.stringify({ text: '', updatedAt: new Date().toISOString(), updatedBy: 'Demo' })).run();
  }
  const metadata = await (await nativeFetch(oauthOrigin + '/.well-known/oauth-authorization-server')).json();
  const callback = 'http://127.0.0.1:4319/connected';
  const registered = await nativeFetch(metadata.registration_endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callback], client_name: 'Claude Code', token_endpoint_auth_method: 'none' }),
  });
  if (registered.status !== 201) throw new Error('OAuth client registration failed: ' + registered.status);
  const { client_id: clientId } = await registered.json();
  const verifier = randomBytes(32).toString('base64url');
  const auth = new URL(metadata.authorization_endpoint);
  auth.search = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: callback,
    resource: oauthOrigin + '/mcp', scope: 'files:read files:write collab:read collab:write', state: 'readme-demo-state',
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  });

  const oauthContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  await oauthContext.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== oauthOrigin) return route.continue();
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const local = fileURLToPath(new URL('../public/' + file, import.meta.url));
    if (!file.includes('..') && existsSync(local) && statSync(local).isFile()) {
      return route.fulfill({ path: local, contentType: mime[extname(local)] || 'application/octet-stream' });
    }
    return route.continue();
  });
  const oauthPage = await oauthContext.newPage();
  const loginRedirect = await oauthPage.request.get(auth.href, { maxRedirects: 0 });
  const upstream = new URL(loginRedirect.headers().location);
  const back = new URL(upstream.searchParams.get('redirect_uri'));
  back.search = new URLSearchParams({ code: 'readme-demo-login', state: upstream.searchParams.get('state') });
  await oauthPage.goto(back.href);
  await oauthPage.waitForURL(u => u.pathname === '/agent/authorize');
  await oauthPage.getByRole('heading', { name: 'Claude Code', exact: true }).waitFor();
  await oauthPage.locator('input[name="folder"]').fill('周报');
  await oauthPage.waitForTimeout(500);
  await shoot(oauthPage, 'agent-authorize.png');
  await oauthContext.close();
} finally {
  await browser?.close();
  await mf?.dispose();
  server.close();
}
