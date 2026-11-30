import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// With PUBLIC_BASE_URL set, every Agent 授权 entry point must use the canonical origin:
// /agent/* on the alternate host answers 400, so relative links would strand the user.
const preview = spawn(process.execPath,
  [fileURLToPath(new URL('./preview-server.js', import.meta.url)), '--port', '0', '--canonical-localhost'], {
  env: { ...process.env, PREVIEW_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  const lines = createInterface({ input: preview.stdout });
  const { value: line } = await lines[Symbol.asyncIterator]().next();
  assert.match(line ?? '', /^Local QA only: http:\/\/127\.0\.0\.1:\d+$/);
  const alternate = line.slice('Local QA only: '.length);
  const canonical = alternate.replace('127.0.0.1', 'localhost');
  const grants = canonical + '/agent/grants';
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  async function checkOrigin(origin) {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    await page.goto(origin + '/');
    await page.locator('#btn-google-login-top:enabled').click();
    await page.locator('#user-profile-chip').waitFor();
    // Home top nav and account menu.
    assert.equal(await page.locator('#workspace-navigation a[data-view="grants"]').getAttribute('href'), grants);
    await page.locator('#user-profile-chip summary').click();
    assert.equal(await page.locator('#menu-agent-grants').getAttribute('href'), grants);

    // Collaboration top nav, first-empty-page onboarding and the help modal.
    await page.goto(origin + '/collaboration?folder=' + encodeURIComponent('规范组'));
    await page.locator('#collab-nav a[data-view="grants"]').waitFor();
    assert.equal(await page.locator('#collab-nav a[data-view="grants"]').getAttribute('href'), grants);
    await page.locator('.onboarding a').waitFor();
    assert.equal(await page.locator('.onboarding a').getAttribute('href'), grants);
    await page.locator('#tool-help').click();
    await page.locator('#modal[open]').waitFor();
    assert.equal(await page.locator('#modal a[href$="/agent/grants"]').getAttribute('href'), grants);
    assert.deepEqual(errors, []);
    await context.close();
  }

  await checkOrigin(alternate);
  // The links matter because the worker refuses to serve /agent/* off-canonical.
  assert.equal((await fetch(alternate + '/agent/grants')).status, 400);
  await checkOrigin(canonical);
  console.log('canonical-links-browser.mjs: all grants links use the canonical origin on both hosts');
} finally {
  await browser?.close();
  preview.kill();
}
