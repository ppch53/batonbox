import { ApiError, META, ROOT } from "./records.js";

const fileId = /^[0-9a-z]{10}-[0-9a-f]{32}$/;
const handoffId = /^[0-9]{13}-[0-9a-f]{32}$/;
const statuses = ["pending", "claimed", "completed"];
const encoder = new TextEncoder();

export const MAX_INSTRUCTION_BYTES = 64 * 1024;
export const MAX_SUMMARY_BYTES = 600;
export const MAX_AUTHOR_LABEL_BYTES = 64;
export const MAX_EDITS = 50;
export const MAX_REVISIONS_KEPT = 20;
export const DEFAULT_HISTORY_RETENTION_SECONDS = 604800;

function byteLength(text) {
  return encoder.encode(text).length;
}

function groupPrefix(folder) {
  if (typeof folder !== "string") throw new TypeError("Expected a canonical folder");
  return ROOT + "handoffs/" + JSON.stringify(folder) + "/";
}

function handoffKey(folder, id) {
  if (typeof id !== "string" || !handoffId.test(id)) {
    throw new ApiError(404, "HANDOFF_NOT_FOUND", "交接单不存在");
  }
  return groupPrefix(folder) + id;
}

function revisionRootPrefix() {
  return ROOT + "handoff-revisions/";
}

function revisionPrefix(folder, id) {
  if (typeof folder !== "string") throw new TypeError("Expected a canonical folder");
  if (typeof id !== "string" || !handoffId.test(id)) {
    throw new ApiError(404, "HANDOFF_NOT_FOUND", "交接单不存在");
  }
  return revisionRootPrefix() + JSON.stringify(folder) + "/" + id + "/";
}

function revisionKey(folder, id, revision) {
  return revisionPrefix(folder, id) + String(revision).padStart(6, "0");
}

function historyRetentionMs(env) {
  const raw = env?.HANDOFF_HISTORY_RETENTION_SECONDS;
  if (raw === undefined || raw === null || raw === "") return DEFAULT_HISTORY_RETENTION_SECONDS * 1000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed * 1000 : DEFAULT_HISTORY_RETENTION_SECONDS * 1000;
}

function attachmentIds(ids, required) {
  if (!Array.isArray(ids) || (required && ids.length === 0) || ids.length > 20 ||
      ids.some(id => typeof id !== "string" || !fileId.test(id)) || new Set(ids).size !== ids.length) {
    throw new ApiError(400, "INVALID_ATTACHMENTS", required
      ? "请选择 1 至 20 个不同的结果文件" : "输入文件最多 20 个，文件 ID 必须有效且不重复");
  }
  return ids;
}

function validateInstruction(raw) {
  if (typeof raw !== "string" || !raw.trim() || byteLength(raw) > MAX_INSTRUCTION_BYTES) {
    throw new ApiError(400, "INVALID_INSTRUCTION", "请填写交接单正文，最多 65,536 个 UTF-8 字节");
  }
  return raw;
}

function validateSummary(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") {
    throw new ApiError(400, "INVALID_SUMMARY", "改动说明须为文本");
  }
  const summary = raw.trim();
  if (!summary) return null;
  if (byteLength(summary) > MAX_SUMMARY_BYTES) {
    throw new ApiError(400, "INVALID_SUMMARY", "改动说明最多 600 个 UTF-8 字节");
  }
  return summary;
}

function resolveAuthor(actor, authorLabel) {
  if (authorLabel === undefined || authorLabel === null) {
    return { id: actor.id, label: actor.label };
  }
  if (typeof authorLabel !== "string") {
    throw new ApiError(400, "INVALID_AUTHOR_LABEL", "署名须为文本");
  }
  const label = authorLabel.trim();
  if (!label) return { id: actor.id, label: actor.label };
  if (byteLength(label) > MAX_AUTHOR_LABEL_BYTES) {
    throw new ApiError(400, "INVALID_AUTHOR_LABEL", "署名最多 64 个 UTF-8 字节");
  }
  return { id: actor.id, label };
}

