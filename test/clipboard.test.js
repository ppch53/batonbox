import test from 'node:test';
import assert from 'node:assert/strict';
import { getClipboard, setClipboard } from '../src/clipboard.js';
import { SqliteD1 } from './sqlite-d1.js';

test('each folder has an independent plain-text clipboard', async () => {
  const env = { DB: new SqliteD1() };
  const text = '  第一行\n{"task":"review"}\n<script>literal</script>  ';
  assert.deepEqual(await getClipboard(env, ''), {folder:'', text:'', version:0, updatedBy:null, updatedAt:null});
  const saved = await setClipboard(env, 'A/B', { text, version:0 }, '写入者');
  assert.equal(saved.version, 1);
  assert.equal(saved.updatedBy, '写入者');
  assert.ok(Number.isFinite(Date.parse(saved.updatedAt)));
  assert.deepEqual(await getClipboard(env, 'A/B'), saved);
  for (const other of ['', 'A', 'B', 'A/B ', 'a/b']) {
    assert.equal((await getClipboard(env, other)).text, '');
  }
});

test('concurrent inserts and edits have one winner; clearing cannot reset a revision', async () => {
  const env = { DB: new SqliteD1() };
  for (const version of [0, 1]) {
    const writes = await Promise.allSettled(['Alice', 'Bob'].map(actor =>
      setClipboard(env, '', { version, text:actor }, actor)));
    assert.equal(writes.filter(w => w.status === 'fulfilled').length, 1);
    assert.equal(writes.find(w => w.status === 'rejected').reason.status, 409);
  }
  const cleared = await setClipboard(env, '', { version:2, text:'' }, 'Alice');
  assert.equal(cleared.version, 3);
  for (const version of [0, 1, 2]) {
    await assert.rejects(setClipboard(env, '', { version, text:'stale' }, 'Bob'), { status:409 });
  }
  assert.deepEqual(await getClipboard(env, ''), cleared);
});

test('clipboard enforces UTF-8 size and rejects missing or invalid preconditions', async () => {
  const env = { DB: new SqliteD1() };
  const text = '📌'.repeat(16384);
  assert.equal((await setClipboard(env, 'scratch', { text, version:0 }, 'agent')).text, text);
  await assert.rejects(setClipboard(env, 'scratch', { text:text+'a', version:1 }, 'agent'), { status:413 });
  for (const version of [undefined, -1, 0.5, '1', null]) {
    await assert.rejects(setClipboard(env, 'scratch', { text:'changed', version }, 'agent'), { status:400 });
  }
  await assert.rejects(setClipboard(env, 'scratch', { text:null, version:1 }, 'agent'), { status:400 });
  assert.equal((await getClipboard(env, 'scratch')).version, 1);
});
