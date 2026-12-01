import {
  ApiError,
  VERSION,
  abortUpload,
  allowedEmail,
  completeUpload,
  config,
  createUpload,
  getFile,
  listFiles,
  OWNERS,
  publicRecord,
  readJson,
  readRecord,
  ROOT,
  signValue,
  uploadPart,
  verifyValue,
} from './worker.js';
import { isLinuxdoSub, linuxdoAllowed } from './linuxdo.js';

import {
  claimHandoff, completeHandoff, createHandoff, finalizeHandoff, getHandoff,
  listHandoffRevisions, listHandoffs, returnHandoff, updateHandoff,
} from './handoffs.js';
import { getClipboard, setClipboard } from './clipboard.js';

const fileIds = { type: 'array', items: { type: 'string' }, maxItems: 20, uniqueItems: true };
const string = { type: 'string' };
const editProps = {
  find: { type: 'string', minLength: 1, description: '要匹配的唯一原文片段，搭配 replace 或 comment' },
  replace: { type: 'string', description: '替换 find 片段的新内容，空字符串表示划掉' },
  comment: { type: 'string', description: '可选旁注，定稿或领取后随修订标记收起，不进入最终正文；要写进交接单正文请用 replace / insert / append / replaceAll' },
  before: { type: 'string', minLength: 1, description: '在此唯一原文片段之前插入 insert' },
  after: { type: 'string', minLength: 1, description: '在此唯一原文片段之后插入 insert' },
  insert: { type: 'string', minLength: 1, description: 'before/after 动作要插入的内容' },
  append: { type: 'string', minLength: 1, description: '直接在全文末尾追加的内容' },
  replaceAll: { type: 'string', description: '整篇替换交接单正文，保留完整新旧对比' },
};
const editBranch = (title, keys, required) => ({
  title,
  type: 'object',
  properties: Object.fromEntries(keys.map((key) => [key, editProps[key]])),
  required,
  additionalProperties: false,
});
const editsSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 50,
  items: {
    type: 'object',
    description: '一条定点批改：find(+replace) 划掉/改写、before/after+insert 锚点新增、append 文末追加、replaceAll 整篇替换，每项只选一种动作',
    oneOf: [
      editBranch('find+replace', ['find', 'replace', 'comment'], ['find', 'replace']),
      {
        title: 'find+comment',
        type: 'object',
        properties: { find: editProps.find, comment: { ...editProps.comment, minLength: 1 } },
        required: ['find', 'comment'],
        additionalProperties: false,
      },
      editBranch('before+insert', ['before', 'insert', 'comment'], ['before', 'insert']),
      editBranch('after+insert', ['after', 'insert', 'comment'], ['after', 'insert']),
      editBranch('append', ['append', 'comment'], ['append']),
      editBranch('replaceAll', ['replaceAll', 'comment'], ['replaceAll']),
    ],
  },
};
const versions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const knownScopes = ['files:read', 'files:write', 'collab:read', 'collab:write'];

