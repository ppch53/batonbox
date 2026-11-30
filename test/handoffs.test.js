import assert from "node:assert/strict";
import test from "node:test";
import { SqliteD1 } from "./sqlite-d1.js";
import { META, ROOT, writeRecord } from "../src/records.js";
import {
  createHandoff, getHandoff, listHandoffs, updateHandoff, finalizeHandoff,
  listHandoffRevisions, claimHandoff, returnHandoff, completeHandoff, cleanupHandoffRevisions,
} from "../src/handoffs.js";

const first = { id: "agent:1", label: "分析" };
const second = { id: "agent:2", label: "分析" };
const owner = { id: "user:1", label: "测试账号" };
const instruction = "统计本周订单，生成 CSV。";

async function addFile(env, folder, state = "ready") {
  const id = "0000000000-" + crypto.randomUUID().replaceAll("-", "");
  await writeRecord(env, META + id, { id, folder, state });
  return id;
}

test("only one agent claims a handoff; ownership, return and result retries are enforced", async () => {
  const env = { DB: new SqliteD1() }, folder = "交接/测试";
  const source = await addFile(env, folder), output = await addFile(env, folder);
  const draft = await createHandoff(env, folder, owner, { instruction, inputFileIds: [source] });
  const { id } = draft;
  assert.equal(draft.status, "pending");
  assert.equal(draft.revision, 1);
  assert.equal(draft.hasAnnotations, false);
  assert.deepEqual(draft.inputFileIds, [source]);
  const actors = [first, second];
  const attempts = await Promise.allSettled(actors.map(actor => claimHandoff(env, folder, actor, id)));
  assert.equal(attempts.filter(a => a.status === "fulfilled").length, 1);
  assert.equal(attempts.find(a => a.status === "rejected").reason.status, 409);
  const winner = actors[attempts.findIndex(a => a.status === "fulfilled")];
  const other = actors.find(a => a.id !== winner.id);
  const claimed = await getHandoff(env, folder, id);
  assert.deepEqual(await claimHandoff(env, folder, winner, id), claimed);
  await assert.rejects(returnHandoff(env, folder, other, id), { status:403 });
  await assert.rejects(completeHandoff(env, folder, other, id, {resultFileIds:[output]}), {status:403});
  await assert.rejects(completeHandoff(env, folder, owner, id, {resultFileIds:[output]}), {status:403});
  const returned = await returnHandoff(env, folder, owner, id, {allowReassign:true});
  assert.equal(returned.status, "pending");
  assert.equal(returned.claimedBy, null);
  assert.deepEqual(await returnHandoff(env, folder, winner, id), returned);
  await claimHandoff(env, folder, other, id);
  await assert.rejects(returnHandoff(env, folder, owner, id, {allowReassign:true, expectedClaimant:winner.id}), {status:409});
  assert.deepEqual((await getHandoff(env, folder, id)).claimedBy, other);
  await returnHandoff(env, folder, other, id);
  await claimHandoff(env, folder, other, id);
  const result = {resultFileIds:[output]};
  const completed = await completeHandoff(env, folder, other, id, result);
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.resultFileIds, [output]);
  assert.deepEqual(completed.claimedBy, other);
  assert.deepEqual(await completeHandoff(env, folder, other, id, result), completed);
  await assert.rejects(completeHandoff(env, folder, other, id, {resultFileIds:[source]}), {status:409});
  await assert.rejects(claimHandoff(env, folder, winner, id), {status:409});
  await assert.rejects(returnHandoff(env, folder, other, id), {status:409});
});

