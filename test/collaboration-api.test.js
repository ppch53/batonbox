import test from "node:test";
import assert from "node:assert/strict";
import { createClient } from "../public/client.js";
import { createCollaborationApi } from "../public/collaboration-api.js";
import worker, { signValue, PART_BYTES } from "../src/worker.js";
import { mcp } from "../src/mcp.js";
import { MemoryR2 } from "./memory-r2.js";
import { SqliteD1 } from "./sqlite-d1.js";

// Exercise the shipped browser adapter and client against the real Worker/SQL,
// not a second implementation of the REST contract. No network or real accounts.
async function fixture(t) {
  const origin = "https://collab.example.test";
  const env = {
    FILES: new MemoryR2(),
    DB: new SqliteD1(),
    SESSION_SECRET: "isolated-browser-adapter-session-secret-123456",
    GOOGLE_CLIENT_ID: "local",
    GOOGLE_CLIENT_SECRET: "local",
    ALLOWED_EMAILS: "qa@example.test",
    ASSETS: { fetch: async request => new Response(new URL(request.url).pathname) },
  };
  const signed = await signValue(
    {
      purpose: "session",
      exp: Date.now() + 600000,
      user: { sub: "browser-qa", name: "网页账号", email: "qa@example.test" },
    },
    env,
  );
  let cookie = "__Host-r2links_session=" + signed;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init = {}) => {
    const url = new URL(input, origin);
    assert.equal(url.origin, origin, "no third-party requests");
    const headers = new Headers(init.headers);
    if (cookie) headers.set("cookie", cookie);
    if (!["GET", "HEAD"].includes(init.method || "GET"))
      headers.set("origin", origin);
    requests.push({
      url,
      method: init.method || "GET",
      credentials: init.credentials,
    });
    const response = await worker.fetch(
      new Request(url, { ...init, headers }),
      env,
    );
    if (
      url.pathname === "/api/session" &&
      init.method === "DELETE" &&
      response.ok
    )
      cookie = "";
    return response;
  });
  const client = createClient(origin),
    api = createCollaborationApi(client);
  const agent = async (folder, name, args = {}) => {
    const response = await mcp(
      new Request(origin + "/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
      env,
      {
        auth: {
          scope: ["files:read", "files:write", "collab:read", "collab:write"],
        },
        props: {
          email: "qa@example.test",
          folder,
          agent: "qa-agent",
          agentName: "测试助手",
        },
      },
    );
    const result = (await response.json()).result;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return result.structuredContent;
  };
  return { api, client, env, origin, requests, agent };
}

test("real session, exact group login URL and both collaboration routes", async (t) => {
  const { api, origin } = await fixture(t);
  const folder = " /周报 / 一组/ ";
  const login = new URL(api.login(folder), origin);
  assert.equal(login.searchParams.get("folder"), folder);
  assert.equal(login.searchParams.get("view"), "collaboration");
  assert.equal((await api.session()).data.user.sub, "browser-qa");
  const alias = await fetch(
    origin + "/collaboration?" + new URLSearchParams({ folder }),
  );
  // Cloudflare assets owns HTML canonicalization: /collaboration.html ->
  // /collaboration. The Worker must not redirect the clean URL back to .html.
  assert.equal(alias.status, 200);
  assert.equal(await alias.text(), '/collaboration');
  const html = await fetch(origin + '/collaboration.html');
  assert.equal(html.status, 200);
  assert.equal(await html.text(), '/collaboration.html');
  await api.logout();
  assert.equal((await api.session()).data.authenticated, false);
  await assert.rejects(api.listHandoffs(folder), { status: 401 });
});

test("browser and MCP share handoffs, guarded reassignment, result ownership and group isolation", async (t) => {
  const { api, agent } = await fixture(t),
    folder = " /周报/ ";
  const file = (await api.upload(folder, new File(["result"], "结果.txt")))
    .data;
  const handoff = await agent(folder, "create_handoff", {
    instruction: "处理输入",
    inputFileIds: [file.id],
  });
  assert.equal((await api.listHandoffs(folder)).data.items[0].id, handoff.id);
  await agent(folder, "claim_handoff", { id: handoff.id });
  await assert.rejects(api.claim(handoff.id, folder), { status: 409 });
  const claimed = (await api.getHandoff(handoff.id, folder)).data;
  assert.equal(claimed.claimedBy.id, "agent:qa-agent");
  await assert.rejects(api.complete(handoff.id, folder, [file.id]), {
    status: 403,
  });
  await assert.rejects(api.returnHandoff(handoff.id, folder, "agent:stale"), {
    status: 409,
  });
  await api.returnHandoff(handoff.id, folder, claimed.claimedBy.id);
  await api.claim(handoff.id, folder);
  await api.complete(handoff.id, folder, [file.id]);
  const completed = await agent(folder, "get_handoff", { id: handoff.id });
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.resultFileIds, [file.id]);
  assert.deepEqual((await api.listHandoffs(folder.trim())).data.items, []);
  assert.equal((await api.getFile(file.id, folder.trim())).data, null);
  assert.equal((await api.getFile(file.id, folder)).data.downloads, 0);
});

