import test from 'node:test';
import assert from 'node:assert/strict';
import { mcp } from '../src/mcp.js';
import { MemoryR2 } from './memory-r2.js';
import { SqliteD1 } from './sqlite-d1.js';

function createFixture() {
  const env = {
    FILES: new MemoryR2(),
    DB: new SqliteD1(),
    SESSION_SECRET: 'mcp-agent-guidance-test-session-secret-0123456',
    ALLOWED_EMAILS: 'owner@example.test',
  };
  async function rpc(method, params, {
    scope = ['files:read', 'files:write', 'collab:read', 'collab:write'],
    folder = '',
    agent = 'agent-1',
    agentName = 'ChatGPT',
    id = 1,
    omitId = false,
  } = {}) {
    const payload = { jsonrpc: '2.0', method };
    if (!omitId) payload.id = id;
    if (params !== undefined) payload.params = params;
    const res = await mcp(
      new Request('https://files.example.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env,
      {
        auth: { scope },
        props: { email: 'owner@example.test', folder, agent, agentName },
      },
    );
    return { status: res.status, body: res.status === 202 ? null : await res.json() };
  }
  async function call(name, args, grant) {
    return (await rpc('tools/call', { name, arguments: args }, grant)).body;
  }
  async function tool(name, args, grant) {
    const { result, error } = await call(name, args, grant);
    assert.ok(result && !result.isError, error?.message ?? result?.content[0].text);
    return result.structuredContent;
  }
  return { rpc, call, tool };
}

test('initialize returns scoped instructions and prompts capability across MCP versions', async () => {
  const { rpc } = createFixture();
  const full = await rpc('initialize', { protocolVersion: '2025-11-25' }, {
    folder: ' /研发 / 一组/ ',
    agentName: 'Codex Reviewer',
  });
  assert.equal(full.status, 200);
  const init = full.body.result;
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.deepEqual(init.capabilities, { tools: {}, prompts: {} });
  assert.equal(init.serverInfo.name, 'batonbox');
  assert.ok(init.instructions.includes('" /研发 / 一组/ "'));
  assert.ok(init.instructions.includes('"Codex Reviewer"'));
  assert.match(init.instructions, /读写交接单和剪贴板/);
  assert.match(init.instructions, /对话反馈.*约定写回.*接手执行/);

  // File-only grants receive file guidance without collaboration rules.
  const fileOnly = (await rpc('initialize', {}, { scope: ['files:read'], folder: '' })).body.result;
  assert.match(fileOnly.instructions, /未分组.*查看和下载文件/);
  assert.doesNotMatch(fileOnly.instructions, /上传|评审|领取/);
  const collabReader = (await rpc('initialize', {}, { scope: ['collab:read'] })).body.result;
  assert.match(collabReader.instructions, /对话反馈/);
  assert.doesNotMatch(collabReader.instructions, /写回|领取/);

  // Notifications without an id still return 202 Accepted.
  const notified = await rpc('notifications/initialized', undefined, { omitId: true });
  assert.equal(notified.status, 202);
});

test('MCP tool discovery describes the effects of reading, claiming and completing', async () => {
  const { rpc } = createFixture();
  const { tools } = (await rpc('tools/list', {})).body.result;
  assert.equal(tools.length, 18);

  const byName = new Map(tools.map((t) => [t.name, t]));
  for (const tool of tools) {
    assert.ok(tool.annotations, `${tool.name} has annotations`);
    assert.equal(tool.annotations.openWorldHint, false, `${tool.name} stays closed-world`);
    assert.equal(typeof tool.annotations.title, 'string');
    assert.ok(tool.annotations.title.length > 0);
  }

  const readOnlyNames = [
    'list_files',
    'get_file',
    'download_file',
    'list_handoffs',
    'get_handoff',
    'list_handoff_revisions',
    'get_clipboard',
    'get_workspace_context',
  ];
  for (const name of readOnlyNames) {
    assert.equal(byName.get(name).annotations.readOnlyHint, true, `${name} is readOnly`);
    assert.equal(byName.get(name).annotations.destructiveHint, false, `${name} is non-destructive`);
  }

  const nonDestructiveWrites = [
    'upload_text',
    'begin_upload',
    'finish_upload',
    'create_handoff',
    'update_handoff',
    'finalize_handoff',
    'claim_handoff',
    'return_handoff',
  ];
  for (const name of nonDestructiveWrites) {
    assert.equal(byName.get(name).annotations.readOnlyHint, false, `${name} is a write`);
    assert.equal(byName.get(name).annotations.destructiveHint, false, `${name} is additive/reversible`);
  }

  // Only permanent handoff archival and clipboard overwrite/clear are marked destructive.
  assert.equal(byName.get('complete_handoff').annotations.destructiveHint, true);
  assert.equal(byName.get('set_clipboard').annotations.destructiveHint, true);

  assert.match(byName.get('claim_handoff').description, /批注标记.*清除.*历史/);
  assert.match(byName.get('complete_handoff').description, /归档后正文冻结/);
  assert.match(byName.get('download_file').description, /取链接不计次.*GET.*按文件策略计数/);
});

test('get_workspace_context exposes live folder, agent label, scopes, and current tool inventory', async () => {
  const { rpc } = createFixture();
  const res = await rpc('tools/call', { name: 'get_workspace_context', arguments: {} }, {
    scope: ['collab:write'],
    folder: '设计组',
    agentName: 'Antigravity',
  });
  const ctx = res.body.result.structuredContent;
  assert.equal(ctx.folder, '设计组');
  assert.equal(ctx.folderLabel, '设计组');
  assert.equal(ctx.agentName, 'Antigravity');
  assert.deepEqual(ctx.scopes, ['collab:write']);
  assert.ok(ctx.availableTools.includes('update_handoff'));
  assert.ok(ctx.availableTools.includes('get_workspace_context'));
  assert.ok(!ctx.availableTools.includes('get_handoff'));
  assert.deepEqual(ctx.availablePrompts, ['align']);
  assert.ok(ctx.instructions.includes('"设计组"'));
});

test('prompts/list and prompts/get filter by scope and render collaboration workflow templates', async () => {
  const { rpc } = createFixture();
  const fileOnly = (await rpc('prompts/list', {}, { scope: ['files:read'] })).body.result;
  assert.deepEqual(fileOnly.prompts, []);

  const writeOnly = (await rpc('prompts/list', {}, { scope: ['collab:write'] })).body.result;
  assert.deepEqual(writeOnly.prompts.map((p) => p.name), ['align']);
  const deniedReview = await rpc('prompts/get', { name: 'review', arguments: { id: '123' } }, { scope: ['collab:write'] });
  assert.equal(deniedReview.body.error.code, -32602);

  const readGrant = { scope: ['collab:read'] };
  const readList = (await rpc('prompts/list', {}, readGrant)).body.result.prompts;
  assert.deepEqual(readList.map((p) => p.name), ['review']);
  assert.match(readList[0].description, /在对话反馈/);
  const readReview = (await rpc('prompts/get', { name: 'review', arguments: { id: '123' } }, readGrant)).body.result;
  assert.equal(readReview.description, readList[0].description);
  assert.match(readReview.messages[0].content.text, /get_handoff.*在当前对话反馈/);
  assert.doesNotMatch(readReview.messages[0].content.text, /update_handoff/);

  const fullList = (await rpc('prompts/list', {})).body.result;
  assert.deepEqual(fullList.prompts.map((p) => p.name), ['align', 'review', 'deliver']);
  assert.match(fullList.prompts.find((p) => p.name === 'review').description, /写回交接单/);

  const missingId = await rpc('prompts/get', { name: 'review', arguments: {} });
  assert.equal(missingId.body.error.code, -32602);
  assert.ok(missingId.body.error.message.includes('id'));

  const reviewPrompt = (await rpc('prompts/get', { name: 'review', arguments: { id: 'handoff-42' } })).body.result;
  assert.equal(reviewPrompt.messages.length, 1);
  assert.equal(reviewPrompt.messages[0].role, 'user');
  assert.ok(reviewPrompt.messages[0].content.text.includes('handoff-42'));
  assert.match(reviewPrompt.messages[0].content.text, /availableActions.*update_handoff.*edits.*在当前对话反馈/);

  const alignPrompt = (await rpc('prompts/get', { name: 'align', arguments: { topic: 'MCP 规范化' } }, { folder: '架构' })).body.result;
  assert.ok(alignPrompt.messages[0].content.text.includes('MCP 规范化'));
  assert.ok(alignPrompt.messages[0].content.text.includes('"架构"'));

  const deliver = { name: 'deliver', arguments: { id: '123' } };
  const collab = { scope: ['collab:read', 'collab:write'] };
  assert.ok((await rpc('prompts/list', {}, collab)).body.result.prompts.some(p => p.name === 'deliver'));
  const handoffOnly = (await rpc('prompts/get', deliver, collab)).body.result.messages[0].content.text;
  assert.match(handoffOnly, /领取前.*文件 ID.*先领后补/);
  assert.doesNotMatch(handoffOnly, /上传/);
  assert.match((await rpc('prompts/get', deliver)).body.result.messages[0].content.text, /自行上传/);
});

test('diagnostic validation and domain recovery hints guide agents to self-correct', async () => {
  const { rpc } = createFixture();

  // Missing expectedRevision points to get_handoff
  const missingRev = await rpc('tools/call', { name: 'update_handoff', arguments: { id: 'x' } });
  assert.equal(missingRev.body.error.code, -32602);
  assert.ok(missingRev.body.error.message.includes('expectedRevision'));
  assert.ok(missingRev.body.error.message.includes('get_handoff'));

  // Missing clipboard version points to get_clipboard
  const missingVer = await rpc('tools/call', { name: 'set_clipboard', arguments: { text: 'hi' } });
  assert.equal(missingVer.body.error.code, -32602);
  assert.ok(missingVer.body.error.message.includes('version'));
  assert.ok(missingVer.body.error.message.includes('get_clipboard'));

  // Unknown field names the exact offending parameter and supported list
  const unknownArg = await rpc('tools/call', { name: 'get_file', arguments: { id: 'x', extra: 1 } });
  assert.equal(unknownArg.body.error.code, -32602);
  assert.ok(unknownArg.body.error.message.includes('extra'));

  // Nested array item validation on edits and resultFileIds
  const badEditType = await rpc('tools/call', {
    name: 'update_handoff',
    arguments: { id: 'x', expectedRevision: 1, edits: [{ after: 42, insert: 'x' }] },
  });
  assert.equal(badEditType.body.error.code, -32602);
  assert.ok(badEditType.body.error.message.includes('edits[0]'));
  assert.ok(badEditType.body.error.message.includes('after'));

  // An edit item matching no branch is rejected at the schema layer with -32602
  const target = (await rpc('tools/call', { name: 'create_handoff', arguments: { instruction: '初稿内容' } })).body.result.structuredContent;
  const noAction = await rpc('tools/call', {
    name: 'update_handoff',
    arguments: { id: target.id, expectedRevision: 1, edits: [{ comment: 'no find' }] },
  });
  assert.equal(noAction.body.error.code, -32602);
  assert.ok(noAction.body.error.message.includes('find+replace'));

  const emptyResults = await rpc('tools/call', {
    name: 'complete_handoff',
    arguments: { id: 'x', resultFileIds: [] },
  });
  assert.equal(emptyResults.body.error.code, -32602);
  assert.ok(emptyResults.body.error.message.includes('resultFileIds'));

  // Out-of-scope vs unknown tool errors distinguish cause
  const outOfScope = await rpc('tools/call', { name: 'upload_text', arguments: { name: 'a.txt', text: 'a' } }, { scope: ['files:read'] });
  assert.ok(outOfScope.body.error.message.includes('超出当前授权范围'));
  const unknownTool = await rpc('tools/call', { name: 'nonexistent_tool', arguments: {} });
  assert.ok(unknownTool.body.error.message.includes('get_workspace_context'));

  // Recovery hints on workflow mistakes (e.g., calling complete_handoff on a pending review handoff)
  const file = (await rpc('tools/call', { name: 'upload_text', arguments: { name: 'r.md', text: 'ok' } })).body.result.structuredContent;
  const handoff = (await rpc('tools/call', { name: 'create_handoff', arguments: { instruction: '初稿内容' } })).body.result.structuredContent;

  const prematureComplete = (await rpc('tools/call', {
    name: 'complete_handoff',
    arguments: { id: handoff.id, resultFileIds: [file.id] },
  })).body.result;
  assert.equal(prematureComplete.isError, true);
  assert.match(prematureComplete.content[0].text, /HANDOFF_NOT_CLAIMED.*get_handoff.*availableActions/);

  // Stale revision conflict points to get_handoff
  await rpc('tools/call', {
    name: 'update_handoff',
    arguments: { id: handoff.id, expectedRevision: 1, edits: [{ find: '初稿', replace: '二稿' }] },
  });
  const staleRev = (await rpc('tools/call', {
    name: 'update_handoff',
    arguments: { id: handoff.id, expectedRevision: 1, summary: '迟到的批注' },
  })).body.result;
  assert.equal(staleRev.isError, true);
  assert.ok(staleRev.content[0].text.includes('REVISION_CONFLICT'));
  assert.ok(staleRev.content[0].text.includes('get_handoff'));
});

test('handoff details show actions for this grant, and a collaborator can supply the result file', async () => {
  const { tool, call } = createFixture();
  const assignee = { agent: 'first', agentName: '周报助手', folder: '周报', scope: ['collab:read', 'collab:write'] };
  const peer = { ...assignee, agent: 'second' };
  const reader = { ...assignee, scope: ['collab:read'] };
  const { id } = await tool('create_handoff', { instruction: '交付周报' }, peer);
  const actions = async (grant) => (await tool('get_handoff', { id }, grant)).availableActions;
  assert.deepEqual(await actions(reader), []);
  assert.deepEqual(await actions(assignee), ['update_handoff', 'claim_handoff']);

  await tool('update_handoff', { id, expectedRevision: 1, summary: '附上最终版' }, peer);
  assert.deepEqual(await actions(peer), ['update_handoff', 'claim_handoff', 'finalize_handoff']);
  const listing = await tool('list_handoffs', {}, peer);
  assert.ok(!Object.hasOwn(listing.items[0], 'availableActions'));
  const claimed = await tool('claim_handoff', { id }, assignee);
  assert.equal(claimed.hasAnnotations, false);
  assert.ok(!Object.hasOwn(claimed, 'availableActions'));
  assert.deepEqual(await actions(assignee), ['return_handoff', 'complete_handoff']);
  assert.deepEqual(await actions(reader), []);
  assert.deepEqual(await actions(peer), []);
  const lateClaim = (await call('claim_handoff', { id }, peer)).result;
  assert.equal(lateClaim.isError, true);
  assert.match(lateClaim.content[0].text, /HANDOFF_NOT_PENDING/);

  const file = await tool('upload_text', { name: 'report.md', text: '最终版' }, { ...peer, scope: ['files:write'] });
  const completed = await tool('complete_handoff', { id, resultFileIds: [file.id] }, assignee);
  assert.equal(completed.status, 'completed');
  assert.deepEqual(completed.resultFileIds, [file.id]);
  assert.deepEqual(await actions(assignee), []);
});

test('write-only agents recover clipboard and handoff writes using versions passed on by a reader', async () => {
  const { call, tool } = createFixture();
  const writer = { agent: 'writer', scope: ['collab:write'] };
  const reader = { agent: 'reader', scope: ['collab:read'] };
  const missing = await call('set_clipboard', { text: '第二版' }, writer);
  assert.match(missing.error.message, /缺少必填参数 "version".*交接/);
  assert.doesNotMatch(missing.error.message, /get_clipboard/);

  await tool('set_clipboard', { version: 0, text: '初稿' });
  const stale = (await call('set_clipboard', { version: 0, text: '第二版' }, writer)).result;
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /CONFLICT.*交接.*version/);
  assert.doesNotMatch(stale.content[0].text, /get_clipboard|刷新|初稿/);
  const { version } = await tool('get_clipboard', {}, reader);
  assert.deepEqual(await tool('set_clipboard', { version, text: '第二版' }, writer), { version: version + 1 });
  assert.equal((await tool('get_clipboard', {}, reader)).text, '第二版');

  const { id } = await tool('create_handoff', { instruction: '核对周报' });
  const feedback = { id, summary: '核对完毕' };
  const missingRev = await call('update_handoff', feedback, writer);
  assert.match(missingRev.error.message, /expectedRevision.*交接.*revision/);
  assert.doesNotMatch(missingRev.error.message, /get_handoff/);
  await tool('update_handoff', { id, expectedRevision: 1, summary: '补充上周数据' });
  const conflict = (await call('update_handoff', { ...feedback, expectedRevision: 1 }, writer)).result;
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /REVISION_CONFLICT.*v2.*交接.*revision/);
  assert.doesNotMatch(conflict.content[0].text, /get_handoff|重新读取|补充上周数据/);
  const { revision } = await tool('get_handoff', { id }, reader);
  const updated = await tool('update_handoff', { ...feedback, expectedRevision: revision }, writer);
  assert.equal(updated.revision, revision + 1);
  assert.equal((await tool('get_handoff', { id }, reader)).annotation.summary, feedback.summary);
});

