import { AuthorizationError, OAuthError, OAuthProvider, getOAuthApi } from '@cloudflare/workers-oauth-provider';
import worker, { ApiError, config, currentUser, googleEnabled, googleLogin, logFailure, sameOrigin, validFolder, passkeysExist, listFolders, oauthUserId } from './worker.js';
import { mcp, transfer } from './mcp.js';
import { linuxdoEnabled } from './linuxdo.js';
import { workspaceNav } from '../public/workspace-nav.js';

const scopeNames = {
  'files:read': '查看和下载文件',
  'files:write': '上传文件',
  'collab:read': '读取交接单与剪贴板',
  'collab:write': '编辑与操作交接单、剪贴板',
  offline_access: '保持登录',
};
function escape(value) {
  return String(value).replace(/[&<>"']/g, (char) => '&#' + char.charCodeAt(0) + ';');
}
function page(title, body, headers = new Headers(), email = '', { script = null } = {}) {
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-store');
  // Browser form POSTs need a same-origin Origin for the consent and revoke checks.
  headers.set('referrer-policy', 'same-origin');
  headers.set(
    'content-security-policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'self'; img-src 'self'" +
      (script ? "; script-src 'self'" : ''),
  );
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<title>${escape(title)} · Batonbox</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/index.css"><link rel="stylesheet" href="/agent.css"><link rel="stylesheet" href="/workspace-nav.css"></head>
<body class="agent-page"><header class="topbar"><div class="topbar-inner"><a class="brand-group" href="/" aria-label="Batonbox 文件管理"><svg class="brand-mark" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/><path d="M12 13v5m-2.5-2.5L12 13l2.5 2.5"/></svg><span>Batonbox</span></a><span class="agent-account" title="${escape(email)}">${escape(email)}</span></div></header>
<main class="agent-shell">${workspaceNav("grants")}<div class="agent-heading"><h1>${escape(title)}</h1></div>${body}</main>${script ? `<script type="module" src="${escape(script)}"></script>` : ''}</body></html>`,
    { headers },
  );
}
async function agentPage(request, env) {
  const url = new URL(request.url);
  const grants = url.pathname === '/agent/grants';
  if (!grants && url.pathname !== '/agent/authorize') return new Response(null, { status: 404 });
  const oauth = env.OAUTH_PROVIDER;
  if (!['GET', 'POST'].includes(request.method)) return new Response(null, { status: 405 });
  const user = await currentUser(request, env);
  if (!user) {
    if (request.method !== 'GET') return new Response('请重新登录', { status: 401 });
    if (url.search.length > 1800) return new Response('授权链接过长', { status: 414 });
    if (!googleEnabled(env) || linuxdoEnabled(env) || await passkeysExist(env)) {
      return new Response(null, { status: 302,
        headers: { location: '/?next=' + encodeURIComponent(url.pathname + url.search) } });
    }
    return googleLogin(request, env, url.pathname + url.search);
  }
  if (request.method === 'GET' && grants) {
    const list = await oauth.listUserGrants(oauthUserId(user.sub), {
      limit: 30,
      cursor: url.searchParams.get('cursor') || undefined,
    });
    const entries = list.items.map(
      (g) => `<li><strong>${escape(g.metadata?.name || g.clientId)}</strong>
      <div class="grant-folder"><span>分组</span><code>${escape(g.metadata?.folder || '未分组')}</code></div>
      <div class="grant-scopes">${g.scope.map((s) => '<span>' + escape(scopeNames[s] || s) + '</span>').join('')}</div>
      <form method="post"><input type="hidden" name="id" value="${escape(g.id)}"><button class="btn btn-danger-ghost">撤销授权</button></form></li>`,
    );
    return page(
      'Agent 授权',
      `<section class="connection-card" aria-label="MCP 地址"><div><h2>MCP 地址</h2></div><code id="mcp-address">${escape(url.origin)}/mcp</code><button type="button" class="btn btn-secondary" id="mcp-copy" data-address="${escape(url.origin)}/mcp">复制</button></section>
      <div class="grants-heading"><h2>已授权</h2><span>${entries.length}</span></div>
      ${entries.length ? '<ul class="grant-list">' + entries.join('') + '</ul>' : '<section class="agent-empty"><div class="empty-symbol" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4"><path d="m12 3 8 4v5c0 5-8 9-8 9s-8-4-8-9V7Z"/><path d="m9 12 2 2 4-4"/></svg></div><h2>暂无已授权应用</h2></section>'}
      ${list.cursor ? '<nav class="agent-pagination" aria-label="授权列表分页"><a class="btn btn-secondary" href="?cursor=' + encodeURIComponent(list.cursor) + '">下一页 →</a></nav>' : ''}`,
      new Headers(),
      user.email || user.name,
      { script: '/agent-grants.js' },
    );
  }
  if (request.method === 'GET') {
    const parsed = await oauth.parseAuthRequest(request);
    const details = await oauth.describeConsent(parsed);
    const consent = await oauth.beginConsent(parsed);
    const checks = Object.entries(scopeNames).map(([scope, label]) => {
      const checked = parsed.scope.includes(scope) || (scope === 'files:read' && !parsed.scope.length);
      return `<label class="scope-option"><input type="checkbox" name="scope" value="${scope}" ${checked ? 'checked' : ''}><span>${label}</span></label>`;
    });
    // Server-rendered so the page keeps default-src 'none' — no client fetch needed.
    const folders = await listFolders(env, user).catch(() => []);
    const candidates = ['<option value="">未分组</option>',
      ...folders.map(f => `<option value="${escape(f)}">${escape(f)}</option>`)].join('');
    return page(
      '授权访问',
      `<section class="consent-client"><h2>${escape(details.clientName)}</h2><p>回调至 <strong>${escape(details.redirectHost)}</strong></p></section>
      ${details.redirectIsLoopback ? '<p class="agent-notice">此地址指向本机，请确认由本地客户端发起。</p>' : ''}
      <form class="consent-form" method="post" action="/agent/authorize"><input type="hidden" name="handle" value="${escape(consent.handle)}">
      <label class="folder-label">共享分组<input class="input-field" name="folder" placeholder="留空为未分组" list="folder-candidates"></label>
      <datalist id="folder-candidates">${candidates}</datalist>
      <fieldset><legend>权限</legend>${checks.join('')}</fieldset><div class="consent-actions"><button class="btn btn-secondary" name="decision" value="deny">拒绝</button><button class="btn btn-primary" name="decision" value="approve">允许访问</button></div></form>`,
      consent.headers,
      user.email || user.name,
    );
  }
  sameOrigin(request);
  if (request.headers.get('origin') !== url.origin) return new Response('来源无效', { status: 403 });
  const form = await request.formData();
  if (grants) {
    await oauth.revokeGrant(String(form.get('id')), oauthUserId(user.sub));
    return new Response(null, { status: 303, headers: { location: '/agent/grants' } });
  }
  const handle = String(form.get('handle'));
  if (form.get('decision') !== 'approve') {
    const denied = await oauth.denyConsent(request, handle);
    return new Response(null, { status: 303, headers: denied.headers });
  }
  const scope = [...new Set(form.getAll('scope').map(String))];
  if (!scope.some((s) => Object.hasOwn(scopeNames, s) && s !== 'offline_access'))
    return new Response('至少选择一项文件或协作权限，请返回重选', { status: 400 });
  const folder = validFolder(form.get('folder') || '');
  const approved = await oauth.approveConsent(request, handle, { scope });
  const client = await oauth.lookupClient(approved.request.clientId);
  const { redirectTo } = await oauth.completeAuthorization({
    request: approved.request,
    userId: oauthUserId(user.sub),
    metadata: { name: client?.clientName || approved.request.clientId, folder },
    scope: approved.request.scope,
    props: { sub: user.sub, email: user.email, folder, agent: crypto.randomUUID(), agentName: client?.clientName || 'Agent' },
    revokeExistingGrants: false,
  });
  approved.headers.set('location', redirectTo);
  return new Response(null, { status: 303, headers: approved.headers });
}
function providerOptions(origin) {
  return {
    apiRoute: '/mcp',
    apiHandler: { fetch: mcp },
    defaultHandler: { fetch: agentPage },
    authorizeEndpoint: '/agent/authorize',
    tokenEndpoint: '/agent/token',
    clientRegistrationEndpoint: '/agent/register',
    clientIdMetadataDocumentEnabled: true,
    tokenExchangeCallback({ scope, grantType }) {
      if (scope.includes('offline_access')) return;
      if (grantType === 'refresh_token') {
        throw new OAuthError('invalid_grant', { description: 'Offline access was not approved' });
      }
      return { refreshTokenTTL: 0 };
    },
    scopesSupported: Object.keys(scopeNames),
    resourceMetadata: { resource: origin + '/mcp', authorization_servers: [origin] },
  };
}
export default {
  scheduled: worker.scheduled,
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Folder candidates may include the caller's own OAuth grants: when OAUTH_KV is
    // bound, hand the worker request a provider helpers object over the same options.
    if (url.pathname === '/api/folders') {
      const origin = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).origin : url.origin;
      return worker.fetch(request,
        env.OAUTH_KV ? { ...env, OAUTH_PROVIDER: getOAuthApi(providerOptions(origin), env) } : env, ctx);
    }
    if (
      url.pathname !== '/mcp' &&
      !url.pathname.startsWith('/agent/') &&
      !url.pathname.startsWith('/.well-known/oauth-')
    ) {
      return worker.fetch(request, env, ctx);
    }
    try {
      config(env);
      if (!env.OAUTH_KV) return new Response('请先绑定 OAUTH_KV', { status: 503 });
      const origin = env.PUBLIC_BASE_URL ? new URL(env.PUBLIC_BASE_URL).origin : url.origin;
      if (url.origin !== origin) return new Response('请使用站点的规范地址', { status: 400 });
      const part = /^\/agent\/part\/([\w.-]+)\/(\d+)$/.exec(url.pathname);
      if (part && request.method === 'PUT') return await transfer(request, env, part[1], part[2]);
      const provider = new OAuthProvider(providerOptions(origin));
      return await provider.fetch(request, { ...env }, ctx);
    } catch (error) {
      if (error instanceof AuthorizationError && error.redirectTo)
        return Response.redirect(error.redirectTo, 302);
      if (error instanceof AuthorizationError || error instanceof ApiError) {
        return new Response(error.description || error.message, {
          status: error.status || 400,
          headers: { 'cache-control': 'no-store' },
        });
      }
      logFailure('agent request failed', request, error);
      return new Response('授权服务暂时不可用', { status: 500 });
    }
  },
};