function snippet(text) {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > 48 ? compact.slice(0, 48) + "…" : compact;
}

const editActionKeys = ["find", "before", "after", "append", "replaceAll"];
const editAllowedKeys = [...editActionKeys, "replace", "insert", "comment"];

function applyEdits(baseInstruction, rawEdits) {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0 || rawEdits.length > MAX_EDITS) {
    throw new ApiError(400, "INVALID_EDITS", `批改列表须包含 1 至 ${MAX_EDITS} 条有效修改`);
  }
  const matched = [];
  for (const item of rawEdits) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ApiError(400, "INVALID_EDITS", "每条批改须为对象，包含 find、before、after、append 或 replaceAll 之一");
    }
    for (const key of Object.keys(item)) {
      if (!editAllowedKeys.includes(key)) {
        throw new ApiError(400, "INVALID_EDITS", `不支持的批改字段：${key}`);
      }
    }
    const actions = editActionKeys.filter((key) => item[key] !== undefined);
    if (actions.length !== 1) {
      throw new ApiError(400, "INVALID_EDITS", `每条批改须且只能包含一种动作：${editActionKeys.join("、")}`);
    }
    const action = actions[0];
    if (item.replace !== undefined && action !== "find") {
      throw new ApiError(400, "INVALID_EDITS", "replace 只能与 find 搭配使用");
    }
    const anchored = action === "before" || action === "after";
    if (item.insert !== undefined && !anchored) {
      throw new ApiError(400, "INVALID_EDITS", "insert 须与 before 或 after 搭配使用");
    }
    if (anchored && item.insert === undefined) {
      throw new ApiError(400, "INVALID_EDITS", `批改的 ${action} 必须提供 insert（要插入的内容）`);
    }
    let comment = null;
    if (item.comment !== undefined && item.comment !== null) {
      if (typeof item.comment !== "string") {
        throw new ApiError(400, "INVALID_EDITS", "批改的 comment 须为字符串");
      }
      const trimmed = item.comment.trim();
      if (trimmed) {
        if (byteLength(trimmed) > MAX_SUMMARY_BYTES) {
          throw new ApiError(400, "INVALID_EDITS", "单条旁注最多 600 个 UTF-8 字节");
        }
        comment = trimmed;
      }
    }
    const note = comment ? { comment } : {};
    if (action === "find") {
      if (typeof item.find !== "string" || item.find.length === 0) {
        throw new ApiError(400, "INVALID_EDITS", "批改的 find 须为非空字符串");
      }
      const hasReplace = item.replace !== undefined;
      if (hasReplace && typeof item.replace !== "string") {
        throw new ApiError(400, "INVALID_EDITS", "批改的 replace 须为字符串");
      }
      if (!hasReplace && !comment) {
        throw new ApiError(400, "INVALID_EDITS", "每条批改至少需要提供 replace（替换/删除）或 comment（行内说明）");
      }
      const start = baseInstruction.indexOf(item.find);
      if (start === -1) {
        throw new ApiError(400, "EDIT_TARGET_NOT_FOUND", `原文中找不到目标片段：「${snippet(item.find)}」`);
      }
      if (baseInstruction.indexOf(item.find, start + 1) !== -1) {
        throw new ApiError(400, "EDIT_TARGET_AMBIGUOUS", `目标片段在原文中出现多处，请补充前后文以唯一匹配：「${snippet(item.find)}」`);
      }
      matched.push({
        start,
        end: start + item.find.length,
        find: item.find,
        ...(hasReplace ? { replace: item.replace } : {}),
        ...note,
      });
    } else if (action === "replaceAll") {
      if (typeof item.replaceAll !== "string") {
        throw new ApiError(400, "INVALID_EDITS", "批改的 replaceAll 须为字符串");
      }
      matched.push({
        kind: "replaceAll",
        start: 0,
        end: baseInstruction.length,
        find: baseInstruction,
        replace: item.replaceAll,
        ...note,
      });
    } else {
      let position;
      let insertText;
      if (action === "append") {
        if (typeof item.append !== "string" || item.append.length === 0) {
          throw new ApiError(400, "INVALID_EDITS", "批改的 append 须为非空字符串");
        }
        position = baseInstruction.length;
        insertText = item.append;
      } else {
        const anchor = item[action];
        if (typeof anchor !== "string" || anchor.length === 0) {
          throw new ApiError(400, "INVALID_EDITS", `批改的 ${action} 锚点须为非空字符串`);
        }
        if (typeof item.insert !== "string" || item.insert.length === 0) {
          throw new ApiError(400, "INVALID_EDITS", "批改的 insert 须为非空字符串");
        }
        const start = baseInstruction.indexOf(anchor);
        if (start === -1) {
          throw new ApiError(400, "EDIT_TARGET_NOT_FOUND", `原文中找不到目标片段：「${snippet(anchor)}」`);
        }
        if (baseInstruction.indexOf(anchor, start + 1) !== -1) {
          throw new ApiError(400, "EDIT_TARGET_AMBIGUOUS", `目标片段在原文中出现多处，请补充前后文以唯一匹配：「${snippet(anchor)}」`);
        }
        position = action === "before" ? start : start + anchor.length;
        insertText = item.insert;
      }
      matched.push({ kind: "insert", start: position, end: position, find: "", replace: insertText, ...note });
    }
  }
  // Stable sort by start; zero-length inserts at the same position stay in submission order
  // and run before any non-empty replacement anchored there.
  matched.sort((a, b) => a.start - b.start || (a.end === a.start ? 0 : 1) - (b.end === b.start ? 0 : 1));
  let cursor = 0;
  for (const edit of matched) {
    if (edit.start < cursor) {
      throw new ApiError(400, "EDIT_TARGETS_OVERLAP", "多条批改命中的原文区间存在重叠，请合并后再提交");
    }
    if (edit.end > edit.start) cursor = edit.end;
  }
  let out = "";
  let at = 0;
  for (const edit of matched) {
    out += baseInstruction.slice(at, edit.start);
    out += edit.replace !== undefined ? edit.replace : edit.find;
    at = edit.end;
  }
  out += baseInstruction.slice(at);
  const instruction = validateInstruction(out);
  return { instruction, edits: matched };
}