test('update_handoff drops instruction, exposes the five edit actions, and composes anchored inserts', async () => {
  const { rpc, call, tool } = createFixture();
  const { tools } = (await rpc('tools/list', {})).body.result;
  const update = tools.find((t) => t.name === 'update_handoff');
  assert.equal(update.annotations.title, '修订交接单');
  assert.ok(!Object.hasOwn(update.inputSchema.properties, 'instruction'));
  const item = update.inputSchema.properties.edits.items;
  assert.equal(item.type, 'object');
  assert.equal(item.oneOf.length, 6);
  const byTitle = Object.fromEntries(item.oneOf.map((b) => [b.title, b]));
  assert.deepEqual(Object.keys(byTitle).sort(), ['after+insert', 'append', 'before+insert', 'find+comment', 'find+replace', 'replaceAll']);
  const expectedRequired = {
    'find+replace': ['find', 'replace'],
    'find+comment': ['find', 'comment'],
    'before+insert': ['before', 'insert'],
    'after+insert': ['after', 'insert'],
    'append': ['append'],
    'replaceAll': ['replaceAll'],
  };
  for (const [title, branch] of Object.entries(byTitle)) {
    assert.equal(branch.type, 'object', title);
    assert.equal(branch.additionalProperties, false, title);
    assert.deepEqual(branch.required, expectedRequired[title], title);
    assert.equal(branch.required[0], Object.keys(branch.properties)[0], title);
    assert.match(branch.properties.comment.description, /旁注.*不进入最终正文/, title);
    for (const [key, prop] of Object.entries(branch.properties)) {
      const needsMin = ['find', 'before', 'after', 'insert', 'append'].includes(key) ||
        (title === 'find+comment' && key === 'comment');
      assert.equal(prop.minLength, needsMin ? 1 : undefined, `${title}.${key}`);
    }
  }
  assert.match(tools.find((t) => t.name === 'create_handoff').description, /交接单正文最多 64 KiB/);

  // Legacy callers passing instruction get an explicit migration message
  const legacy = await rpc('tools/call', {
    name: 'update_handoff',
    arguments: { id: 'x', expectedRevision: 1, instruction: '整篇重写' },
  });
  assert.equal(legacy.body.error.code, -32602);
  assert.match(legacy.body.error.message, /不再接受 instruction.*edits.*replaceAll/s);

  const { id } = await tool('create_handoff', { instruction: '开头 中段 结尾' });
  const revised = await tool('update_handoff', {
    id,
    expectedRevision: 1,
    edits: [
      { after: '中段', insert: '（新增）' },
      { append: '\n文末新增' },
      { before: '开头', insert: '【前】' },
    ],
  });
  assert.equal(revised.revision, 2);
  assert.equal(revised.instruction, '【前】开头 中段（新增） 结尾\n文末新增');

  const missing = (await call('update_handoff', {
    id,
    expectedRevision: 2,
    edits: [{ after: '不在', insert: 'x' }],
  })).result;
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /EDIT_TARGET_NOT_FOUND.*find \/ before \/ after/);
});

