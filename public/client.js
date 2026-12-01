// Gemini's UI can import this file unchanged. Production API and UI use the same origin.
export class ApiError extends Error {
  constructor(message, status, code) { super(message); Object.assign(this, { status, code }); }
}
const UPLOAD_CONCURRENCY = 4;
export function createClient(base = "") {
  base = base.replace(/\/$/, "");
  async function call(path, { json, ...init } = {}) {
    const headers = new Headers(init.headers);
    if (json !== undefined) headers.set("content-type", "application/json");
    const response = await fetch(base + path, { ...init, credentials: "same-origin", headers,
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });
    const result = await response.json();
    if (!response.ok) throw new ApiError(result.error?.message || "请求失败", response.status, result.error?.code);
    return result.data;
  }
  const client = {
    request: call,
    session: () => call("/api/session"),
    folders: () => call("/api/folders"),
    login: (params = {}) => {
      const query = new URLSearchParams(params);
      window.location.assign(base + "/api/auth/google" + (query.size ? "?" + query : ""));
    },
    linuxdoLogin: (params = {}, origin = base) => {
      const query = new URLSearchParams(params);
      window.location.assign(origin + "/api/auth/linuxdo" + (query.size ? "?" + query : ""));
    },
    passwordLogin: (username, password) => call("/api/auth/password", { method: "POST", json: { username, password } }),
    register: (code, username, password) => call("/api/auth/register", { method: "POST", json: { code, username, password } }),
    accounts: () => call("/api/accounts"),
    createInvite: () => call("/api/invites", { method: "POST" }),
    deleteInvite: code => call("/api/invites/" + encodeURIComponent(code), { method: "DELETE" }),
    deleteAccount: username => call("/api/accounts/" + encodeURIComponent(username), { method: "DELETE" }),
    setupOptions: (token, name) => call("/api/setup/passkey/options", { method: "POST", json: { token, name } }),
    setupVerify: (response, label) => call("/api/setup/passkey/verify", { method: "POST", json: { response, label } }),
    passkeyLoginOptions: () => call("/api/auth/passkey/options", { method: "POST" }),
    passkeyLoginVerify: response => call("/api/auth/passkey/verify", { method: "POST", json: { response } }),
    passkeys: () => call("/api/passkeys"),
    addPasskeyOptions: () => call("/api/passkeys/options", { method: "POST" }),
    addPasskeyVerify: (response, label) => call("/api/passkeys/verify", { method: "POST", json: { response, label } }),
    deletePasskey: id => call("/api/passkeys/" + encodeURIComponent(id), { method: "DELETE" }),
    logout: () => call("/api/session", { method: "DELETE" }),
    revokeSessions: () => call("/api/session/revoke", { method: "POST" }),
    dashboard: ({page = 0, q = "", sort = "created_desc", filter = "all"} = {}) => call("/api/dashboard?" + new URLSearchParams({page, q, sort, filter})),
    list: ({ cursor, limit = 50 } = {}) => call("/api/files?" + new URLSearchParams({ limit: String(limit), ...(cursor ? { cursor } : {}) })),
    get: id => call("/api/files/" + encodeURIComponent(id)),
    update: (id, changes) => call("/api/files/" + encodeURIComponent(id), { method: "PATCH", json: changes }),
    remove: id => call("/api/files/" + encodeURIComponent(id), { method: "DELETE" }),
    abortUpload: id => call("/api/uploads/" + encodeURIComponent(id), { method: "DELETE" }),
    // progress is bytes acknowledged by the server, including only successful parts.
    async upload(file, { ttlSeconds = 604800, expiresAt, folder = "", maxDownloads = null, password = "", onProgress = () => {}, signal } = {}) {
      signal?.throwIfAborted();
      const task = await call("/api/uploads", { method: "POST", signal,
        json: { name: file.name, size: file.size, contentType: file.type || "application/octet-stream", ttlSeconds,
          ...(expiresAt !== undefined ? { expiresAt } : {}), folder, maxDownloads, ...(password ? { password } : {}) } });
      const parts = new Array(task.partCount);
      let sent = 0;
      // Parts upload through a bounded pool on an internal controller: the first permanent
      // failure stops sibling parts, while user cancellation still maps to the outer signal.
      const internal = new AbortController();
      const cancel = () => internal.abort();
      if (signal) {
        if (signal.aborted) internal.abort();
        else signal.addEventListener("abort", cancel, { once: true });
      }
      try {
        onProgress({ loaded: 0, total: file.size, percent: file.size === 0 ? 100 : 0 });
        let nextPart = 1;
        let firstError = null;
        const run = async () => {
          while (!firstError) {
            const partNumber = nextPart++;
            if (partNumber > task.partCount) return;
            const part = file.slice((partNumber - 1) * task.partSize, partNumber * task.partSize);
            let result;
            for (let attempt = 0; ; attempt++) {
              try {
                internal.signal.throwIfAborted();
                result = await call("/api/uploads/" + task.id + "/parts/" + partNumber, {
                  method: "PUT", headers: { "content-type": "application/octet-stream" }, body: part, signal: internal.signal });
                break;
              } catch (error) {
                if (internal.signal.aborted || attempt >= 2 || (error instanceof ApiError && error.status < 500 && error.status !== 429)) throw error;
                await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
              }
            }
            parts[partNumber - 1] = result;
            sent += part.size;
            onProgress({ loaded: sent, total: file.size, percent: file.size === 0 ? 100 : Math.round(sent / file.size * 100) });
          }
        };
        const pool = [];
        for (let count = Math.min(UPLOAD_CONCURRENCY, task.partCount); count > 0; count--) {
          pool.push(run().catch(error => {
            if (!firstError) { firstError = error; internal.abort(); }
          }));
        }
        await Promise.all(pool);
        if (firstError) throw firstError;
        internal.signal.throwIfAborted();
        return await call("/api/uploads/" + task.id + "/complete", { method: "POST", json: { parts }, signal });
      } catch (error) {
        // On cancellation, remove temporary multipart data. Other failures retain it until automatic cleanup.
        if (signal?.aborted) await client.abortUpload(task.id).catch(() => {});
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
  };
  return client;
}