test("handoffs isolate groups including ungrouped files and validate attachment links at write time", async () => {
  const env = { DB: new SqliteD1() };
  const input = await addFile(env, undefined), wrong = await addFile(env, "b"), deleting = await addFile(env, "", "deleting");
  for (const id of [wrong, deleting]) {
    await assert.rejects(createHandoff(env, "", owner, {instruction, inputFileIds:[input, id]}), {code:"ATTACHMENT_UNAVAILABLE"});
  }
  assert.equal((await listHandoffs(env, "")).items.length, 0);
  const { id } = await createHandoff(env, "", owner, {instruction, inputFileIds:[input]});
  await assert.rejects(getHandoff(env, "b", id), {status:404});
  await assert.rejects(listHandoffRevisions(env, "b", id), {status:404});
  await assert.rejects(claimHandoff(env, "b", first, id), {status:404});
  assert.deepEqual((await listHandoffs(env, "b")).items, []);
  await claimHandoff(env, "", first, id);
  for (const result of [wrong, deleting]) {
    await assert.rejects(completeHandoff(env, "", first, id, {resultFileIds:[result]}), {code:"ATTACHMENT_UNAVAILABLE"});
  }
  assert.equal((await getHandoff(env, "", id)).status,"claimed");
  for (const badIds of [null, {}, [input, input], [42], ["x"], Array(21).fill(input)]) {
    await assert.rejects(createHandoff(env, "", owner, {instruction, inputFileIds:badIds}), {status:400});
  }
  await assert.rejects(createHandoff(env, "", owner, {instruction:"  "}), {status:400});
  // Long plans up to 64 KiB are allowed; exceeding 64 KiB is rejected.
  const longPlan = await createHandoff(env, "", owner, { instruction: "汉".repeat(2000) });
  assert.equal(longPlan.revision, 1);
  await assert.rejects(createHandoff(env, "", owner, {instruction:"汉".repeat(21846)}), {status:400});
  await assert.rejects(completeHandoff(env, "", first, id, {resultFileIds:[]}), {status:400});
});

test("handoff page cursors return stable disjoint groups and support status filters", async () => {
  const env = {DB:new SqliteD1()}, folder = 'a/"b"';
  const records = await Promise.all(Array.from({length:4}, () => createHandoff(env, folder, owner, {instruction})));
  await createHandoff(env, 'a/"b"/child', owner, {instruction});
  await claimHandoff(env, folder, second, records[0].id);
  const page = await listHandoffs(env, folder, {status:"pending", limit:2});
  const next = await listHandoffs(env, folder, {status:"pending", limit:2, cursor:page.nextCursor});
  assert.equal(page.items.length,2);
  assert.equal(next.items.length,1);
  assert.equal(next.nextCursor,null);
  assert.deepEqual(new Set([...page.items, ...next.items].map(item => item.id)), new Set(records.slice(1).map(item => item.id)));
  const claimed = await listHandoffs(env, folder, {status:"claimed"});
  assert.equal(claimed.items[0].id,records[0].id);
  for (const options of [{limit:101}, {cursor:"bad"}, {status:"unknown"}]) {
    await assert.rejects(listHandoffs(env, folder, options), {status:400});
  }
});

