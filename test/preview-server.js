// LOCAL QA ONLY. This server uses temporary in-memory R2 and mocked Google/Linux.do responses.
// It is not referenced by the production Worker or shipped as a public asset.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { Readable } from 'node:stream';
import worker from '../src/worker.js';
import { MemoryR2 } from './memory-r2.js';
import { SqliteD1 } from './sqlite-d1.js';

const portArg = process.argv.indexOf('--port');
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : process.env.PORT || process.env.QA_PORT || 8787);
const assetRoot = resolve(new URL('../public/', import.meta.url).pathname);
// --no-google / PREVIEW_NO_GOOGLE=1 drops the Google configuration and enables the
// first-run passkey setup flow with a fixed SETUP_TOKEN, for the passkey browser test.
const noGoogle = process.argv.includes('--no-google') || process.env.PREVIEW_NO_GOOGLE === '1';
// --canonical-localhost makes the worker treat http://localhost:<port> as the canonical
// origin, so the browser can exercise PUBLIC_BASE_URL behavior from 127.0.0.1.
const canonicalLocalhost = process.argv.includes('--canonical-localhost');
// --linuxdo adds a mocked Linux.do Connect provider; it can be combined with either mode above.
const linuxdo = process.argv.includes('--linuxdo');
// src/index.js cannot run under plain Node (cloudflare: imports), so in this mode the
// server itself answers like the OAuth entry does on a non-canonical host.
const env = {
  FILES: new MemoryR2(), DB: new SqliteD1(),
  SESSION_SECRET: 'local-preview-secret-not-for-production-123456789',
  ...(noGoogle ? { SETUP_TOKEN: 'qa-setup-token-for-preview' } : {
    GOOGLE_CLIENT_ID: 'local-preview.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'local-preview-not-a-google-secret',
    ALLOWED_EMAILS: 'qa@example.test',
  }),
  ...(linuxdo ? {
    LINUXDO_CLIENT_ID: 'local-preview-linuxdo',
    LINUXDO_CLIENT_SECRET: 'local-preview-not-a-linuxdo-secret',
    ALLOWED_LINUXDO_IDS: '10001',
  } : {}),
  ASSETS: { async fetch(request) {
    const path = decodeURIComponent(new URL(request.url).pathname);
    // Match the production asset service's extensionless HTML route.
    const file = resolve(assetRoot, '.' + (path === '/' ? '/index.html' : path === '/collaboration' ? '/collaboration.html' : path));
    if (!file.startsWith(assetRoot + '/')) return new Response('Not found', { status: 404 });
    try {
      const bytes = await readFile(file);
      return new Response(bytes, { headers: { 'content-type': ({ '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' })[extname(file)] || 'application/octet-stream' } });
    } catch { return new Response('Not found', { status: 404 }); }
  } },
};
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (input === 'https://oauth2.googleapis.com/token') return Promise.resolve(Response.json({ access_token: 'qa-google-response' }));
  if (input === 'https://openidconnect.googleapis.com/v1/userinfo') return Promise.resolve(Response.json({ sub: 'qa-account', email: 'qa@example.test', email_verified: true, name: '联调账号' }));
  if (input === 'https://connect.linux.do/oauth2/token') return Promise.resolve(Response.json({ access_token: 'qa-linuxdo-response' }));
  if (input === 'https://connect.linux.do/api/user') return Promise.resolve(Response.json({ id: 10001, username: 'qa_linuxdo', name: '联调 L 站', active: true, silenced: false }));
  return nativeFetch(input, init);
};
const server = http.createServer(async (req, res) => {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    if (headers.has('cookie')) headers.set('cookie', headers.get('cookie').replaceAll('preview-r2links_', '__Host-r2links_'));
    const origin = headers.get('origin') || ((headers.get('x-forwarded-proto') || 'http') + '://' + (headers.get('x-forwarded-host') || req.headers.host));
    const request = new Request(origin + req.url, { method: req.method, headers,
      ...(!['GET', 'HEAD'].includes(req.method) ? { body: Readable.toWeb(req), duplex: 'half' } : {}) });
    if (canonicalLocalhost && env.PUBLIC_BASE_URL && origin !== env.PUBLIC_BASE_URL &&
        (req.url.startsWith('/agent/') || req.url === '/mcp' || req.url.startsWith('/.well-known/oauth-'))) {
      res.statusCode = 400; res.end('请使用站点的规范地址'); return;
    }
    const response = await worker.fetch(request, env);
    const out = new Headers(response.headers);
    const cookies = out.getSetCookie(); out.delete('set-cookie');
    const target = out.get('location');
    if (target?.startsWith('https://accounts.google.com/')) {
      const state = new URL(target).searchParams.get('state');
      out.set('location', '/api/auth/google/callback?code=qa&state=' + encodeURIComponent(state));
    }
    if (target?.startsWith('https://connect.linux.do/oauth2/authorize')) {
      const upstream = new URL(target);
      const callback = new URL(upstream.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', 'qa');
      callback.searchParams.set('state', upstream.searchParams.get('state'));
      out.set('location', callback.href);
    }
    for (const [name, value] of out) res.setHeader(name, value);
    if (cookies.length) res.setHeader('set-cookie', cookies.map(value => value.replaceAll('__Host-r2links_', 'preview-r2links_').replace(/; Secure/gi, '')));
    res.statusCode = response.status;
    if (response.body) Readable.fromWeb(response.body).pipe(res); else res.end();
  } catch (error) { res.statusCode = 500; res.end(error.message); }
});
server.listen(port, process.env.PREVIEW_HOST || '0.0.0.0', () => {
  console.log('Local QA only: http://127.0.0.1:' + server.address().port);
  if (canonicalLocalhost) env.PUBLIC_BASE_URL = 'http://localhost:' + server.address().port;
});
