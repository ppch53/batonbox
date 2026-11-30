// Run against an isolated local Wrangler instance with the QA settings documented in README.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { signValue } from '../src/worker.js';
const origin = 'http://127.0.0.1:' + Number(process.env.QA_PORT || 8791);
const email = 'agent@example.test';
const userId = 'qa-' + crypto.randomUUID();
const session = await signValue(
  { purpose: 'session', exp: Date.now() + 600000, user: { sub: userId, email } },
  { SESSION_SECRET: 'r2-test-session-secret-for-local-qa-only-0123456' },
);
const cookie = '__Host-r2links_session=' + session;
const request = (path, init = {}) => fetch(origin + path, { redirect: 'manual', ...init });
async function json(res) {
  const body = await res.text();
  assert.ok(res.ok, res.status + ' ' + body.slice(0, 320));
  return JSON.parse(body);
}
async function authorize(scope, folder, keepLogin = false) {
  const callback = 'http://127.0.0.1:8910/callback';
  const client = await json(
    await request('/agent/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'QA ' + scope + ' ' + folder,
        redirect_uris: [callback],
        token_endpoint_auth_method: 'none',
      }),
    }),
  );
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const params = new URLSearchParams({
    client_id: client.client_id,
    response_type: 'code',
    scope: scope + ' offline_access',
    redirect_uri: callback,
    resource: origin + '/mcp',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'test-state',
  });
  const path = '/agent/authorize?' + params;
  const login = await request(path);
  assert.equal(new URL(login.headers.get('location')).hostname, 'accounts.google.com');
  const consent = await request(path, { headers: { cookie } });
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
  assert.ok(handle, consent.status + ' ' + html.slice(0, 160));
  const binding = consent.headers
    .getSetCookie()
    .map((v) => v.split(';')[0])
    .join('; ');
  const form = new URLSearchParams({ handle, decision: 'approve', folder });
  for (const permission of scope.split(' ')) form.append('scope', permission);
  if (keepLogin) form.append('scope', 'offline_access');
  const approved = await request('/agent/authorize', {
    method: 'POST',
    headers: { cookie: cookie + '; ' + binding, origin },
    body: form,
  });
  assert.equal(approved.status, 303, await approved.text());
  const location = new URL(approved.headers.get('location'));
  assert.equal(location.searchParams.get('state'), 'test-state');
  const tokens = await json(
    await request('/agent/token', {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: client.client_id,
        redirect_uri: callback,
        code_verifier: verifier,
        resource: origin + '/mcp',
        code: location.searchParams.get('code'),
      }),
    }),
  );
  if (keepLogin) {
    assert.ok(tokens.refresh_token);
    const renewed = await json(await request('/agent/token', { method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id,
        refresh_token: tokens.refresh_token, resource: origin + '/mcp' }) }));
    return renewed.access_token;
  }
  assert.equal(tokens.refresh_token, undefined);
  return tokens.access_token;
}
function rpc(token, method, params) {
  return request('/mcp', {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + token,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}
async function call(token, name, args) {
  return json(await rpc(token, 'tools/call', { name, arguments: args }));
}
const challenge = await request('/mcp', { method: 'POST' });
assert.equal(challenge.status, 401);
assert.ok(challenge.headers.get('www-authenticate').includes('resource_metadata'));
const metadata = await json(await request('/.well-known/oauth-protected-resource/mcp'));
assert.equal(metadata.resource, origin + '/mcp');
assert.equal(
  (await json(await request('/.well-known/oauth-authorization-server'))).registration_endpoint,
  origin + '/agent/register',
);
const folder = crypto.randomUUID();
const writer = await authorize('files:write', folder, true);
const reader = await authorize('files:read', folder);
const outsider = await authorize('files:read', 'another-' + folder);
const initialized = (await json(await rpc(reader, 'initialize', { protocolVersion: '2025-06-18' }))).result;
assert.equal(initialized.protocolVersion, '2025-06-18');
assert.ok(initialized.instructions.includes(folder));
assert.deepEqual(
  (await json(await rpc(reader, 'tools/list', {}))).result.tools.map((t) => t.name),
  ['list_files', 'get_file', 'download_file', 'get_workspace_context'],
);
assert.ok((await call(reader, 'upload_text', { name: 'x', text: 'x' })).error);
assert.ok((await call(writer, 'list_files', {})).error);
const text = (await call(writer, 'upload_text', { name: '交接.txt', text: '交接成功' })).result
  .structuredContent;
assert.equal((await call(reader, 'list_files', {})).result.structuredContent.items[0].id, text.id);
assert.equal((await call(outsider, 'list_files', {})).result.structuredContent.items.length, 0);
assert.equal((await call(outsider, 'get_file', { id: text.id })).result.isError, true);
const file = (await call(reader, 'download_file', { id: text.id })).result.structuredContent;
assert.equal(await (await fetch(file.url)).text(), '交接成功');
const details = (await call(reader, 'get_file', { id: text.id })).result.structuredContent;
assert.equal(details.downloads, 1);
const job = (await call(writer, 'begin_upload', { name: 'bytes.bin', size: 3 })).result.structuredContent;
const bytes = new Uint8Array([0, 127, 255]);
const part = (await json(await fetch(job.partUrl.replace('{part}', '1'), { method: 'PUT', body: bytes })))
  .data;
const complete = async () =>
  (await call(writer, 'finish_upload', { receipt: job.receipt, parts: [part] })).result.structuredContent;
const binary = await complete();
assert.equal((await complete()).id, binary.id);
assert.deepEqual(new Uint8Array(await (await fetch(binary.url)).arrayBuffer()), bytes);
assert.equal((await request('/api/files', { headers: { authorization: 'Bearer ' + reader } })).status, 401);
// Each grant belongs to a separate MCP client, even when the approving Google account is the same.
const author = await authorize('collab:write', folder);
const reviewer = await authorize('collab:read', folder);
const assignee = await authorize('collab:read collab:write', folder);
const otherFolder = await authorize('collab:read collab:write', 'another-' + folder);

async function tool(token, name, args = {}) {
  const reply = await call(token, name, args);
  assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply.error || reply.result?.content));
  return reply.result.structuredContent;
}
function web(path, method = 'GET', body) {
  const init = { method, headers: { cookie, origin } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return request(path + '?' + new URLSearchParams({ folder }), init);
}
async function webData(path, method, body) {
  return (await json(await web(path, method, body))).data;
}

assert.ok((await call(reader, 'get_clipboard', {})).error);
assert.ok((await call(writer, 'create_handoff', { instruction: '未授权' })).error);
assert.ok((await call(reviewer, 'claim_handoff', { id: 'test' })).error);
assert.ok((await call(author, 'list_handoffs', {})).error);
assert.ok((await call(reviewer, 'list_files', {})).error);
assert.equal((await request('/api/clipboard?' + new URLSearchParams({ folder }))).status, 401);

const created = await tool(author, 'create_handoff', { instruction: '核对字节并提交回执', inputFileIds: [binary.id] });
assert.equal(created.status, 'pending');
assert.equal(created.instruction, undefined);
const { availableActions, ...record } = await tool(reviewer, 'get_handoff', { id: created.id });
assert.deepEqual(availableActions, []);
assert.deepEqual(record.inputFileIds, [binary.id]);
assert.equal(record.instruction, '核对字节并提交回执');
assert.ok((await tool(reviewer, 'list_handoffs', { status: 'pending' })).items.some(h => h.id === created.id));
assert.deepEqual(await webData('/api/handoffs/' + created.id), record);
assert.equal((await tool(otherFolder, 'list_handoffs')).items.length, 0);
assert.equal((await call(otherFolder, 'get_handoff', { id: created.id })).result.isError, true);
assert.equal((await call(otherFolder, 'create_handoff', { instruction: '其他分组', inputFileIds: [binary.id] })).result.isError, true);
const claimed = await tool(assignee, 'claim_handoff', { id: created.id });
assert.equal(claimed.status, 'claimed');
assert.notEqual(claimed.claimedBy.id, claimed.createdBy.id);
assert.equal((await call(author, 'return_handoff', { id: created.id })).result.isError, true);
assert.equal((await tool(assignee, 'return_handoff', { id: created.id })).status, 'pending');
await tool(assignee, 'claim_handoff', { id: created.id });
assert.deepEqual((await tool(assignee, 'get_handoff', { id: created.id })).availableActions, ['return_handoff', 'complete_handoff']);
const output = await tool(writer, 'upload_text', { name: '回执.txt', text: '已核对' });
const closed = await tool(assignee, 'complete_handoff', { id: created.id, resultFileIds: [output.id] });
assert.equal(closed.status, 'completed');
assert.deepEqual(closed.resultFileIds, [output.id]);
assert.ok((await webData('/api/handoffs')).items.some(h => h.id === created.id && h.status === 'completed'));

// The browser reads exactly what MCP wrote and uses the same optimistic-concurrency version.
const blank = await tool(reviewer, 'get_clipboard');
assert.equal(blank.version, 0);
assert.equal(blank.text, '');
const written = await tool(author, 'set_clipboard', { version: blank.version, text: '任务摘要\n第二行' });
assert.equal(written.text, undefined);
const fromWeb = await webData('/api/clipboard');
assert.equal(fromWeb.text, '任务摘要\n第二行');
assert.equal(fromWeb.version, written.version);
assert.equal((await web('/api/clipboard', 'PUT', { version: 0, text: '旧草稿' })).status, 409);
const changed = await webData('/api/clipboard', 'PUT', { version: fromWeb.version, text: '网页回执' });
assert.equal((await tool(reviewer, 'get_clipboard')).text, '网页回执');
assert.equal((await tool(otherFolder, 'get_clipboard')).text, '');
const cleared = await tool(assignee, 'set_clipboard', { version: changed.version, text: '' });
assert.ok(cleared.version > changed.version);
assert.equal((await call(author, 'set_clipboard', { version: 0, text: '已过期' })).result.isError, true);
assert.equal((await webData('/api/clipboard')).text, '');

// Agent uploads and web listings use the exact granted name, including slashes and spaces.
const paddedFolder = '/ ' + folder + ' /';
const paddedAgent = await authorize('files:read files:write collab:write', paddedFolder);
const paddedFile = await tool(paddedAgent, 'upload_text', { name: 'distinct.txt', text: '精确分组' });
assert.equal(paddedFile.folder, paddedFolder);
assert.equal((await tool(paddedAgent, 'list_files')).items[0].id, paddedFile.id);
const paddedPage = await json(await request('/api/files?' + new URLSearchParams({ folder: paddedFolder }), { headers: { cookie } }));
assert.deepEqual(paddedPage.data.items.map(f => f.id), [paddedFile.id]);
await tool(paddedAgent, 'create_handoff', { instruction: '处理本组文件', inputFileIds: [paddedFile.id] });
assert.equal((await call(reader, 'get_file', {id:paddedFile.id})).result.isError, true);

const grants = await (await request('/agent/grants', { headers: { cookie } })).text();
assert.ok(grants.includes(folder));
const grant = grants
  .split('<li>')
  .find((row) => row.startsWith('<strong>QA files:read ' + folder + '</strong>'));
const grantId = grant?.match(/name="id" value="([^"]+)"/)?.[1];
assert.ok(grantId);
const revoke = await request('/agent/grants', {
  method: 'POST',
  headers: { cookie, origin },
  body: new URLSearchParams({ id: grantId }),
});
assert.equal(revoke.status, 303);
assert.equal((await rpc(reader, 'tools/list', {})).status, 401);
console.log('MCP authorization, file transfer, handoff lifecycle, clipboard and revocation passed');