test("Plan B edits produce zero-hallucination revisions, preserve history, and auto-clear on finalize or claim", async () => {
  const env = { DB: new SqliteD1() }, folder = "plan";
  const v1 = await createHandoff(env, folder, first, {
    instruction: "步骤一：1+1=3。\n步骤二：保留冗余步骤。\n步骤三：确认范围。",
    authorLabel: "Gemini",
  });
  assert.equal(v1.revision, 1);
  assert.equal(v1.hasAnnotations, false);
  assert.equal(v1.createdBy.label, "Gemini");

  // Codex submits partial edits (replace, delete, pure inline comment) + summary -> v2 (annotated).
  const v2 = await updateHandoff(env, folder, second, v1.id, {
    expectedRevision: 1,
    authorLabel: "Codex",
    summary: "修正 1 处算术错误，删除冗余步骤，并在步骤三添加确认提醒。",
    edits: [
      { find: "1+1=3", replace: "1+1=2", comment: "加法算错了" },
      { find: "\n步骤二：保留冗余步骤。", replace: "", comment: "不需要" },
      { find: "确认范围。", comment: "上线前再核对一次" },
    ],
  });
  assert.equal(v2.status, "pending");
  assert.equal(v2.revision, 2);
  assert.equal(v2.hasAnnotations, true);
  assert.equal(v2.updatedBy.label, "Codex");
  assert.equal(v2.instruction, "步骤一：1+1=2。\n步骤三：确认范围。");
  assert.equal(v2.annotation.mode, "edits");
  assert.equal(v2.annotation.baseInstruction, v1.instruction);
  assert.equal(v2.annotation.edits.length, 3);

  const fetched = await getHandoff(env, folder, v1.id);
  assert.deepEqual(fetched, v2);

  // List exposes lightweight hasAnnotations and annotationSummary without heavy edits array.
  const listed = (await listHandoffs(env, folder)).items[0];
  assert.equal(listed.revision, 2);
  assert.equal(listed.hasAnnotations, true);
  assert.equal(listed.annotationSummary, v2.annotation.summary);
  assert.equal(listed.annotation, undefined);

  // Explicit finalize removes yellow annotation while preserving revision 2 and history.
  const finalized = await finalizeHandoff(env, folder, owner, v1.id, { expectedRevision: 2 });
  assert.equal(finalized.status, "pending");
  assert.equal(finalized.revision, 2);
  assert.equal(finalized.hasAnnotations, false);
  assert.equal(finalized.annotation, null);
  assert.equal(finalized.instruction, "步骤一：1+1=2。\n步骤三：确认范围。");
  // Idempotent finalize
  assert.deepEqual(await finalizeHandoff(env, folder, owner, v1.id, { expectedRevision: 2 }), finalized);

  // History still preserves both v2 (with Codex's edits + baseInstruction) and v1.
  const revsAfterFinalize = await listHandoffRevisions(env, folder, v1.id);
  assert.equal(revsAfterFinalize.items.length, 2);
  assert.equal(revsAfterFinalize.items[0].revision, 2);
  assert.equal(revsAfterFinalize.items[0].annotation.edits.length, 3);
  assert.equal(revsAfterFinalize.items[0].annotation.baseInstruction, v1.instruction);
  assert.equal(revsAfterFinalize.items[1].revision, 1);

  // Comment-only update -> v3 (annotated, body untouched), then claim automatically clears annotation!
  const v3 = await updateHandoff(env, folder, second, v1.id, {
    expectedRevision: 2,
    summary: "小提醒：执行时顺便跑一下检查。",
  });
  assert.equal(v3.revision, 3);
  assert.equal(v3.hasAnnotations, true);
  assert.equal(v3.annotation.mode, "comment");
  assert.equal(v3.instruction, finalized.instruction);

  const claimed = await claimHandoff(env, folder, first, v1.id);
  assert.equal(claimed.status, "claimed");
  assert.equal(claimed.revision, 3);
  assert.equal(claimed.hasAnnotations, false);
  assert.equal(claimed.annotation, null);
  assert.equal(claimed.instruction, "步骤一：1+1=2。\n步骤三：确认范围。");

  // Locked while claimed
  await assert.rejects(
    updateHandoff(env, folder, owner, v1.id, { expectedRevision: 3, summary: "不应允许" }),
    { code: "HANDOFF_NOT_PENDING" },
  );
  await assert.rejects(
    finalizeHandoff(env, folder, owner, v1.id, { expectedRevision: 3 }),
    { code: "HANDOFF_NOT_PENDING" },
  );

  // Return to pending unlocks editing again (full rewrite without summary -> clean formal v4).
  await returnHandoff(env, folder, first, v1.id);
  const v4 = await updateHandoff(env, folder, owner, v1.id, {
    expectedRevision: 3,
    instruction: "全新重构的简洁方案。",
  });
  assert.equal(v4.revision, 4);
  assert.equal(v4.hasAnnotations, false);
  assert.equal(v4.annotation, null);
  assert.equal(v4.instruction, "全新重构的简洁方案。");
});

