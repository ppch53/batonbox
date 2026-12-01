import { createClient, ApiError } from "./client.js";

export const bytes = (text) => new TextEncoder().encode(text).length;

// The collaboration UI knows no storage, cookies, actor IDs or mock state.
// createClient owns same-origin credentials, JSON envelopes and multipart upload.
export function createCollaborationApi(client = createClient()) {
  function request(path, folder, { params = {}, method = "GET", body } = {}) {
    const query = new URLSearchParams({ folder, ...params });
    return client.request("/api/" + path + "?" + query, {
      method,
      cache: "no-store",
      ...(body !== undefined ? { json: body } : {}),
    });
  }
  const wrap = async (promise) => ({ data: await promise });
  const validateFiles = (ids, required = false) => {
    if (
      !Array.isArray(ids) ||
      (required && !ids.length) ||
      ids.length > 20 ||
      new Set(ids).size !== ids.length
    ) {
      throw new ApiError(
        "请选择至多 20 个不同文件" + (required ? "，结果至少 1 份" : ""),
        400,
        "INVALID_ATTACHMENTS",
      );
    }
  };
  return {
    session: () => wrap(client.session()),
    listFolders: () => wrap(client.folders()),
    login(folder, view = "collaboration") {
      return (
        "/api/auth/google?" +
        new URLSearchParams({ view, folder })
      );
    },
    linuxdoLogin(folder, origin = "", view = "collaboration") {
      return (
        origin + "/api/auth/linuxdo?" +
        new URLSearchParams({ view, folder })
      );
    },
    logout: () => wrap(client.logout()),
    listHandoffs: (folder, status = "", cursor = null) =>
      wrap(
        request("handoffs", folder, {
          params: {
            limit: "20",
            ...(status ? { status } : {}),
            ...(cursor ? { cursor } : {}),
          },
        }),
      ),
    getHandoff: (id, folder) =>
      wrap(request("handoffs/" + encodeURIComponent(id), folder)),
    listFiles: (folder, cursor = null) =>
      wrap(
        request("files", folder, {
          params: { limit: "50", ...(cursor ? { cursor } : {}) },
        }),
      ),
    async getFile(id, folder) {
      try {
        const file = await client.get(id);
        return { data: file.folder === folder ? file : null };
      } catch (error) {
        if ([404, 410].includes(error.status)) return { data: null };
        throw error;
      }
    },
    createHandoff(folder, instruction, inputFileIds = []) {
      instruction = String(instruction);
      if (!instruction.trim() || bytes(instruction) > 65536)
        throw new ApiError(
          "请填写交接单正文，最多 65,536 个 UTF-8 字节",
          400,
          "INVALID_INSTRUCTION",
        );
      validateFiles(inputFileIds);
      return wrap(
        request("handoffs", folder, {
          method: "POST",
          body: { instruction, inputFileIds },
        }),
      );
    },
    updateHandoff(id, folder, payload = {}) {
      const body = { ...payload };
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1)
        throw new ApiError("缺少有效的当前版本号", 400, "INVALID_REVISION");
      if (body.instruction !== undefined) {
        body.instruction = String(body.instruction);
        if (!body.instruction.trim() || bytes(body.instruction) > 65536)
          throw new ApiError(
            "请填写交接单正文，最多 65,536 个 UTF-8 字节",
            400,
            "INVALID_INSTRUCTION",
          );
      }
      if (body.summary !== undefined && body.summary !== null) {
        body.summary = String(body.summary).trim();
        if (bytes(body.summary) > 600)
          throw new ApiError(
            "改动说明最多 600 个 UTF-8 字节",
            400,
            "INVALID_SUMMARY",
          );
        if (!body.summary) delete body.summary;
      }
      if (body.inputFileIds !== undefined) validateFiles(body.inputFileIds);
      return wrap(
        request("handoffs/" + encodeURIComponent(id), folder, {
          method: "PATCH",
          body,
        }),
      );
    },
    finalizeHandoff: (id, folder, expectedRevision = null) =>
      wrap(
        request("handoffs/" + encodeURIComponent(id) + "/finalize", folder, {
          method: "POST",
          body: expectedRevision ? { expectedRevision } : {},
        }),
      ),
    listHandoffRevisions: (id, folder) =>
      wrap(
        request("handoffs/" + encodeURIComponent(id) + "/revisions", folder),
      ),
    claim: (id, folder) =>
      wrap(
        request("handoffs/" + encodeURIComponent(id) + "/claim", folder, {
          method: "POST",
          body: {},
        }),
      ),
    returnHandoff: (id, folder, expectedClaimant) =>
      wrap(
        request("handoffs/" + encodeURIComponent(id) + "/return", folder, {
          method: "POST",
          body: { expectedClaimant },
        }),
      ),
    complete(id, folder, resultFileIds) {
      validateFiles(resultFileIds, true);
      return wrap(
        request("handoffs/" + encodeURIComponent(id) + "/complete", folder, {
          method: "POST",
          body: { resultFileIds },
        }),
      );
    },
    getClipboard: (folder) => wrap(request("clipboard", folder)),
    saveClipboard(folder, text, version) {
      if (bytes(text) > 65536)
        throw new ApiError(
          "共享文本最多 65,536 个 UTF-8 字节",
          413,
          "TEXT_TOO_LARGE",
        );
      return wrap(
        request("clipboard", folder, {
          method: "PUT",
          body: { text, version },
        }),
      );
    },
    upload: (folder, file, options = {}) =>
      wrap(client.upload(file, { ...options, folder })),
  };
}

export const api = createCollaborationApi();
