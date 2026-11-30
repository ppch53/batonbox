import { ApiError, ROOT, readRecord, writeRecord } from './records.js';

const encoder = new TextEncoder();
const maxTextBytes = 64 * 1024;

function clipboardKey(folder) {
  // The access layer supplies the exact authorized folder, including '' for ungrouped files.
  if (typeof folder !== 'string') throw new ApiError(400, 'INVALID_FOLDER', '请选择分组');
  return ROOT + 'clipboards/' + JSON.stringify(folder);
}

export async function getClipboard(env, folder) {
  const record = await readRecord(env, clipboardKey(folder));
  if (!record) return { folder, text: '', version: 0, updatedAt: null, updatedBy: null };
  return { folder, ...record.value, version: Number(record.etag) };
}

export async function setClipboard(env, folder, input, actor) {
  const key = clipboardKey(folder);
  const { text, version } = input ?? {};
  if (typeof text !== 'string') throw new ApiError(400, 'INVALID_TEXT', '请提供剪贴板文本');
  if (encoder.encode(text).length > maxTextBytes) throw new ApiError(413, 'TEXT_TOO_LARGE', '剪贴板最多保存 64 KiB 文本');
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new ApiError(400, 'INVALID_VERSION', '请提供读取剪贴板时的版本号');
  }
  if (typeof actor !== 'string' || !actor.length) throw new ApiError(400, 'INVALID_ACTOR', '缺少写入者信息');

  // Keep the version when clearing, so a stale first write can never resurrect cleared text.
  const body = { text, updatedAt: new Date().toISOString(), updatedBy: actor };
  const condition = version === 0 ? { etagDoesNotMatch: '*' } : { etagMatches: String(version) };
  const row = await writeRecord(env, key, body, condition);
  return { folder, ...body, version: row.version };
}