test("edit matching rejects missing, ambiguous, overlapping, or conflicting updates cleanly", async () => {
  const env = { DB: new SqliteD1() }, folder = "guard";
  const v1 = await createHandoff(env, folder, owner, {
    instruction: "重复词 重复词 唯一词 ABCDEF",
  });
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, { expectedRevision: 1, edits: [{ find: "不存在", replace: "x" }] }),
    { code: "EDIT_TARGET_NOT_FOUND" },
  );
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, { expectedRevision: 1, edits: [{ find: "重复词", replace: "x" }] }),
    { code: "EDIT_TARGET_AMBIGUOUS" },
  );
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, {
      expectedRevision: 1,
      edits: [
        { find: "ABCD", replace: "1" },
        { find: "CDEF", replace: "2" },
      ],
    }),
    { code: "EDIT_TARGETS_OVERLAP" },
  );
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, {
      expectedRevision: 1,
      instruction: "重写",
      edits: [{ find: "唯一词", replace: "新词" }],
    }),
    { code: "INVALID_UPDATE" },
  );
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, { expectedRevision: 1, edits: [{ find: "唯一词" }] }),
    { code: "INVALID_EDITS" },
  );
  await assert.rejects(
    updateHandoff(env, folder, first, v1.id, { expectedRevision: 1, edits: [{ find: "唯一词", replace: "x", extra: "bad" }] }),
    { code: "INVALID_EDITS" },
  );

  // Optimistic locking under concurrent updates
  const race = await Promise.allSettled([
    updateHandoff(env, folder, first, v1.id, { expectedRevision: 1, summary: "A 意见" }),
    updateHandoff(env, folder, second, v1.id, { expectedRevision: 1, summary: "B 意见" }),
  ]);
  assert.equal(race.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(race.find(r => r.status === "rejected").reason.code, "REVISION_CONFLICT");
});

test("revision history caps at 20 snapshots, expires 7 days after completion, and handles legacy handoffs", async () => {
  const env = { DB: new SqliteD1(), HANDOFF_HISTORY_RETENTION_SECONDS: "604800" }, folder = "lifecycle";
  const output = await addFile(env, folder);

  // Simulate a legacy handoff stored before revisions existed (no revision field, no 000001 snapshot).
  const legacyId = String(Date.now()).padStart(13, "0") + "-" + crypto.randomUUID().replaceAll("-", "");
  const legacyKey = ROOT + "handoffs/" + JSON.stringify(folder) + "/" + legacyId;
  await writeRecord(env, legacyKey, {
    id: legacyId, folder, instruction: "旧版初稿", inputFileIds: [], resultFileIds: [],
    status: "pending", createdBy: owner, claimedBy: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  const readLegacy = await getHandoff(env, folder, legacyId);
  assert.equal(readLegacy.revision, 1);
  assert.equal(readLegacy.hasAnnotations, false);
  const upgraded = await updateHandoff(env, folder, first, legacyId, {
    expectedRevision: 1,
    edits: [{ find: "旧版初稿", replace: "升级新版", comment: "兼容旧数据" }],
  });
  assert.equal(upgraded.revision, 2);
  assert.equal(upgraded.annotation.baseInstruction, "旧版初稿");
  assert.deepEqual((await listHandoffRevisions(env, folder, legacyId)).items.map(r => r.revision), [2, 1]);

  // Create a second handoff that undergoes 22 revisions (cap should keep latest 20: v4..v23)
  let h = await createHandoff(env, folder, owner, { instruction: "版本 1" });
  for (let i = 2; i <= 23; i++) {
    h = await updateHandoff(env, folder, owner, h.id, { expectedRevision: i - 1, instruction: "版本 " + i });
  }
  const capped = await listHandoffRevisions(env, folder, h.id);
  assert.equal(capped.items.length, 20);
  assert.equal(capped.items[0].revision, 23);
  assert.equal(capped.items.at(-1).revision, 4);
  assert.ok(capped.items.every(item => item.deadline === null));

  // Complete h -> snapshots get deadline = now + 7 days; pending legacyId snapshots stay null!
  await claimHandoff(env, folder, first, h.id);
  await completeHandoff(env, folder, first, h.id, { resultFileIds: [output] });
  const scheduled = await listHandoffRevisions(env, folder, h.id);
  const deadline = scheduled.items[0].deadline;
  assert.ok(Number.isFinite(deadline) && deadline > Date.now() + 6 * 86400 * 1000);

  // Before deadline: cleanup deletes nothing
  assert.equal(await cleanupHandoffRevisions(env, deadline - 1000), 0);
  assert.equal((await listHandoffRevisions(env, folder, h.id)).items.length, 20);

  // After deadline: cleanup removes all 20 snapshots of completed h, keeps main completed handoff & pending legacyId snapshots
  assert.equal(await cleanupHandoffRevisions(env, deadline + 1), 20);
  assert.equal((await listHandoffRevisions(env, folder, h.id)).items.length, 0);
  assert.equal((await getHandoff(env, folder, h.id)).status, "completed");
  assert.equal((await listHandoffRevisions(env, folder, legacyId)).items.length, 2);
});

test("before/after/append/replaceAll compose with find edits on the same base text", async () => {
  const env = { DB: new SqliteD1() }, folder = "actions";
  const fresh = () => createHandoff(env, folder, owner, { instruction: "ABC" });

  // Insert-before and replace commute regardless of submission order
  let h = await fresh();
  let r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ before: "B", insert: "X" }, { find: "B", replace: "Y" }] });
  assert.equal(r.instruction, "AXYC");
  assert.equal(r.annotation.edits[0].kind, "insert");
  assert.equal(r.annotation.edits[0].find, "");
  assert.equal(r.annotation.edits[0].start, r.annotation.edits[0].end);
  h = await fresh();
  r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ find: "B", replace: "Y" }, { before: "B", insert: "X" }] });
  assert.equal(r.instruction, "AXYC");

  // Same-point inserts keep submission order; insert at a replacement's end; adjacent replacements
  h = await fresh();
  r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [
      { after: "A", insert: "1" },
      { after: "A", insert: "2" },
      { find: "B", replace: "" },
      { after: "B", insert: "3" },
    ] });
  assert.equal(r.instruction, "A123C");
  h = await fresh();
  r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ find: "A", replace: "x" }, { find: "B", replace: "y" }] });
  assert.equal(r.instruction, "xyC");

  // replaceAll keeps the full old body in the edit record and combines with edge inserts
  h = await fresh();
  r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ append: "T" }, { replaceAll: "Z" }, { before: "A", insert: "H" }] });
  assert.equal(r.instruction, "HZT");
  const all = r.annotation.edits.find(e => e.kind === "replaceAll");
  assert.equal(all.start, 0);
  assert.equal(all.end, 3);
  assert.equal(all.find, "ABC");
  assert.equal(all.replace, "Z");
  h = await fresh();
  await assert.rejects(
    updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
      edits: [{ replaceAll: "Z" }, { find: "B", replace: "y" }] }),
    { code: "EDIT_TARGETS_OVERLAP" },
  );

  // Emoji before the anchor still produces correct UTF-16 offsets
  h = await createHandoff(env, folder, owner, { instruction: "😀BC" });
  r = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ before: "B", insert: "X" }] });
  assert.equal(r.instruction, "😀XBC");
  assert.equal(r.annotation.edits[0].start, 2);
});

