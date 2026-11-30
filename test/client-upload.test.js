import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../public/client.js";

// Stubbed fetch drives the browser client's multipart pool: parts are gated on
// manual resolution so concurrency, ordering, failure and cancellation are observable.
function fixture({ size = 22, partSize = 4 } = {}) {
  const origin = "https://upload.test";
  const partCount = Math.ceil(size / partSize);
  const state = {
    inflight: 0,
    maxInflight: 0,
    pending: new Map(), // partNumber -> { resolve, reject }
    started: [], // part numbers in start order
    completeBody: null,
    deletes: 0,
    partPuts: 0,
  };
  const json = (data, status = 200) =>
    new Response(JSON.stringify(status < 300 ? { data } : { error: data }), {
      status,
      headers: { "content-type": "application/json" },
    });
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input, origin);
    const method = init.method || "GET";
    if (url.pathname === "/api/uploads" && method === "POST") {
      return json({ id: "task-1", partSize, partCount, expiresAt: new Date(Date.now() + 60000).toISOString() }, 201);
    }
    const partMatch = url.pathname.match(/^\/api\/uploads\/task-1\/parts\/(\d+)$/);
    if (partMatch && method === "PUT") {
      const partNumber = Number(partMatch[1]);
      state.started.push(partNumber);
      state.partPuts++;
      state.inflight++;
      state.maxInflight = Math.max(state.maxInflight, state.inflight);
      return await new Promise((resolve, reject) => {
        const finish = response => { state.inflight--; resolve(response); };
        state.pending.set(partNumber, {
          resolve: etag => finish(json({ partNumber, etag })),
          fail: (status, code, message) => finish(json({ code, message }, status)),
          reject,
        });
        init.signal?.addEventListener("abort", () => {
          state.inflight--;
          reject(new DOMException("The operation was aborted.", "AbortError"));
        }, { once: true });
      });
    }
    if (url.pathname === "/api/uploads/task-1/complete" && method === "POST") {
      state.completeBody = JSON.parse(init.body);
      return json({ id: "file-1" }, 201);
    }
    if (url.pathname === "/api/uploads/task-1" && method === "DELETE") {
      state.deletes++;
      return json({ aborted: true });
    }
    throw new Error("unexpected request: " + method + " " + url.pathname);
  };
  return state;
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10));

test("parallel parts saturate the pool, complete in partNumber order, progress reaches total", async () => {
  const state = fixture({ size: 22, partSize: 4 }); // 6 parts
  const client = createClient("https://upload.test");
  const progress = [];
  const file = new File([new Uint8Array(22)], "blob.bin");
  const uploading = client.upload(file, { onProgress: event => progress.push(event) });
  while (state.inflight < 4) await tick();
  assert.equal(state.maxInflight, 4);
  assert.deepEqual(state.started, [1, 2, 3, 4]);
  // Resolve in reverse order; ordering of the complete payload must not follow completion order.
  for (const partNumber of [4, 3, 2, 1]) state.pending.get(partNumber).resolve("etag-" + partNumber);
  while (state.inflight < 2 || state.started.length < 6) await tick();
  assert.equal(state.maxInflight, 4);
  for (const partNumber of [6, 5]) state.pending.get(partNumber).resolve("etag-" + partNumber);
  const result = await uploading;
  assert.equal(result.id, "file-1");
  assert.deepEqual(state.completeBody.parts.map(part => part.partNumber), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(state.completeBody.parts.map(part => part.etag), [1, 2, 3, 4, 5, 6].map(n => "etag-" + n));
  assert.equal(progress.at(-1).loaded, 22);
  assert.equal(progress.at(-1).total, 22);
  assert.equal(progress.at(-1).percent, 100);
});

test("a permanent part failure rejects the upload, starts no further parts, and keeps the session", async () => {
  const state = fixture({ size: 22, partSize: 4 });
  const client = createClient("https://upload.test");
  const file = new File([new Uint8Array(22)], "blob.bin");
  const uploading = client.upload(file);
  const rejection = assert.rejects(uploading, error => error.status === 400 && error.code === "PART_UPLOAD_FAILED");
  while (state.inflight < 4) await tick();
  assert.deepEqual(state.started, [1, 2, 3, 4]);
  const startedAtFailure = state.partPuts;
  state.pending.get(2).fail(400, "PART_UPLOAD_FAILED", "存储服务拒绝了此分块");
  await rejection;
  await tick();
  assert.equal(state.partPuts, startedAtFailure, "no further part PUTs after the failure");
  assert.equal(state.completeBody, null);
  assert.equal(state.deletes, 0, "failures must not abort the multipart session");
  await uploading.catch(() => {});
});

test("user cancellation aborts in-flight parts and removes the multipart session", async () => {
  const state = fixture({ size: 22, partSize: 4 });
  const client = createClient("https://upload.test");
  const file = new File([new Uint8Array(22)], "blob.bin");
  const controller = new AbortController();
  const uploading = client.upload(file, { signal: controller.signal });
  while (state.inflight < 4) await tick();
  controller.abort();
  await assert.rejects(uploading, error => error.name === "AbortError");
  await tick();
  assert.equal(state.deletes, 1, "user cancellation must abort the multipart session");
  assert.equal(state.completeBody, null);
});

test("empty files skip the pool and complete directly", async () => {
  const state = fixture({ size: 0, partSize: 4 });
  const client = createClient("https://upload.test");
  const file = new File([], "empty.bin");
  const result = await client.upload(file);
  assert.equal(result.id, "file-1");
  assert.equal(state.partPuts, 0);
  assert.deepEqual(state.completeBody.parts, []);
});
