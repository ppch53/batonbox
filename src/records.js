// The storage prefix keeps the legacy "r2links" name on purpose: existing R2 objects and D1 keys
// live under it, so renaming the product to Batonbox must not rename this prefix.
const ROOT = "_r2links/v1/";
const META = ROOT + "files/";
const VERSION = "2.3.0";

class ApiError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    Object.assign(this, { status, code, headers });
  }
  static versionConflict(code, detail, hint = "请刷新后重试") {
    // Web clients use the full message; MCP supplies a hint for the current grant.
    return Object.assign(new ApiError(409, code, `${detail}，${hint}`), { detail });
  }
}
function fail(status, code, message, headers) {
  throw new ApiError(status, code, message, headers);
}

async function readRecord(env, key) {
  const row = await env.DB.prepare("SELECT body, version FROM records WHERE key = ?1").bind(key).first();
  return row ? { value: JSON.parse(row.body), etag: String(row.version) } : null;
}
async function writeRecord(env, key, value, onlyIf) {
  const body = JSON.stringify(value);
  let result;
  if (onlyIf?.etagMatches) {
    result = await env.DB.prepare("UPDATE records SET body = ?1, version = version + 1 WHERE key = ?2 AND version = ?3 RETURNING version")
      .bind(body, key, Number(onlyIf.etagMatches)).first();
  } else if (onlyIf?.etagDoesNotMatch === "*") {
    result = await env.DB.prepare("INSERT INTO records (key, body, version) VALUES (?1, ?2, 1) ON CONFLICT(key) DO NOTHING RETURNING version")
      .bind(key, body).first();
  } else {
    result = await env.DB.prepare("INSERT INTO records (key, body, version) VALUES (?1, ?2, 1) ON CONFLICT(key) DO UPDATE SET body = excluded.body, version = records.version + 1 RETURNING version")
      .bind(key, body).first();
  }
  if (!result) throw ApiError.versionConflict("CONFLICT", "记录刚被修改");
  return result;
}
// Unexpected failures only: the path keeps file IDs but drops long signed segments.
function logFailure(label, request, error) {
  console.error(label, { method: request.method, path: new URL(request.url).pathname.replace(/[^/]{60,}/g, "…"),
    name: error?.name, message: error?.message, stack: error?.stack });
}
async function deleteRecord(env, key) {
  await env.DB.prepare("DELETE FROM records WHERE key = ?1").bind(key).run();
}

export { ROOT, META, VERSION, ApiError, fail, readRecord, writeRecord, deleteRecord, logFailure };