const readOnly = (title) => ({
  title,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
const additive = (title, idempotent = false) => ({
  title,
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: idempotent,
  openWorldHint: false,
});
const destructive = (title, idempotent = false) => ({
  title,
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: idempotent,
  openWorldHint: false,
});

function displayFolder(folder) {
  return folder ? JSON.stringify(folder) : '未分组';
}

function buildInstructions(props, scope) {
  const access = [];
  if (scope.includes('files:read')) access.push('查看和下载文件');
  if (scope.includes('files:write')) access.push('上传文件');
  const collab = (scope.includes('collab:read') ? '读' : '') + (scope.includes('collab:write') ? '写' : '');
  if (collab) access.push(`${collab}交接单和剪贴板`);
  const workspace = `当前分组 ${displayFolder(props.folder)}，署名 ${JSON.stringify(props.agentName || 'Agent')}，` +
    (access.length ? `可${access.join('、')}。` : '无文件或协作权限。');
  if (scope.includes('collab:write')) return workspace + '评审默认在对话反馈；约定写回时用 update_handoff 的 edits 直接在交接单正文上划掉、改写或新增，summary 一两句话说明本轮改动，无需改正文时可只传 summary 确认；接手执行时领取。';
  return collab ? workspace + '评审意见在当前对话反馈。' : workspace;
}

function promptsFor(scope) {
  const prompts = [];
  const canWrite = scope.includes('collab:write');
  if (canWrite) {
    prompts.push({
      definition: {
        name: 'align', description: '发起一张待讨论的交接单',
        arguments: [{ name: 'topic', description: '讨论主题', required: false }],
      },
      render: ({ topic }, props) => `请用 create_handoff 在分组 ${displayFolder(props.folder)} 发起一张待讨论的交接单。` +
        (topic?.trim() ? `议题是 ${JSON.stringify(topic.trim())}。` : ''),
    });
  }
  if (!scope.includes('collab:read')) return prompts;

  const handoffId = [{ name: 'id', description: '交接单 ID', required: true }];
  prompts.push({
    definition: {
      name: 'review',
      description: canWrite ? '评审并写回交接单' : '评审并在对话反馈',
      arguments: handoffId,
    },
    render: ({ id }) => `请用 get_handoff 评审交接单 ${JSON.stringify(id)}。` +
      (canWrite
        ? '若 availableActions 包含 update_handoff，用当前 revision 通过 edits 直接在正文上划掉、改写或新增，可附一两句 summary；无需修改正文时只传 summary 确认。仅讨论时在当前对话反馈。'
        : '在当前对话反馈评审意见。'),
  });
  if (canWrite) {
    const source = scope.includes('files:write')
      ? '可以自行上传结果，也可以使用协作者交接的本组文件 ID。'
      : '可以使用协作者交接的本组文件 ID。';
    prompts.push({
      definition: { name: 'deliver', description: '接手执行并提交结果文件', arguments: handoffId },
      render: ({ id }) => `用 get_handoff 查看交接单 ${JSON.stringify(id)}。领取前核对结果来源。` +
        source + '来源待定时先说明缺口，也可按用户安排先领后补。按 availableActions 接手执行，结果就绪后用 complete_handoff 交付。',
    });
  }
  return prompts;
}

function handoffActions(handoff, actorId, scope) {
  if (!scope.includes('collab:write')) return [];
  if (handoff.status === 'pending') {
    const actions = ['update_handoff', 'claim_handoff'];
    if (handoff.hasAnnotations) actions.push('finalize_handoff');
    return actions;
  }
  if (handoff.status === 'claimed' && handoff.claimedBy?.id === actorId) return ['return_handoff', 'complete_handoff'];
  return [];
}

const tools = [
  [
    'list_files',
    'files:read',
    readOnly('列出文件'),
    '列出授权分组的文件，可传下一页 cursor。',
    { cursor: string, limit: { type: 'integer', minimum: 1, maximum: 100 } },
    [],
  ],
  [
    'get_file',
    'files:read',
    readOnly('查看文件元数据'),
    '查看文件元数据、状态和剩余下载次数，不消耗下载额度。',
    { id: string },
    ['id'],
  ],
  [
    'download_file',
    'files:read',
    readOnly('获取文件下载直链'),
    '生成下载直链，取链接不计次，随后用 HTTP GET 读取内容时按文件策略计数。',
    { id: string },
    ['id'],
  ],
  [
    'upload_text',
    'files:write',
    additive('上传文本文件', false),
    '上传最多 64 KiB 的 UTF-8 文本，返回文件记录。',
    { name: string, text: string },
    ['name', 'text'],
  ],
  [
    'begin_upload',
    'files:write',
    additive('创建分块上传', false),
    '上传任意二进制文件。按 partSize 分块，从 1 开始，将原始字节 PUT 到 partUrl 中 {part} 的位置，保存每块返回的 data。最后调用 finish_upload。',
    { name: string, size: { type: 'integer', minimum: 0 }, contentType: string },
    ['name', 'size'],
  ],
  [
    'finish_upload',
    'files:write',
    additive('完成分块上传', true),
    '合并本次上传，parts 按编号排列；空文件传空数组。',
    {
      receipt: string,
      parts: {
        type: 'array',
        items: {
          type: 'object',
          properties: { partNumber: { type: 'integer' }, etag: string },
          required: ['partNumber', 'etag'],
          additionalProperties: false,
        },
      },
    },
    ['receipt', 'parts'],
  ],
  [
    'list_handoffs',
    'collab:read',
    readOnly('列出交接单'),
    '列出授权分组的交接单。可按状态筛选或用 nextCursor 继续翻页。',
    {
      status: { type: 'string', enum: ['pending', 'claimed', 'completed'] },
      cursor: string,
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    },
    [],
    ({ env, folder, args }) => listHandoffs(env, folder, args),
  ],
  [
    'get_handoff',
    'collab:read',
    readOnly('查看交接单详情'),
    '查看正文、revision、批注、领取者和附件，availableActions 列出此刻可对本单执行的写操作。',
    { id: string },
    ['id'],
    async ({ env, folder, args, actor, scope }) => {
      const handoff = await getHandoff(env, folder, args.id);
      return { ...handoff, availableActions: handoffActions(handoff, actor.id, scope) };
    },
  ],
  [
    'list_handoff_revisions',
    'collab:read',
    readOnly('查看交接单历史版本'),
    '按 ID 查看交接单保存的历史版本与各轮批改记录（按版本号倒序）。',
    { id: string },
    ['id'],
    ({ env, folder, args }) => listHandoffRevisions(env, folder, args.id),
  ],
  [
    'create_handoff',
    'collab:write',
    additive('创建交接单', false),
    '在授权分组创建待领取（pending）的交接单（v1 正式版）。交接单正文最多 64 KiB，可附本组文件 ID 与可选署名 authorLabel。',
    { instruction: string, inputFileIds: fileIds, authorLabel: string },
    ['instruction'],
    ({ env, folder, actor, args }) => createHandoff(env, folder, actor, args),
  ],
  [
    'update_handoff',
    'collab:write',
    additive('修订交接单', false),
    'pending 单上用 expectedRevision 修订并生成新版本；用 edits 在交接单正文上划掉 / 改写（find+replace）、新增（before/after+insert、append）或整篇替换（replaceAll）；summary 用一两句话说明本轮改动，审阅后无需改正文时可只传 summary 确认。',
    {
      id: string,
      expectedRevision: { type: 'integer', minimum: 1 },
      summary: string,
      edits: editsSchema,
      inputFileIds: fileIds,
      authorLabel: string,
    },
    ['id', 'expectedRevision'],
    ({ env, folder, actor, args }) => updateHandoff(env, folder, actor, args.id, args),
  ],
  [
    'finalize_handoff',
    'collab:write',
    additive('消除批注定稿', true),
    '清除待领取单的当前批注标记，保留版本号和历史批注。',
    { id: string, expectedRevision: { type: 'integer', minimum: 1 } },
    ['id'],
    ({ env, folder, actor, args }) => finalizeHandoff(env, folder, actor, args.id, args),
  ],
  [
    'claim_handoff',
    'collab:write',
    additive('领取交接单', true),
    '领取待处理的交接单并成为处理人，当前批注标记会清除，批注保留在历史版本中。',
    { id: string },
    ['id'],
    ({ env, folder, actor, args }) => claimHandoff(env, folder, actor, args.id),
  ],
  [
    'return_handoff',
    'collab:write',
    additive('退回交接单', true),
    '将自己已领取的交接单退回待领取（pending）状态，以便其他协作者继续批注或接手。',
    { id: string },
    ['id'],
    ({ env, folder, actor, args }) => returnHandoff(env, folder, actor, args.id),
  ],
  [
    'complete_handoff',
    'collab:write',
    destructive('提交结果并归档结单', true),
    '用 1 至 20 个本组结果文件 ID 完成自己领取的交接单，归档后正文冻结，历史版本默认保留 7 天。',
    { id: string, resultFileIds: { ...fileIds, minItems: 1 } },
    ['id', 'resultFileIds'],
    ({ env, folder, actor, args }) => completeHandoff(env, folder, actor, args.id, args),
  ],
  [
    'get_clipboard',
    'collab:read',
    readOnly('读取共享剪贴板'),
    '读取授权分组的共享剪贴板文本和版本号。',
    {},
    [],
    ({ env, folder }) => getClipboard(env, folder),
  ],
  [
    'set_clipboard',
    'collab:write',
    destructive('更新或清空共享剪贴板', false),
    '用读取或交接的当前 version 覆盖本组剪贴板（初始版本为 0，最多 64 KiB），空文本会清空内容。',
    { text: string, version: { type: 'integer', minimum: 0 } },
    ['text', 'version'],
    ({ env, folder, actor, args }) => setClipboard(env, folder, args, actor.label),
  ],
  [
    'get_workspace_context',
    null,
    readOnly('查看工作区'),
    '核对当前分组、Agent 署名、授权以及可用的工具和模板。',
    {},
    [],
    ({ props, scope, available }) => ({
      server: { name: 'batonbox', version: VERSION },
      folder: props.folder || '',
      folderLabel: props.folder || '未分组',
      agentName: props.agentName || 'Agent',
      scopes: knownScopes.filter((s) => scope.includes(s)),
      availableTools: available.map((t) => t.definition.name),
      availablePrompts: promptsFor(scope).map((p) => p.definition.name),
      instructions: buildInstructions(props, scope),
    }),
  ],
].map(([name, scope, annotations, description, properties, required, run]) => ({
  scope,
  run,
  definition: {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations,
  },
}));

function versionHint(field, scope) {
  if (!scope.includes('collab:read')) return `与协作者核对本次修改，使用交接的最新 ${field}`;
  return field === 'version' ? '用 get_clipboard 核对最新内容和 version' : '用 get_handoff 核对最新正文和 revision';
}

function validateValue(label, value, schema) {
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `参数 "${label}" 须为字符串`;
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      return schema.minLength === 1
        ? `参数 "${label}" 不能为空`
        : `参数 "${label}" 至少 ${schema.minLength} 个字符`;
    }
    if (schema.enum && !schema.enum.includes(value)) {
      return `参数 "${label}" 须为 ${schema.enum.join(' | ')} 之一`;
    }
    return null;
  }
  if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value)) return `参数 "${label}" 须为整数`;
    if (schema.minimum !== undefined && value < schema.minimum) {
      return `参数 "${label}" 不能小于 ${schema.minimum}`;
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return `参数 "${label}" 不能大于 ${schema.maximum}`;
    }
    return null;
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `参数 "${label}" 须为数组`;
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return `参数 "${label}" 至少需要 ${schema.minItems} 项`;
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return `参数 "${label}" 最多允许 ${schema.maxItems} 项`;
    }
    if (schema.uniqueItems && new Set(value).size !== value.length) {
      return `参数 "${label}" 不能包含重复项`;
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const itemErr = validateValue(`${label}[${i}]`, value[i], schema.items);
        if (itemErr) return itemErr;
      }
    }
    return null;
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return `参数 "${label}" 须为对象`;
    }
    if (schema.oneOf) {
      const errors = schema.oneOf.map((branch) => validateValue(label, value, branch));
      const passed = errors.filter((e) => e === null).length;
      if (passed === 1) return null;
      if (passed === 0) {
        const owners = schema.oneOf.filter((b) => Object.hasOwn(value, b.required[0]));
        if (owners.length === 1) return errors[schema.oneOf.indexOf(owners[0])];
      }
      return `参数 "${label}" 须且只能匹配一种写法：${schema.oneOf.map((b) => b.title).join('、')}（锚点、insert、append 不能为空）`;
    }
    if (schema.additionalProperties === false && schema.properties) {
      const allowed = Object.keys(schema.properties);
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) {
          return `未知字段 "${label}.${key}"（支持：${allowed.join(', ') || '无'}）`;
        }
      }
    }
    if (schema.required) {
      for (const req of schema.required) {
        if (!Object.hasOwn(value, req) || value[req] === undefined) {
          return `参数 "${label}" 缺少必填字段 "${req}"`;
        }
      }
    }
    if (schema.properties) {
      for (const [key, child] of Object.entries(value)) {
        if (child !== undefined && Object.hasOwn(schema.properties, key)) {
          const propErr = validateValue(`${label}.${key}`, child, schema.properties[key]);
          if (propErr) return propErr;
        }
      }
    }
  }
  return null;
}