test("invalid or overlapping edit batches are rejected without touching revision or body", async () => {
  const env = { DB: new SqliteD1() }, folder = "edit-guards";
  const h = await createHandoff(env, folder, owner, { instruction: "ABBC" });
  const cases = [
    [{ before: "BB", insert: "x" }, { find: "AB", replace: "z" }],       // insert inside a replacement
    [{ before: "不存在", insert: "x" }],                                  // EDIT_TARGET_NOT_FOUND
    [{ after: "B", insert: "x" }],                                       // EDIT_TARGET_AMBIGUOUS
    [{ find: "C", replace: "x", after: "B" }],                           // two action keys
    [{ insert: "x" }],                                                   // no action key
    [{ before: "B" }],                                                   // insert required
    [{ after: "B", insert: "x", replace: "y" }],                         // replace only with find
    [{ find: "B", replace: "x", insert: "y" }],                          // insert only with before/after
    [{ after: "B", insert: "" }],                                        // empty insert
    [{ append: "" }],                                                    // empty append
    [{ replaceAll: 42 }],                                                // non-string replaceAll
    [{ append: 42 }],                                                    // non-string append
  ];
  const expected = [
    "EDIT_TARGETS_OVERLAP", "EDIT_TARGET_NOT_FOUND", "EDIT_TARGET_AMBIGUOUS",
    ...Array(9).fill("INVALID_EDITS"),
  ];
  for (let i = 0; i < cases.length; i++) {
    await assert.rejects(
      updateHandoff(env, folder, first, h.id, { expectedRevision: 1, edits: cases[i] }),
      { code: expected[i] },
    );
    const current = await getHandoff(env, folder, h.id);
    assert.equal(current.revision, 1);
    assert.equal(current.instruction, "ABBC");
  }
});

