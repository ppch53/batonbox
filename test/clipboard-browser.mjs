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
  const editor = page.locator('#clipboard-text');
  const view = name => page.locator('.workspace-nav [data-view=' + name + ']');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  async function openGroup(name) {
    await page.locator('#clip-group').click();
    await page.locator('#group-name').fill(name);
    await page.locator('#group-form button[type=submit]').click();
    await page.locator('#clipboard-text:enabled').waitFor();
  }
  async function writeFromPeer(text, version) {
    const response = await context.request.put(origin + '/api/clipboard?folder=A', { data: { text, version } });
    assert.equal(response.status(), 200);
  }
  async function expectText(text) {
    await page.waitForFunction(expected => document.querySelector('#clipboard-text:enabled')?.value === expected, text);
  }

  await page.goto(origin + '/?folder=A');
  await page.locator('#btn-google-login-top:enabled').click();
  await expectText('');
  await writeFromPeer('第一版', 0);
  await page.locator('#clip-refresh').click();
  await expectText('第一版');

  // Read-only visits and an edit reverted by hand must both pick up the newest version.
  await openGroup('B');
  await writeFromPeer('第二版', 1);
  await openGroup('A');
  await expectText('第二版');
  assert.equal(await page.locator('#clip-conflict').isVisible(), false);
  await editor.fill('临时修改');
  await editor.fill('第二版');
  await openGroup('B');
  await writeFromPeer('第三版', 2);
  await openGroup('A');
  await expectText('第三版');
  assert.equal(await page.locator('#clip-save').isDisabled(), true);

  // Scrolling the single home document must preserve drafts, even offline.
  await page.setViewportSize({width:390,height:844});
  assert.ok(await page.locator('#upload').evaluate(el => el.nextElementSibling.id === 'clipboard'));
  const requests = [];
  const noteRequest = req => requests.push([req.resourceType(), req.url()]);
  page.on('request', noteRequest);
  await context.setOffline(true);
  await editor.fill('待确认的草稿');
  const node = await editor.elementHandle();
  const homeUrl = page.url();
  for (const name of ['clipboard', 'downloads', 'upload', 'clipboard']) {
    await page.locator('#' + name).scrollIntoViewIfNeeded();
    assert.equal(page.url(), homeUrl);
    assert.equal(await page.locator('#' + name).isVisible(), true);
    assert.equal(await node.evaluate(el => el === document.querySelector('#clipboard-text')), true);
    assert.equal(await editor.inputValue(), '待确认的草稿');
  }
  assert.deepEqual(requests, []);
  page.off('request', noteRequest);
  await context.setOffline(false);

  // Drafts in other groups still guard real exits; reads cannot replace local edits.
  await openGroup('B');
  const beforeLeave = page.waitForEvent('dialog');
  const leaving = view('handoffs').click({noWaitAfter:true});
  await (await beforeLeave).dismiss();
  await leaving;
  assert.equal(new URL(page.url()).pathname, '/');
  await writeFromPeer('同事的新版本', 3);
  await openGroup('A');
  await expectText('待确认的草稿');
  await page.locator('#clip-conflict:visible').waitFor();
  assert.equal(await page.locator('#clip-conflict pre').innerText(), '同事的新版本');
  const prompt = page.waitForEvent('dialog');
  await page.evaluate(() => { setTimeout(() => location.reload(), 0); });
  const dialog = await prompt;
  assert.equal(dialog.type(), 'beforeunload');
  await dialog.dismiss();
  await expectText('待确认的草稿');
  await page.locator('#clip-overwrite').click();
  await page.waitForFunction(() => document.querySelector('#clip-state')?.textContent.includes('已保存'));
  assert.equal(await page.locator('#clip-conflict').isVisible(), false);

  // A handoff link and legacy bookmarks lead to the same home editor and exact group.
  await view('handoffs').click();
  await page.locator('.task-list').waitFor();
  assert.equal(await editor.count(), 0);
  await view('home').click();
  await expectText('待确认的草稿');
  for (const path of ['/collaboration?view=clipboard&folder=A', '/collaboration.html?view=clipboard&folder=A', '/?view=clipboard&folder=A']) {
    await page.goto(origin + path);
    await expectText('待确认的草稿');
    assert.equal(new URL(page.url()).pathname, '/');
    assert.equal(new URL(page.url()).hash, '#clipboard');
  }
  const target = await editor.boundingBox();
  assert.ok(target.y >= 0 && target.y < 844);

  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
    readText: async () => '粘贴文本', writeText: async text => { window.sharedCopy = text; }
  }}));
  await editor.evaluate(el => el.setSelectionRange(0, el.value.length));
  await page.locator('#clip-paste').click();
  await expectText('粘贴文本');
  await page.locator('#clip-copy').click();
  assert.equal(await page.evaluate(() => window.sharedCopy), '粘贴文本');
  await page.locator('#clip-save').click();
  await page.waitForFunction(() => document.querySelector('#clip-state')?.textContent.includes('已保存'));
  assert.equal((await (await context.request.get(origin + '/api/clipboard?folder=A')).json()).data.text, '粘贴文本');
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{
    readText: async () => { throw new DOMException('denied', 'NotAllowedError'); },
    writeText: async () => { throw new DOMException('denied', 'NotAllowedError'); }
  }}));
  await page.locator('#clip-paste').click();
  assert.equal(await editor.evaluate(el => el === document.activeElement), true);
  await page.locator('#clip-copy').click();
  assert.equal(await editor.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), '粘贴文本');
  await editor.fill('退出前仍在编辑');
  let logouts = 0;
  page.on('request', req => { if (req.method() === 'DELETE' && new URL(req.url()).pathname === '/api/session') logouts++; });
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-google-logout').click();
  assert.match(await page.locator('#logout-dialog p').innerText(), /草稿/);
  await page.keyboard.press('Escape');
  await expectText('退出前仍在编辑');
  assert.equal(logouts, 0);
  await editor.fill('粘贴文本');
  await page.locator('#upload').scrollIntoViewIfNeeded();
  await page.locator('#user-profile-chip summary').waitFor();
  await fileClipboardChecks(page);
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-google-logout').click();
  await page.locator('#logout-dialog[open] button[value=cancel]').click();
  assert.equal(logouts, 0);
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-google-logout').click();
  await page.locator('#logout-dialog[open] .logout-confirm').click();
  await page.locator('#btn-google-login-top:visible').waitFor();
  assert.equal(logouts, 1);
  assert.deepEqual(errors, []);
  console.log('Passed single-page home layout, inline copy and paste, legacy links, group drafts, conflicts, file transfers, download counts and logout confirmations.');
} finally {
  try { await browser?.close(); } finally { preview.kill(); }
}