function validateToolArgs(toolName, schema, rawArgs, scope) {
  if (rawArgs !== undefined && (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    return '工具参数 arguments 须为 JSON 对象';
  }
  const args = rawArgs ?? {};
  const allowed = Object.keys(schema.properties);
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) {
      if (toolName === 'update_handoff' && key === 'instruction') {
        return 'update_handoff 不再接受 instruction。局部修改用 edits，如 [{"find":"原文片段","replace":"新内容"}]、[{"after":"原文片段","insert":"新增内容"}]、[{"append":"\\n文末新增"}]；确需整篇替换用 edits: [{"replaceAll":"新全文"}]。';
      }
      return `未知参数 "${key}"（${toolName} 支持的参数：${allowed.length ? allowed.join(', ') : '无参数'}）`;
    }
  }
  for (const req of schema.required) {
    if (!Object.hasOwn(args, req) || args[req] === undefined) {
      const missing = `缺少必填参数 "${req}"`;
      if (req === 'expectedRevision') return `${missing}（${versionHint('revision', scope)}）`;
      if (req === 'version' && toolName === 'set_clipboard') return `${missing}（${versionHint('version', scope)}）`;
      return missing;
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const err = validateValue(key, value, schema.properties[key]);
    if (err) return err;
  }
  return null;
}