test("summary-only confirmation survives finalize, and edits without summary or comment stay unannotated", async () => {
  const env = { DB: new SqliteD1() }, folder = "confirm";
  const v1 = await createHandoff(env, folder, first, { instruction: "方案已定稿内容" });
  const v2 = await updateHandoff(env, folder, second, v1.id, {
    expectedRevision: 1,
    summary: "已复核，方案无异议",
  });
  assert.equal(v2.revision, 2);
  assert.equal(v2.hasAnnotations, true);
  assert.equal(v2.annotation.mode, "comment");
  assert.equal(v2.instruction, v1.instruction);
  const finalized = await finalizeHandoff(env, folder, owner, v1.id, { expectedRevision: 2 });
  assert.equal(finalized.revision, 2);
  assert.equal(finalized.hasAnnotations, false);
  assert.equal(finalized.annotation, null);
  assert.equal(finalized.instruction, v1.instruction);
  const revs = await listHandoffRevisions(env, folder, v1.id);
  assert.equal(revs.items[0].annotation.summary, "已复核，方案无异议");

  // Edits without summary and without comment still produce an annotated revision
  const v3 = await updateHandoff(env, folder, second, v1.id, {
    expectedRevision: 2,
    edits: [{ append: "\n补一行" }],
  });
  assert.equal(v3.revision, 3);
  assert.equal(v3.annotation.mode, "edits");
  assert.equal(v3.annotation.summary, null);
  assert.equal(v3.instruction, "方案已定稿内容\n补一行");
});

test("instruction is stored verbatim, including trailing and leading whitespace", async () => {
  const env = { DB: new SqliteD1() }, folder = "verbatim";
  const padded = "  首行缩进\n末行内容\n\n";
  const h = await createHandoff(env, folder, owner, { instruction: padded });
  assert.equal(h.instruction, padded);
  assert.equal((await getHandoff(env, folder, h.id)).instruction, padded);

  // Whitespace-only insert and append are legal and preserved byte for byte
  const v2 = await updateHandoff(env, folder, first, h.id, { expectedRevision: 1,
    edits: [{ append: "  " }, { after: "首行", insert: "\n" }] });
  assert.equal(v2.instruction, "  首行\n缩进\n末行内容\n\n  ");
  assert.equal((await getHandoff(env, folder, h.id)).instruction, v2.instruction);

  // Restoring an earlier revision verbatim through the instruction field
  const restored = await updateHandoff(env, folder, owner, h.id, {
    expectedRevision: 2,
    instruction: padded,
  });
  assert.equal(restored.instruction, padded);
  assert.equal((await getHandoff(env, folder, h.id)).instruction, padded);

  // Content that trims to nothing is still rejected
  await assert.rejects(createHandoff(env, folder, owner, { instruction: " \n " }), { code: "INVALID_INSTRUCTION" });
  await assert.rejects(
    updateHandoff(env, folder, owner, h.id, { expectedRevision: 3, edits: [{ replaceAll: " " }] }),
    { code: "INVALID_INSTRUCTION" },
  );
});

