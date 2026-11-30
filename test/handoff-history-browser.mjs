import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const preview = spawn(process.execPath, [fileURLToPath(new URL('./preview-server.js', import.meta.url)), '--port', '0'], {
  env: { ...process.env, PREVIEW_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  const lines = createInterface({ input: preview.stdout });
  const { value: line } = await lines[Symbol.asyncIterator]().next();
  assert.match(line ?? '', /^Local QA only: http:\/\/127\.0\.0\.1:\d+$/);
  const origin = line.slice('Local QA only: '.length);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const folder = '历史';
  const api = async (method, path, data) => {
    const res = await context.request.fetch(origin + path + '?folder=' + encodeURIComponent(folder), { method, data });
    assert.ok(res.ok(), `${method} ${path} -> ${res.status()}`);
    return (await res.json()).data;
  };
  const create = (instruction) => api('POST', '/api/handoffs', { instruction, inputFileIds: [] });
  const patch = (id, body) => api('PATCH', '/api/handoffs/' + id, body);
  const finalize = (id, rev) => api('POST', '/api/handoffs/' + id + '/finalize', { expectedRevision: rev });

  const body = page.locator('#modal .instruction');
  const summary = page.locator('#modal .anno-summary');
  const banner = page.locator('#modal .history-banner');
  const historyItem = (rev) => page.locator(`#modal .history-item[data-rev="${rev}"]`);

  async function openDetail(instructionSnippet) {
    await page.locator('.task-title[data-detail]', { hasText: instructionSnippet }).click();
    await page.locator('#modal[open]').waitFor();
  }

  await page.goto(origin + '/collaboration?folder=' + encodeURIComponent(folder));
  await page.locator('.gate button[data-action="login"]').click();
  await page.locator('.task-list').waitFor();

  // ① Local edits + summary, finalized: the "v2 · 当前" snapshot keeps its review record.
  const h1 = await create('初稿第一段\n中间段落\n末段');
  await patch(h1.id, {
    expectedRevision: 1,
    edits: [
      { find: '中间段落', replace: '改写后的中段' },
      { after: '末段', insert: '\n补充一句' },
    ],
    summary: '评审：中段改写，末段补一句',
  });
  await finalize(h1.id, 2);
  await page.goto(origin + '/collaboration?folder=' + encodeURIComponent(folder));
  await page.locator('.task-list .task-card').first().waitFor();
  await openDetail('初稿第一段');
  assert.equal(await summary.count(), 0);
  assert.equal(await page.locator('#modal .badge.annotated').count(), 0);
  assert.ok((await body.innerText()).includes('改写后的中段'));
  await page.locator('#toggle-history').click();
  await historyItem(2).waitFor();
  await historyItem(2).click();
  await summary.waitFor();
  assert.ok((await summary.innerText()).includes('中段改写'));
  assert.ok(await page.locator('#modal .instruction .anno-del').first().isVisible());
  assert.ok(await page.locator('#modal .instruction .anno-add').first().isVisible());
  assert.equal(await banner.count(), 0);
  assert.equal(await page.locator('#modal #restore-rev, #modal #restore-rev-foot').count(), 0);
  await page.locator('#toggle-history').click();
  assert.equal(await summary.count(), 0);
  assert.equal(await page.locator('#modal .instruction .anno-del').count(), 0);
  assert.ok((await body.innerText()).includes('改写后的中段'));
  await page.keyboard.press('Escape');

  // ② Same for a replaceAll + summary version, finalized.
  const h2 = await create('要被整篇替换的旧稿');
  await patch(h2.id, {
    expectedRevision: 1,
    edits: [{ replaceAll: '全新的正式稿' }],
    summary: '整篇重写',
  });
  await finalize(h2.id, 2);
  await page.goto(origin + '/collaboration?folder=' + encodeURIComponent(folder));
  await openDetail('全新的正式稿');
  assert.equal(await summary.count(), 0);
  await page.locator('#toggle-history').click();
  await historyItem(2).click();
  await summary.waitFor();
  assert.ok((await summary.innerText()).includes('整篇重写'));
  assert.ok((await page.locator('#modal .instruction .anno-del').innerText()).includes('要被整篇替换的旧稿'));
  assert.ok((await page.locator('#modal .instruction .anno-add').innerText()).includes('全新的正式稿'));
  assert.equal(await banner.count(), 0);
  await page.keyboard.press('Escape');

  // ③ v2 replaceAll + summary, then summary-only revisions to v21 prune v1.
  const oldText = '第三单 最初的正文';
  const newText = '第三单 替换后的正文';
  const h3 = await create(oldText);
  await patch(h3.id, {
    expectedRevision: 1,
    edits: [{ replaceAll: newText }],
    summary: 'v2 整篇替换说明',
  });
  for (let rev = 2; rev <= 20; rev++) {
    await patch(h3.id, { expectedRevision: rev, summary: `v${rev + 1} 仅确认` });
  }
  await page.goto(origin + '/collaboration?folder=' + encodeURIComponent(folder));
  await openDetail(newText);
  await page.locator('#toggle-history').click();
  await historyItem(21).waitFor();
  assert.equal(await historyItem(1).count(), 0);
  await historyItem(2).click();
  await banner.waitFor();
  await summary.waitFor();
  assert.ok((await summary.innerText()).includes('v2 整篇替换说明'));
  assert.ok((await page.locator('#modal .instruction .anno-del').innerText()).includes(oldText));
  assert.ok((await page.locator('#modal .instruction .anno-add').innerText()).includes(newText));
  assert.ok(await page.locator('#modal #restore-rev, #modal #restore-rev-foot').first().isVisible());

  assert.deepEqual(errors, []);
  console.log('handoff-history-browser.mjs: all checks passed');
} finally {
  await browser?.close();
  preview.kill();
}