function recoveryHint(toolName, code, scope) {
  if (code === 'REVISION_CONFLICT') return versionHint('revision', scope);
  if (code === 'CONFLICT' && toolName === 'set_clipboard') return versionHint('version', scope);
  if (['HANDOFF_NOT_PENDING', 'HANDOFF_NOT_CLAIMED', 'NOT_CLAIMANT'].includes(code)) {
    return scope.includes('collab:read') ? '用 get_handoff 查看领取者和 availableActions' : '可请协作者核对单据状态和领取者';
  }
  if (['EDIT_TARGET_NOT_FOUND', 'EDIT_TARGET_AMBIGUOUS', 'EDIT_TARGETS_OVERLAP'].includes(code)) {
    return scope.includes('collab:read') ? '用 get_handoff 核对最新正文中的 find / before / after 片段' : '可请协作者核对最新正文中的 find / before / after 片段';
  }
  return '';
}

function jsonRequest(url, body) {
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}
async function data(responsePromise) {
  return (await (await responsePromise).json()).data;
}

async function callFile(name, args, request, env, props) {
  const url = new URL(request.url);
  if (name === 'list_files') {
    for (const key of ['cursor', 'limit']) if (args[key] !== undefined) url.searchParams.set(key, args[key]);
    return data(listFiles(new Request(url), env, props.folder));
  }
  if (name === 'get_file' || name === 'download_file') {
    const file = (await getFile(env, args.id)).value;
    if ((file.folder || '') !== props.folder) throw new ApiError(404, 'NOT_FOUND', '文件不存在');
    const item = publicRecord(file, request, env);
    if (name === 'get_file') return item;
    if (item.status !== 'active') throw new ApiError(410, 'UNAVAILABLE', '文件不可下载');
    // Agents are already authorized for this folder, so protected files come with a short-lived unlock token.
    let link = item.url;
    if (file.password) {
      const token = await signValue({ purpose: 'unlock', id: item.id, salt: file.password.salt, exp: Date.now() + 600000 }, env);
      link += '?t=' + token;
    }
    return { id: item.id, name: item.name, url: link, size: item.size };
  }
  if (name === 'finish_upload') {
    const job = await verifyValue(args.receipt, env, 'mcp-complete');
    if (!job || job.agent !== props.agent) throw new ApiError(403, 'INVALID_RECEIPT', '上传凭据无效');
    return data(completeUpload(jsonRequest(url, { parts: args.parts }), env, job.id));
  }
  let bytes;
  if (name === 'upload_text') {
    bytes = new TextEncoder().encode(args.text);
    if (bytes.length > 65536) throw new ApiError(413, 'TEXT_TOO_LARGE', '请使用 begin_upload');
  }
  const input = {
    name: args.name,
    size: bytes?.length ?? args.size,
    contentType: bytes ? 'text/plain' : args.contentType,
  };
  const job = await data(createUpload(jsonRequest(url, input), env, config(env), props.folder));
  if (bytes) {
    try {
      const parts = bytes.length
        ? [await data(uploadPart(new Request(url, { method: 'PUT', body: bytes }), env, job.id, '1'))]
        : [];
      return await data(completeUpload(jsonRequest(url, { parts }), env, job.id));
    } catch (error) {
      await abortUpload(env, job.id);
      throw error;
    }
  }
  const exp = Date.parse(job.expiresAt);
  const partKey = await signValue({ purpose: 'mcp-part', id: job.id, exp }, env);
  const receipt = await signValue({ purpose: 'mcp-complete', id: job.id, agent: props.agent, exp }, env);
  return { ...job, partUrl: url.origin + '/agent/part/' + partKey + '/{part}', receipt };
}