async function fileClipboardChecks(page) {
  // Isolate the OS clipboard. The page and the local Worker still exchange real file bytes.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aNXsAAAAASUVORK5CYII=';
  await page.evaluate(data => {
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
    window.readMode = 'file';
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      async read() {
        if (window.readMode === 'denied') throw new DOMException('denied', 'NotAllowedError');
        const types = window.readMode === 'file' ? ['text/plain', 'image/png'] : ['text/plain'];
        return [{ types, getType: async type => new Blob([bytes], { type }) }];
      },
      async write(items) {
        window.copyGesture = navigator.userActivation.isActive;
        const blob = await items[0].getType('image/png');
        window.copiedBytes = [...new Uint8Array(await blob.arrayBuffer())];
      },
      async writeText(text) { window.copiedLink = text; },
    } });
  }, png);
  const view = name => page.locator('.workspace-nav [data-view=' + name + ']');
  for (const width of [320, 390, 768, 1366]) {
    await page.setViewportSize({ width, height: 844 });
    assert.deepEqual(await page.locator('.workspace-nav a').allTextContents(), ['交接单', 'Agent 授权']);
    assert.equal(await page.locator('nav a[href$="#upload"], nav a[href$="#downloads"], nav a[href$="#clipboard"]').count(), 0);
    assert.ok(await page.locator('#upload').evaluate(el => el.nextElementSibling.id === 'clipboard' && el.nextElementSibling.nextElementSibling.id === 'downloads'));
    assert.ok((await view('grants').boundingBox()).y < 844);
    assert.equal(await view('grants').evaluate(link => link.href), new URL('/agent/grants', page.url()).href);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const read = page.locator('#btn-clipboard-upload');
  let uploads = 0, downloads = 0;
  page.on('request', req => {
    const path = new URL(req.url()).pathname;
    if (path === '/api/uploads' && req.method() === 'POST') uploads++;
    if (path.startsWith('/d/') && req.method() === 'GET') downloads++;
  });
  for (const [mode, message] of [['text', '剪贴板里没有'], ['denied', '无法读取系统剪贴板']]) {
    await page.evaluate(mode => { window.readMode = mode; }, mode);
    await read.click();
    await page.locator('.toast').filter({ hasText: message }).waitFor();
  }
  assert.equal(uploads, 0);
  await page.evaluate(() => { window.readMode = 'file'; });
  await page.locator('#upload-settings summary').click();
  await page.locator('[data-max-dl="1"]').click();
  await page.locator('#upload-settings summary').click();
  await read.click();
  await page.getByRole('button', {name: '查看文件'}).click();
  assert.equal(new URL(page.url()).hash, '#downloads');
  await page.locator('.file-item').first().waitFor();
  assert.equal(uploads, 1);
  assert.equal(await page.locator('.file-item').count(), 1);
  assert.match(await page.locator('.file-submeta').innerText(), /A .*0 \/ 1/);
  await page.locator('[data-action="copy-link"]').click();
  assert.match(await page.evaluate(() => window.copiedLink), /\/d\//);
  await page.locator('[data-action="more"]').click();
  assert.equal(downloads, 0);
  await page.getByRole('menuitem', {name: '复制图片（计 1 次下载）'}).click();
  await page.waitForFunction(() => window.copiedBytes);
  assert.deepEqual(await page.evaluate(() => window.copiedBytes), [...Buffer.from(png, 'base64')]);
  assert.equal(await page.evaluate(() => window.copyGesture), true);
  assert.equal(downloads, 1);
  await page.locator('.file-item [data-action=download]:disabled').waitFor();
  await page.getByLabel('站点菜单').click();
  const offset = await page.locator('#btn-purge-expired').evaluate(button => {
    const icon = button.querySelector('svg').getBoundingClientRect(), label = button.querySelector('span').getBoundingClientRect();
    return { dy: Math.abs(icon.y + icon.height / 2 - label.y - label.height / 2), horizontal: icon.right <= label.left };
  });
  assert.ok(offset.horizontal && offset.dy < 1);
  await page.getByLabel('站点菜单').click();
  await page.goBack();
  await page.locator('#upload:visible').waitFor();
  // A phone photo can be copied as PNG when the browser only supports PNG writes.
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 2; canvas.height = 1;
    canvas.getContext('2d').fillRect(0, 0, 2, 1);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  await page.locator('#file-input-hidden').setInputFiles([
    { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64') },
    { name: 'paper.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-QA') },
  ]);
  await page.locator('.toast').filter({hasText: '「paper.pdf」已上传'}).waitFor();
  await page.locator('#downloads').scrollIntoViewIfNeeded();
  const row = name => page.locator('.file-item').filter({has: page.locator('.file-name', {hasText:name})});
  await row('paper.pdf').locator('[data-action=more]').click();
  assert.equal(await page.locator('[data-action=copy-content]').count(), 0);
  await page.keyboard.press('Escape');
  await row('photo.jpg').locator('[data-action=more]').click();
  await page.evaluate(() => { window.copiedBytes = null; });
  await page.getByRole('menuitem', {name: '复制为 PNG（计 1 次下载）'}).click();
  await page.waitForFunction(() => window.copiedBytes);
  assert.deepEqual((await page.evaluate(() => window.copiedBytes)).slice(0, 8), [137,80,78,71,13,10,26,10]);
  const downloadEvent = page.waitForEvent('download');
  await row('paper.pdf').locator('[data-action=download]').click();
  const downloaded = await downloadEvent;
  assert.equal(downloaded.suggestedFilename(), 'paper.pdf');
  const chunks = [];
  for await (const chunk of await downloaded.createReadStream()) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), '%PDF-QA');
  const id = await row('paper.pdf').getAttribute('data-file-id');
  const metadata = await page.request.get(new URL('/api/files/' + id, page.url()).href);
  assert.equal((await metadata.json()).data.downloads, 1);
  await page.locator('#upload').scrollIntoViewIfNeeded();
  // File picker remains available when programmatic clipboard access is absent.
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.locator('#btn-clipboard-upload').waitFor({state:'hidden'});
  assert.equal(await page.locator('#btn-trigger-upload').isVisible(), true);
}