test("real clipboard version errors preserve the caller draft and clearing increments the revision", async (t) => {
  const { api, agent } = await fixture(t),
    folder = "文本";
  const draft = "中文草稿🙂";
  const initial = (await api.getClipboard(folder)).data;
  await agent(folder, "set_clipboard", {
    text: "Agent 新版本",
    version: initial.version,
  });
  await assert.rejects(api.saveClipboard(folder, draft, initial.version), {
    status: 409,
  });
  const current = (await api.getClipboard(folder)).data;
  assert.equal(current.text, "Agent 新版本");
  const saved = (await api.saveClipboard(folder, draft, current.version)).data;
  assert.equal((await agent(folder, "get_clipboard")).text, draft);
  const cleared = (await api.saveClipboard(folder, "", saved.version)).data;
  assert.equal(cleared.text, "");
  assert.equal(cleared.version, saved.version + 1);
  assert.equal((await api.getClipboard("")).data.version, 0);
});

test("opaque handoff and file cursors page through the real API without leaking groups", async (t) => {
  const { api } = await fixture(t),
    folder = "分页";
  for (let i = 0; i < 21; i++) await api.createHandoff(folder, "任务 " + i);
  await api.createHandoff(folder + " ", "另一个分组");
  const first = (await api.listHandoffs(folder)).data;
  assert.equal(first.items.length, 20);
  assert.equal(typeof first.nextCursor, "string");
  const second = (await api.listHandoffs(folder, "", first.nextCursor)).data;
  assert.equal(second.items.length, 1);
  assert.equal(second.nextCursor, null);
  assert.equal(
    new Set([...first.items, ...second.items].map((h) => h.id)).size,
    21,
  );
  assert.deepEqual((await api.listHandoffs(folder, "claimed")).data.items, []);
  for (let i = 0; i < 51; i++)
    await api.upload(folder, new File([], "空文件-" + i));
  const files = (await api.listFiles(folder)).data;
  assert.equal(files.items.length, 50);
  assert.equal(
    (await api.listFiles(folder, files.nextCursor)).data.items.length,
    1,
  );
});