export async function transfer(request, env, key, part) {
  const job = await verifyValue(key, env, 'mcp-part');
  if (!job) return new Response('上传地址无效或已过期', { status: 403 });
  return uploadPart(request, env, job.id, part);
}

export async function mcp(request, env, ctx) {
  const { scope } = ctx.auth;
  const { props } = ctx;
  const principalValid = isLinuxdoSub(props.sub) ? linuxdoAllowed(env, props.sub)
    : props.email ? allowedEmail(props.email, env)
    : props.sub === 'local:owner' && (await readRecord(env, OWNERS + 'local:owner'))?.value.local === true;
  if (!principalValid) return new Response('账号授权已失效', { status: 403 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } });
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return new Response('来源无效', { status: 403 });
  const error = (id, code, message, status = 200) =>
    Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status });
  let rpc;
  try {
    rpc = await readJson(request, 2 * 1024 * 1024);
  } catch (e) {
    return error(null, -32700, e.message, e.status || 400);
  }
  const { id, method, params } = rpc;
  if (
    rpc.jsonrpc !== '2.0' ||
    typeof method !== 'string' ||
    (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id))
  ) {
    return error(null, -32600, '无效的 JSON-RPC 请求', 400);
  }
  if (id === undefined) return new Response(null, { status: 202 });
  const protocol = request.headers.get('mcp-protocol-version');
  if (protocol && !versions.includes(protocol)) return error(id, -32600, '不支持的 MCP 协议版本', 400);
  if (params !== undefined && (!params || typeof params !== 'object' || Array.isArray(params))) {
    return error(id, -32602, '请求参数 params 须为 JSON 对象');
  }
  let result;
  const hasKnownScope = knownScopes.some((s) => scope.includes(s));
  const available = tools.filter((tool) => (tool.scope === null ? hasKnownScope : scope.includes(tool.scope)));
  if (method === 'initialize')
    result = {
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {}, prompts: {} },
      serverInfo: { name: 'batonbox', version: VERSION },
      instructions: buildInstructions(props, scope),
    };
  else if (method === 'ping') result = {};
  else if (method === 'tools/list') result = { tools: available.map((tool) => tool.definition) };
  else if (method === 'prompts/list') result = { prompts: promptsFor(scope).map((p) => p.definition) };
  else if (method === 'prompts/get') {
    if (typeof params?.name !== 'string' || !params.name) {
      return error(id, -32602, '请提供提示模板名称 "name"');
    }
    const prompt = promptsFor(scope).find((p) => p.definition.name === params.name);
    if (!prompt) return error(id, -32602, '提示模板不存在或超出授权范围');
    if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
      return error(id, -32602, '模板参数 arguments 须为对象');
    }
    const promptArgs = params.arguments ?? {};
    const allowedArgs = prompt.definition.arguments.map((a) => a.name);
    for (const key of Object.keys(promptArgs)) {
      if (!allowedArgs.includes(key)) {
        return error(id, -32602, `未知模板参数 "${key}"（支持：${allowedArgs.join(', ') || '无'}）`);
      }
      if (promptArgs[key] !== undefined && typeof promptArgs[key] !== 'string') {
        return error(id, -32602, `模板参数 "${key}" 须为字符串`);
      }
    }
    for (const arg of prompt.definition.arguments) {
      if (arg.required && (!promptArgs[arg.name] || !promptArgs[arg.name].trim())) {
        return error(id, -32602, `缺少必填模板参数 "${arg.name}"`);
      }
    }
    result = {
      description: prompt.definition.description,
      messages: [{ role: 'user', content: { type: 'text', text: prompt.render(promptArgs, props) } }],
    };
  } else if (method === 'tools/call') {
    if (typeof params?.name !== 'string' || !params.name) {
      return error(id, -32602, '请提供工具名称 "name"');
    }
    const tool = available.find((t) => t.definition.name === params.name);
    if (!tool) {
      const existsInAll = tools.some((t) => t.definition.name === params.name);
      return error(
        id,
        -32602,
        existsInAll
          ? `工具 "${params.name}" 超出当前授权范围（已授权限：${knownScopes.filter((s) => scope.includes(s)).join(', ') || '无'}）`
          : `未知工具 "${params.name}"（可调用 get_workspace_context 查看服务端最新可用工具列表）`,
      );
    }
    const argError = validateToolArgs(params.name, tool.definition.inputSchema, params.arguments, scope);
    if (argError) return error(id, -32602, argError);
    const args = params.arguments ?? {};
    try {
      let value;
      if (tool.run) {
        const actor = { id: 'agent:' + props.agent, label: props.agentName || 'Agent' };
        value = await tool.run({ env, folder: props.folder, actor, args, props, scope, available });
        if (tool.scope === 'collab:write' && !scope.includes('collab:read')) {
          value = params.name === 'set_clipboard'
            ? { version: value.version }
            : { id: value.id, status: value.status, revision: value.revision, hasAnnotations: value.hasAnnotations };
        }
      } else {
        value = await callFile(params.name, args, request, env, props);
      }
      result = { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      const hint = recoveryHint(params.name, e.code, scope);
      const message = hint ? `${e.code} ${e.detail ?? e.message}（${hint}）` : `${e.code} ${e.message}`;
      result = { isError: true, content: [{ type: 'text', text: message }] };
    }
  } else return error(id, -32601, '未知方法');
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'cache-control': 'no-store' } });
}