function normalizeHandoff(raw) {
  const revision = Number.isInteger(raw.revision) && raw.revision >= 1 ? raw.revision : 1;
  const annotation = raw.annotation ?? null;
  return {
    id: raw.id,
    folder: raw.folder,
    instruction: raw.instruction,
    inputFileIds: raw.inputFileIds,
    resultFileIds: raw.resultFileIds,
    status: raw.status,
    revision,
    hasAnnotations: annotation !== null,
    annotation,
    createdBy: raw.createdBy,
    updatedBy: raw.updatedBy ?? raw.createdBy,
    claimedBy: raw.claimedBy,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function normalizeListItem(raw) {
  const normalized = normalizeHandoff(raw);
  const { annotation, ...rest } = normalized;
  return {
    ...rest,
    annotationSummary: annotation?.summary ?? null,
  };
}

function makeSnapshot(handoff, author, annotation = null) {
  return {
    handoffId: handoff.id,
    folder: handoff.folder,
    revision: handoff.revision,
    instruction: handoff.instruction,
    inputFileIds: handoff.inputFileIds,
    annotation,
    author,
    createdAt: handoff.updatedAt,
    deadline: null,
  };
}

async function readRawHandoff(env, folder, id) {
  const row = await env.DB.prepare("SELECT body FROM records WHERE key = ?1").bind(handoffKey(folder, id)).first();
  if (!row) throw new ApiError(404, "HANDOFF_NOT_FOUND", "交接单不存在");
  return normalizeHandoff(JSON.parse(row.body));
}

// A replaceAll edit stores the entire base text in `find`, so an annotated
// snapshot can still be rendered after its base revision has been pruned.
function replaceAllBaseInstruction(annotation) {
  if (annotation?.mode !== "edits") return null;
  const edit = annotation.edits?.find((e) => e.kind === "replaceAll");
  return typeof edit?.find === "string" ? edit.find : null;
}

async function attachBaseInstruction(env, folder, handoff) {
  if (handoff.annotation?.mode !== "edits" || !Number.isInteger(handoff.annotation.baseRevision)) {
    return handoff;
  }
  const baseRow = await env.DB.prepare("SELECT body FROM records WHERE key = ?1")
    .bind(revisionKey(folder, handoff.id, handoff.annotation.baseRevision)).first();
  const baseInstruction = baseRow
    ? JSON.parse(baseRow.body).instruction
    : replaceAllBaseInstruction(handoff.annotation);
  if (typeof baseInstruction !== "string") return handoff;
  return {
    ...handoff,
    annotation: {
      ...handoff.annotation,
      baseInstruction,
    },
  };
}

// Validate every file reference inside the write statement so concurrent deletion
// cannot attach a file which has already disappeared or entered the deleting state.
const attachmentsAvailable = `NOT EXISTS (
  SELECT 1 FROM json_each(?3) AS attachment
  WHERE NOT EXISTS (
    SELECT 1 FROM records AS file WHERE file.key = ?4 || attachment.value
      AND coalesce(json_extract(file.body, '$.folder'), '') = ?5
      AND json_extract(file.body, '$.state') IS NOT 'deleting'
  )
)`;

function unavailable() {
  return new ApiError(404, "ATTACHMENT_UNAVAILABLE", "部分文件不存在或不在当前分组");
}

export async function createHandoff(env, folder, actor, input) {
  const instruction = validateInstruction(input?.instruction);
  const inputs = attachmentIds(input.inputFileIds === undefined ? [] : input.inputFileIds, false);
  const author = resolveAuthor(actor, input?.authorLabel);
  const now = new Date();
  const iso = now.toISOString();
  const id = String(now.getTime()).padStart(13, "0") + "-" + crypto.randomUUID().replaceAll("-", "");
  const stored = {
    id, folder, instruction, inputFileIds: inputs, resultFileIds: [], status: "pending",
    revision: 1, annotation: null,
    createdBy: author, updatedBy: author, claimedBy: null,
    createdAt: iso, updatedAt: iso,
  };
  const row = await env.DB.prepare(`INSERT INTO records (key, body)
    SELECT ?1, ?2 WHERE ${attachmentsAvailable} RETURNING key`)
    .bind(handoffKey(folder, id), JSON.stringify(stored), JSON.stringify(inputs), META, folder).first();
  if (!row) throw unavailable();
  const snapshot = makeSnapshot(stored, author, null);
  await env.DB.prepare("INSERT OR IGNORE INTO records (key, body) VALUES (?1, ?2)")
    .bind(revisionKey(folder, id, 1), JSON.stringify(snapshot)).run();
  return normalizeHandoff(stored);
}

export async function getHandoff(env, folder, id) {
  const handoff = await readRawHandoff(env, folder, id);
  return attachBaseInstruction(env, folder, handoff);
}

export async function listHandoffs(env, folder, { status = "", cursor = "", limit = 30 } = {}) {
  if (status !== "" && !statuses.includes(status)) throw new ApiError(400, "INVALID_STATUS", "无效的交接单状态");
  if (cursor !== "" && (typeof cursor !== "string" || !handoffId.test(cursor))) {
    throw new ApiError(400, "INVALID_CURSOR", "无效的交接单游标");
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new ApiError(400, "INVALID_LIMIT", "每页数量须为 1 至 100");
  }
  const prefix = groupPrefix(folder);
  const rows = await env.DB.prepare(`SELECT body FROM records WHERE key >= ?1 AND key < ?2
    AND (?3 = '' OR json_extract(body, '$.status') = ?3) ORDER BY key DESC LIMIT ?4`)
    .bind(prefix, prefix + (cursor || "\uffff"), status, limit + 1).all();
  const items = rows.results.slice(0, limit).map(row => normalizeListItem(JSON.parse(row.body)));
  return { items, nextCursor: rows.results.length > limit ? items.at(-1).id : null };
}

export async function updateHandoff(env, folder, actor, id, input) {
  const expectedRevision = input?.expectedRevision;
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw new ApiError(400, "INVALID_REVISION", "请提供当前版本号 expectedRevision（正整数）");
  }
  const hasEdits = input?.edits !== undefined;
  const hasInstruction = input?.instruction !== undefined;
  const hasInputs = input?.inputFileIds !== undefined;
  const summary = validateSummary(input?.summary);
  if (hasEdits && hasInstruction) {
    throw new ApiError(400, "INVALID_UPDATE", "edits（局部批改）与 instruction（整篇重写）不能同时提交");
  }
  if (!hasEdits && !hasInstruction && !hasInputs && summary === null) {
    throw new ApiError(400, "INVALID_UPDATE", "请至少提供 edits、instruction、summary 或 inputFileIds 之一");
  }
  const author = resolveAuthor(actor, input?.authorLabel);
  const current = await readRawHandoff(env, folder, id);
  if (current.status !== "pending") {
    throw new ApiError(409, "HANDOFF_NOT_PENDING", "只有待领取的交接单可以修订或批注");
  }
  if (current.revision !== expectedRevision) {
    throw ApiError.versionConflict("REVISION_CONFLICT", `交接单已更新到 v${current.revision}`, "请重新读取后再提交");
  }

  let nextInstruction = current.instruction;
  let resolvedEdits = null;
  if (hasEdits) {
    const applied = applyEdits(current.instruction, input.edits);
    nextInstruction = applied.instruction;
    resolvedEdits = applied.edits;
  } else if (hasInstruction) {
    nextInstruction = validateInstruction(input.instruction);
  }
  const nextInputs = hasInputs ? attachmentIds(input.inputFileIds, false) : current.inputFileIds;
  const iso = new Date().toISOString();
  const nextRevision = current.revision + 1;

  let nextAnnotation = null;
  if (resolvedEdits) {
    nextAnnotation = {
      mode: "edits",
      summary,
      author,
      createdAt: iso,
      baseRevision: current.revision,
      edits: resolvedEdits,
    };
  } else if (summary !== null) {
    nextAnnotation = {
      mode: hasInstruction ? "rewrite" : "comment",
      summary,
      author,
      createdAt: iso,
      baseRevision: current.revision,
      edits: [],
    };
  }

  // Ensure the pre-update revision exists in history before CAS succeeds so legacy handoffs
  // always have a base snapshot for edit rendering and rollback.
  const priorSnapshot = makeSnapshot(current, current.updatedBy, current.annotation);
  await env.DB.prepare("INSERT OR IGNORE INTO records (key, body) VALUES (?1, ?2)")
    .bind(revisionKey(folder, id, current.revision), JSON.stringify(priorSnapshot)).run();

  const stored = {
    id: current.id,
    folder: current.folder,
    instruction: nextInstruction,
    inputFileIds: nextInputs,
    resultFileIds: current.resultFileIds,
    status: "pending",
    revision: nextRevision,
    annotation: nextAnnotation,
    createdBy: current.createdBy,
    updatedBy: author,
    claimedBy: null,
    createdAt: current.createdAt,
    updatedAt: iso,
  };

  const row = await env.DB.prepare(`UPDATE records SET body = ?2, version = version + 1
    WHERE key = ?1
      AND json_extract(body, '$.status') = 'pending'
      AND coalesce(json_extract(body, '$.revision'), 1) = ?6
      AND ${attachmentsAvailable}
    RETURNING body`)
    .bind(handoffKey(folder, id), JSON.stringify(stored), JSON.stringify(nextInputs), META, folder, expectedRevision).first();

  if (!row) {
    const fresh = await readRawHandoff(env, folder, id);
    if (fresh.status !== "pending") {
      throw new ApiError(409, "HANDOFF_NOT_PENDING", "只有待领取的交接单可以修订或批注");
    }
    if (fresh.revision !== expectedRevision) {
      throw ApiError.versionConflict("REVISION_CONFLICT", `交接单已更新到 v${fresh.revision}`, "请重新读取后再提交");
    }
    throw unavailable();
  }

  const nextSnapshot = makeSnapshot(stored, author, nextAnnotation);
  await env.DB.prepare("INSERT OR REPLACE INTO records (key, body) VALUES (?1, ?2)")
    .bind(revisionKey(folder, id, nextRevision), JSON.stringify(nextSnapshot)).run();

  if (nextRevision > MAX_REVISIONS_KEPT) {
    await env.DB.prepare("DELETE FROM records WHERE key >= ?1 AND key <= ?2")
      .bind(revisionPrefix(folder, id), revisionKey(folder, id, nextRevision - MAX_REVISIONS_KEPT)).run();
  }

  const normalized = normalizeHandoff(JSON.parse(row.body));
  if (normalized.annotation?.mode === "edits") {
    return {
      ...normalized,
      annotation: { ...normalized.annotation, baseInstruction: current.instruction },
    };
  }
  return normalized;
}

export async function finalizeHandoff(env, folder, actor, id, input = {}) {
  const expectedRevision = input?.expectedRevision === undefined ? null : input.expectedRevision;
  if (expectedRevision !== null && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
    throw new ApiError(400, "INVALID_REVISION", "版本号 expectedRevision 须为正整数");
  }
  const iso = new Date().toISOString();
  const row = await env.DB.prepare(`UPDATE records SET body = json_set(body,
    '$.annotation', NULL, '$.updatedAt', ?3), version = version + 1
    WHERE key = ?1
      AND json_extract(body, '$.status') = 'pending'
      AND json_extract(body, '$.annotation') IS NOT NULL
      AND (?2 IS NULL OR coalesce(json_extract(body, '$.revision'), 1) = ?2)
    RETURNING body`)
    .bind(handoffKey(folder, id), expectedRevision, iso).first();
  if (row) return normalizeHandoff(JSON.parse(row.body));
  const current = await readRawHandoff(env, folder, id);
  if (current.status !== "pending") {
    throw new ApiError(409, "HANDOFF_NOT_PENDING", "只有待领取的交接单可以确认定稿");
  }
  if (expectedRevision !== null && current.revision !== expectedRevision) {
    throw ApiError.versionConflict("REVISION_CONFLICT", `交接单已更新到 v${current.revision}`);
  }
  if (current.annotation === null) return current;
  throw new ApiError(409, "HANDOFF_CHANGED", "交接单状态已变更，请重试");
}

export async function listHandoffRevisions(env, folder, id) {
  const current = await readRawHandoff(env, folder, id);
  const prefix = revisionPrefix(folder, id);
  const rows = await env.DB.prepare("SELECT body FROM records WHERE key >= ?1 AND key < ?2 ORDER BY key DESC")
    .bind(prefix, prefix + "\uffff").all();
  const items = rows.results.map(row => JSON.parse(row.body));
  const byRev = new Map(items.map(item => [item.revision, item.instruction]));
  const enriched = items.map(item => {
    if (item.annotation?.mode === "edits") {
      const baseInstruction = byRev.has(item.annotation.baseRevision)
        ? byRev.get(item.annotation.baseRevision)
        : replaceAllBaseInstruction(item.annotation);
      if (typeof baseInstruction === "string") {
        return {
          ...item,
          annotation: {
            ...item.annotation,
            baseInstruction,
          },
        };
      }
    }
    return item;
  });
  return { handoffId: id, currentRevision: current.revision, items: enriched };
}

export async function claimHandoff(env, folder, actor, id) {
  const row = await env.DB.prepare(`UPDATE records SET body = json_set(body,
    '$.status', 'claimed', '$.claimedBy', json(?2), '$.annotation', NULL, '$.updatedAt', ?3), version = version + 1
    WHERE key = ?1 AND json_extract(body, '$.status') = 'pending' RETURNING body`)
    .bind(handoffKey(folder, id), JSON.stringify({ id: actor.id, label: actor.label }), new Date().toISOString()).first();
  if (row) return normalizeHandoff(JSON.parse(row.body));
  const current = await readRawHandoff(env, folder, id);
  if (current.status === "claimed" && current.claimedBy.id === actor.id) return current;
  throw new ApiError(409, "HANDOFF_NOT_PENDING", "这张交接单已被领取或完成");
}

function requireClaimant(current, actor) {
  if (current.status !== "claimed") throw new ApiError(409, "HANDOFF_NOT_CLAIMED", "这张交接单不在处理中");
  if (current.claimedBy.id !== actor.id) throw new ApiError(403, "NOT_CLAIMANT", "此操作需要由领取者执行");
}

export async function returnHandoff(env, folder, actor, id, { allowReassign = false, expectedClaimant = null } = {}) {
  if (expectedClaimant !== null && typeof expectedClaimant !== "string") {
    throw new ApiError(400, "INVALID_CLAIMANT", "领取者标识无效");
  }
  const row = await env.DB.prepare(`UPDATE records SET body = json_set(body,
    '$.status', 'pending', '$.claimedBy', NULL, '$.updatedAt', ?3), version = version + 1
    WHERE key = ?1 AND json_extract(body, '$.status') = 'claimed'
      AND (json_extract(body, '$.claimedBy.id') = ?2 OR ?4 = 1)
      AND (?5 IS NULL OR json_extract(body, '$.claimedBy.id') = ?5) RETURNING body`)
    .bind(handoffKey(folder, id), actor.id, new Date().toISOString(), allowReassign === true ? 1 : 0, expectedClaimant).first();
  if (row) return normalizeHandoff(JSON.parse(row.body));
  const current = await readRawHandoff(env, folder, id);
  if (current.status === "pending") return current;
  if (expectedClaimant !== null && current.claimedBy?.id !== expectedClaimant) {
    throw new ApiError(409, "HANDOFF_CHANGED", "领取者已变更，请刷新后重试");
  }
  requireClaimant(current, actor);
  throw new ApiError(409, "HANDOFF_CHANGED", "交接单状态已变更，请重试");
}

export async function completeHandoff(env, folder, actor, id, input) {
  const results = attachmentIds(input?.resultFileIds, true);
  const now = Date.now();
  const row = await env.DB.prepare(`UPDATE records SET body = json_set(body,
    '$.status', 'completed', '$.resultFileIds', json(?3), '$.updatedAt', ?6), version = version + 1
    WHERE key = ?1 AND json_extract(body, '$.status') = 'claimed'
      AND json_extract(body, '$.claimedBy.id') = ?2 AND ${attachmentsAvailable} RETURNING body`)
    .bind(handoffKey(folder, id), actor.id, JSON.stringify(results), META, folder, new Date(now).toISOString()).first();
  if (row) {
    const deadline = now + historyRetentionMs(env);
    const prefix = revisionPrefix(folder, id);
    await env.DB.prepare(`UPDATE records SET body = json_set(body, '$.deadline', ?3), version = version + 1
      WHERE key >= ?1 AND key < ?2`)
      .bind(prefix, prefix + "\uffff", deadline).run();
    return normalizeHandoff(JSON.parse(row.body));
  }
  const current = await readRawHandoff(env, folder, id);
  if (current.status === "completed" && current.claimedBy.id === actor.id &&
      results.length === current.resultFileIds.length && results.every((result, i) => result === current.resultFileIds[i])) {
    return current;
  }
  requireClaimant(current, actor);
  throw unavailable();
}

export async function cleanupHandoffRevisions(env, now = Date.now()) {
  const prefix = revisionRootPrefix();
  const expired = await env.DB.prepare(
    "SELECT key FROM records WHERE key >= ?1 AND key < ?2 AND json_extract(body, '$.deadline') <= ?3 LIMIT 20"
  ).bind(prefix, prefix + "\uffff", now).all();
  let pruned = 0;
  for (const row of expired.results) {
    const res = await env.DB.prepare("DELETE FROM records WHERE key = ?1 AND json_extract(body, '$.deadline') <= ?2")
      .bind(row.key, now).run();
    if (res.meta?.changes !== 0) pruned++;
  }
  return pruned;
}