test("browser multipart upload returns exact bytes; metadata never consumes the final download", async (t) => {
  const { api, requests } = await fixture(t),
    folder = "分块";
  const bytes = new Uint8Array(PART_BYTES + 7).fill(123),
    progress = [];
  const file = (
    await api.upload(folder, new File([bytes], "binary.bin"), {
      ttlSeconds: null,
      maxDownloads: 1,
      onProgress: (p) => progress.push(p.loaded),
    })
  ).data;
  assert.equal(
    requests.filter((r) => /\/parts\//.test(r.url.pathname)).length,
    2,
  );
  assert.equal(progress.length, 3);
  assert.deepEqual([progress[0], progress[2]], [0, bytes.length]);
  assert.ok([PART_BYTES, 7].includes(progress[1]));
  await api.getFile(file.id, folder);
  await api.listFiles(folder);
  assert.equal(
    requests.filter((r) => r.url.pathname.startsWith("/d/")).length,
    0,
  );
  const download = await fetch(file.url);
  assert.equal(download.status, 200);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
  const exhausted = (await api.getFile(file.id, folder)).data;
  assert.equal(exhausted.remainingDownloads, 0);
  assert.equal(exhausted.status, "exhausted");
  assert.equal((await fetch(file.url)).status, 410);
  assert.ok(
    requests
      .filter((r) => r.url.pathname.startsWith("/api/"))
      .every((r) => r.credentials === "same-origin"),
  );
});

test("browser validation blocks invalid text and duplicate/empty result selections before network writes", async (t) => {
  const { api, requests } = await fixture(t);
  const before = requests.length;
  for (const call of [
    () => api.createHandoff("", " "),
    () => api.createHandoff("", "🙂".repeat(16385)),
    () => api.createHandoff("", "x", ["id", "id"]),
    () => api.updateHandoff("id", "", { expectedRevision: 0, instruction: "x" }),
    () => api.updateHandoff("id", "", { expectedRevision: 1, instruction: "🙂".repeat(16385) }),
    () => api.complete("id", "", []),
    () => api.saveClipboard("", "汉".repeat(21846), 0),
  ]) {
    assert.throws(call);
  }
  assert.equal(requests.length, before);
});

test("multi-model MCP edits, browser revision history, finalize, auto-clear claim, and write-only redaction", async (t) => {
  const { api, agent, env, origin } = await fixture(t),
    folder = "评审";
  const output = (await api.upload(folder, new File(["done"], "done.md"))).data;

  // 1. Gemini creates v1 via MCP
  const v1 = await agent(folder, "create_handoff", {
    instruction: "计算结果：1+1=3。",
    authorLabel: "Gemini",
  });
  assert.equal(v1.revision, 1);
  assert.equal(v1.hasAnnotations, false);

  // 2. Codex annotates & fixes v1 -> v2 via MCP Plan B edits
  const v2 = await agent(folder, "update_handoff", {
    id: v1.id,
    expectedRevision: 1,
    authorLabel: "Codex",
    summary: "第 1 行算术错误，已修正为 1+1=2。",
    edits: [{ find: "1+1=3", replace: "1+1=2", comment: "算错了" }],
  });
  assert.equal(v2.revision, 2);
  assert.equal(v2.hasAnnotations, true);
  assert.equal(v2.instruction, "计算结果：1+1=2。");

  // Browser sees yellow annotation indicator in list, full baseInstruction in detail, and v1/v2 in revisions
  const listed = (await api.listHandoffs(folder)).data.items[0];
  assert.equal(listed.hasAnnotations, true);
  assert.equal(listed.revision, 2);
  const detail = (await api.getHandoff(v1.id, folder)).data;
  assert.equal(detail.annotation.baseInstruction, "计算结果：1+1=3。");
  const revs = (await api.listHandoffRevisions(v1.id, folder)).data.items;
  assert.deepEqual(revs.map((r) => r.revision), [2, 1]);

  // 3. Browser finalizes v2 -> stays v2, removes yellow annotation
  const formal = (await api.finalizeHandoff(v1.id, folder, 2)).data;
  assert.equal(formal.revision, 2);
  assert.equal(formal.hasAnnotations, false);
  assert.equal(formal.annotation, null);

  // 4. Write-only MCP client updates v2 -> v3 and receives redacted response without body text
  const writeOnlyRes = await mcp(
    new Request(origin + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "update_handoff",
          arguments: {
            id: v1.id,
            expectedRevision: 2,
            summary: "Claude 复核补充建议",
            edits: [{ find: "1+1=2", comment: "已确认正确" }],
          },
        },
      }),
    }),
    env,
    {
      auth: { scope: ["collab:write"] },
      props: { email: "qa@example.test", folder, agent: "write-only", agentName: "Claude" },
    },
  );
  const redacted = (await writeOnlyRes.json()).result.structuredContent;
  assert.equal(redacted.revision, 3);
  assert.equal(redacted.hasAnnotations, true);
  assert.equal(redacted.instruction, undefined);
  assert.equal(redacted.annotation, undefined);

  // 5. Claiming v3 automatically removes annotation and delivers formal v3
  const claimed = await agent(folder, "claim_handoff", { id: v1.id });
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.revision, 3);
  assert.equal(claimed.hasAnnotations, false);
  assert.equal(claimed.annotation, null);
  assert.equal(claimed.instruction, "计算结果：1+1=2。");

  // 6. Completing schedules 7-day deadline on revisions
  await agent(folder, "complete_handoff", { id: v1.id, resultFileIds: [output.id] });
  const mcpRevs = await agent(folder, "list_handoff_revisions", { id: v1.id });
  assert.equal(mcpRevs.items.length, 3);
  assert.ok(mcpRevs.items.every((r) => typeof r.deadline === "number"));
});

test("browser adapter enforces the 600-byte summary cap and sends instruction verbatim", async (t) => {
  const { api, requests } = await fixture(t),
    folder = "逐字";
  const before = requests.length;
  assert.throws(
    () => api.updateHandoff("id", folder, { expectedRevision: 1, summary: "中".repeat(200) + "a" }),
    { status: 400, code: "INVALID_SUMMARY" },
  );
  assert.equal(requests.length, before);

  // Leading/trailing whitespace is submitted verbatim for create and update
  const padded = "  标题行\n\n末行  ";
  const { id, revision } = (await api.createHandoff(folder, padded)).data;
  assert.equal((await api.getHandoff(id, folder)).data.instruction, padded);
  const restored = "  重写\n\n";
  const v2 = (await api.updateHandoff(id, folder, {
    expectedRevision: revision,
    instruction: restored,
    summary: "中".repeat(200),
  })).data;
  assert.equal(v2.instruction, restored);
  assert.equal((await api.getHandoff(id, folder)).data.instruction, restored);

  // Stale expectedRevision reports the conflict code
  await assert.rejects(
    api.updateHandoff(id, folder, { expectedRevision: 1, instruction: "再改" }),
    { status: 409, code: "REVISION_CONFLICT" },
  );
  assert.throws(() => api.createHandoff(folder, " \t\n"), { code: "INVALID_INSTRUCTION" });
});

test("cancelling a browser multipart upload aborts the server task without publishing a file", async (t) => {
  const { api, requests } = await fixture(t),
    controller = new AbortController();
  await assert.rejects(
    api.upload(
      "取消",
      new File([new Uint8Array(PART_BYTES + 1)], "cancel.bin"),
      {
        signal: controller.signal,
        onProgress: (p) => {
          if (p.loaded > 0) controller.abort();
        },
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(
    requests.filter(
      (r) =>
        r.method === "DELETE" && r.url.pathname.startsWith("/api/uploads/"),
    ).length,
    1,
  );
  assert.deepEqual((await api.listFiles("取消")).data.items, []);
});