test('update_handoff edits oneOf schema accepts exactly one action shape per item', async () => {
  const { rpc, call, tool } = createFixture();
  const { id } = await tool('create_handoff', { instruction: '开头 中段 结尾' });
  let revision = 1;
  const update = (edits) =>
    rpc('tools/call', { name: 'update_handoff', arguments: { id, expectedRevision: revision, edits } });

  const legal = [
    [{ find: '开头', replace: '起' }],
    [{ find: '起', replace: '始', comment: '改名' }],
    [{ find: '中段', comment: '保留这段' }],
    [{ before: '结尾', insert: '尾声' }],
    [{ after: '尾声', insert: '！', comment: '补标点' }],
    [{ append: '\n附录' }],
    [{ replaceAll: '整篇重写' }],
  ];
  for (const edits of legal) {
    const res = await update(edits);
    assert.equal(res.body.error, undefined, JSON.stringify(edits) + ' -> ' + JSON.stringify(res.body.error ?? ''));
    assert.equal(res.body.result.structuredContent.revision, ++revision, JSON.stringify(edits));
  }

  const illegal = [
    {},
    { before: 'x' },
    { find: 'x' },
    { find: '', replace: 'y' },
    { append: '' },
    { before: 'a', insert: '' },
    { find: 'a', before: 'b', insert: 'c' },
    { append: 'x', replace: 'y' },
    { find: 'a', comment: '' },
  ];
  for (const edit of illegal) {
    const res = await update([edit]);
    assert.equal(res.body.error?.code, -32602, JSON.stringify(edit) + ' -> ' + JSON.stringify(res.body));
  }
  assert.ok((await update([{ before: 'x' }])).body.error.message.includes('insert'));

  // Whitespace-only comment is a content error: tool result, not -32602
  const business = (await call('update_handoff', {
    id,
    expectedRevision: revision,
    edits: [{ find: 'a', comment: '   ' }],
  })).result;
  assert.equal(business.isError, true);
  assert.match(business.content[0].text, /INVALID_EDITS/);
});