test("summary and comment enforce the 600-byte write limit while stored longer values read back intact", async () => {
  const env = { DB: new SqliteD1() }, folder = "limits";
  let h = await createHandoff(env, folder, owner, { instruction: "正文 ABC" });
  const upd = (input) => updateHandoff(env, folder, first, h.id, { expectedRevision: h.revision, ...input });

  // 600 bytes pass, 601 fail, for both CJK and emoji content
  h = await upd({ summary: "中".repeat(200) });
  await assert.rejects(upd({ summary: "中".repeat(200) + "a" }), { code: "INVALID_SUMMARY" });
  h = await upd({ summary: "😀".repeat(150) });
  await assert.rejects(upd({ summary: "😀".repeat(150) + "a" }), { code: "INVALID_SUMMARY" });
  h = await upd({ edits: [{ find: "ABC", replace: "X", comment: "中".repeat(200) }] });
  await assert.rejects(
    upd({ edits: [{ find: "ABC", replace: "X", comment: "中".repeat(200) + "a" }] }),
    { code: "INVALID_EDITS" },
  );
  await assert.rejects(
    upd({ edits: [{ find: "ABC", replace: "X", comment: "😀".repeat(150) + "a" }] }),
    { code: "INVALID_EDITS" },
  );

  // A record written before the 600-byte cap still reads back untouched
  const longSummary = "旧".repeat(500);
  const legacyId = String(Date.now()).padStart(13, "0") + "-" + crypto.randomUUID().replaceAll("-", "");
  const annotation = { mode: "comment", summary: longSummary, author: owner, createdAt: new Date().toISOString(), baseRevision: 0, edits: [] };
  await writeRecord(env, ROOT + "handoffs/" + JSON.stringify(folder) + "/" + legacyId, {
    id: legacyId, folder, instruction: "旧长说明单", inputFileIds: [], resultFileIds: [],
    status: "pending", revision: 1, annotation, createdBy: owner, updatedBy: owner, claimedBy: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  await writeRecord(env, ROOT + "handoff-revisions/" + JSON.stringify(folder) + "/" + legacyId + "/000001", {
    handoffId: legacyId, folder, revision: 1, instruction: "旧长说明单", inputFileIds: [],
    annotation, author: owner, createdAt: new Date().toISOString(), deadline: null,
  });
  assert.equal((await getHandoff(env, folder, legacyId)).annotation.summary, longSummary);
  const revs = await listHandoffRevisions(env, folder, legacyId);
  assert.equal(revs.items[0].annotation.summary, longSummary);
});


test("pruned base snapshots recover replaceAll base text from the stored edit", async () => {
  const env = { DB: new SqliteD1() }, folder = "prune";
  const base = "原始正文 v1";
  const h0 = await createHandoff(env, folder, owner, { instruction: base });
  let h = await updateHandoff(env, folder, first, h0.id, {
    expectedRevision: 1,
    edits: [{ replaceAll: "全新内容 v2" }],
    summary: "整篇改写",
  });
  for (let i = 0; i < 19; i++) {
    h = await updateHandoff(env, folder, first, h.id, {
      expectedRevision: h.revision,
      summary: `第${i + 3}版确认`,
    });
  }
  assert.equal(h.revision, 21);
  const revs = await listHandoffRevisions(env, folder, h.id);
  assert.equal(revs.items.length, 20);
  assert.ok(!revs.items.some((r) => r.revision === 1));
  const v2 = revs.items.find((r) => r.revision === 2);
  assert.equal(v2.annotation.baseInstruction, base);
  assert.equal(v2.annotation.summary, "整篇改写");

  // A pruned base whose edits contain no replaceAll still has no baseInstruction
  const h2 = await createHandoff(env, folder, owner, { instruction: "另一篇 旧文字" });
  await updateHandoff(env, folder, first, h2.id, {
    expectedRevision: 1,
    edits: [{ find: "旧文字", replace: "新文字" }],
  });
  const rev2Key = ROOT + "handoff-revisions/" + JSON.stringify(folder) + "/" + h2.id + "/000001";
  await env.DB.prepare("DELETE FROM records WHERE key = ?1").bind(rev2Key).run();
  const revs2 = await listHandoffRevisions(env, folder, h2.id);
  const v2b = revs2.items.find((r) => r.revision === 2);
  assert.equal(v2b.annotation.baseInstruction, undefined);

  // getHandoff must also recover the base once the base revision row is gone
  const h3 = await createHandoff(env, folder, owner, { instruction: "基础稿" });
  await updateHandoff(env, folder, first, h3.id, {
    expectedRevision: 1,
    edits: [{ replaceAll: "改后全文" }],
  });
  await env.DB.prepare("DELETE FROM records WHERE key = ?1")
    .bind(ROOT + "handoff-revisions/" + JSON.stringify(folder) + "/" + h3.id + "/000001").run();
  const live = await getHandoff(env, folder, h3.id);
  assert.equal(live.annotation.baseInstruction, "基础稿");
});
