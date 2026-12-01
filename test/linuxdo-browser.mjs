import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const previewPath = fileURLToPath(new URL('./preview-server.js', import.meta.url));
const qaDir = fileURLToPath(new URL('../.wrangler/qa/', import.meta.url));
await mkdir(qaDir, { recursive: true });

async function startPreview(args) {
  const process_ = spawn(process.execPath, [previewPath, '--port', '0', ...args], {
    env: { ...process.env, PREVIEW_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: process_.stdout });
  const { value: line } = await lines[Symbol.asyncIterator]().next();
  assert.match(line ?? '', /^Local QA only: http:\/\/127\.0\.0\.1:\d+$/);
  return { process: process_, origin: line.slice('Local QA only: '.length) };
}
async function stopPreview(preview) {
  preview.process.kill();
  await new Promise(resolve => preview.process.once('exit', resolve));
}
async function newPage(browser, viewport = { width: 1366, height: 900 }, contextOptions = {}) {
  const context = await browser.newContext({ viewport, ...contextOptions });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  return { context, page, errors };
}
async function waitForAnimations(page) {
  await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== 'running'));
}
async function logout(page) {
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-google-logout').click();
  await page.locator('#logout-dialog button.logout-confirm').click();
  await page.locator('#btn-google-login-top:visible').waitFor();
}
async function assertLinuxdoAccount(page) {
  await page.locator('#user-profile-chip').waitFor();
  assert.equal(await page.locator('#user-display-name').textContent(), '联调 L 站');
  assert.equal(await page.locator('#user-display-email').textContent(), '@qa_linuxdo · Linux.do');
}
async function chooseLinuxdo(page) {
  await page.locator('#login-dialog[open]').waitFor();
  assert.equal(await page.locator('#login-google').isVisible(), true);
  assert.equal(await page.locator('#login-linuxdo').isVisible(), true);
  await page.locator('#login-linuxdo').click();
}

let browser;
const previews = [];
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });

  // A/B — Linux.do is the sole provider: direct home and collaboration sign-in.
  const sole = await startPreview(['--no-google', '--linuxdo']);
  previews.push(sole);
  {
    const { context, page, errors } = await newPage(browser);
    await page.goto(sole.origin + '/');
    await page.locator('#btn-google-login-top:enabled').waitFor();
    assert.equal(await page.locator('#setup-dialog[open]').count(), 0);
    await page.locator('#btn-google-login-top').click();
    await assertLinuxdoAccount(page);

    await logout(page);
    const special = '联调/特殊 "组" A';
    await page.goto(sole.origin + '/collaboration?folder=' + encodeURIComponent(special));
    await page.locator('.gate button[data-action="login"]').click();
    await page.waitForURL(url => url.pathname === '/collaboration.html');
    assert.equal(new URL(page.url()).searchParams.get('folder'), special);
    await page.locator('#group-label', { hasText: special }).waitFor();
    assert.ok((await page.locator('#collab-account .account-name').textContent()).includes('联调 L 站'));
    assert.deepEqual(errors, []);
    await context.close();
  }
  await stopPreview(sole);
  previews.splice(previews.indexOf(sole), 1);

  // C — Google + Linux.do always shows a provider-choice dialog, including the next round trip.
  const both = await startPreview(['--linuxdo']);
  previews.push(both);
  {
    const { context, page, errors } = await newPage(browser);
    await page.goto(both.origin + '/');
    await page.locator('#btn-google-login-top:enabled').click();
    await chooseLinuxdo(page);
    await assertLinuxdoAccount(page);

    await logout(page);
    const special = '联调/特殊 "组" B';
    const collabPath = '/collaboration?folder=' + encodeURIComponent(special);
    await page.goto(both.origin + collabPath);
    await page.locator('.gate button[data-action="login"]').click();
    await page.waitForURL(url => url.pathname === '/' && url.searchParams.get('next') === collabPath);
    await chooseLinuxdo(page);
    await page.waitForURL(url => url.pathname === '/collaboration');
    assert.equal(new URL(page.url()).searchParams.get('folder'), special);
    await page.locator('#group-label', { hasText: special }).waitFor();
    assert.deepEqual(errors, []);
    await context.close();
  }

  // D/G — passkey plus both federated providers; screenshots are review artifacts.
  {
    const { context, page, errors } = await newPage(browser, { width: 1366, height: 900 }, { reducedMotion: 'reduce' });
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2', transport: 'internal', hasResidentKey: true,
        hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
      },
    });
    const localOrigin = both.origin.replace('127.0.0.1', 'localhost');
    await page.goto(localOrigin + '/');
    await page.locator('#btn-google-login-top:enabled').click();
    await chooseLinuxdo(page);
    await assertLinuxdoAccount(page);

    await page.locator('#user-profile-chip summary').click();
    await page.locator('#btn-passkeys').click();
    await page.locator('#passkeys-dialog[open]').waitFor();
    await page.locator('#passkey-label').fill('Linuxdo 密钥');
    await page.locator('#passkey-add').click();
    await page.waitForFunction(() => document.querySelectorAll('#passkeys-body .account-row').length === 1);
    await page.locator('#passkeys-close').click();
    await logout(page);

    await page.locator('#btn-google-login-top').click();
    await page.locator('#login-dialog[open]').waitFor();
    assert.equal(await page.locator('#login-passkey').isVisible(), true);
    assert.equal(await page.locator('#login-google').isVisible(), true);
    assert.equal(await page.locator('#login-linuxdo').isVisible(), true);
    await waitForAnimations(page);
    await page.screenshot({ path: qaDir + 'linuxdo-login-desktop.png' });

    const mobile = await newPage(browser, { width: 390, height: 844 }, { reducedMotion: 'reduce' });
    await mobile.page.goto(localOrigin + '/');
    await mobile.page.locator('#btn-google-login-top:enabled').click();
    await mobile.page.locator('#login-dialog[open]').waitFor();
    assert.equal(await mobile.page.locator('#login-passkey').isVisible(), true);
    assert.equal(await mobile.page.locator('#login-google').isVisible(), true);
    assert.equal(await mobile.page.locator('#login-linuxdo').isVisible(), true);
    await waitForAnimations(mobile.page);
    const dialogBox = await mobile.page.locator('#login-dialog').boundingBox();
    assert.ok(dialogBox.x >= 0 && dialogBox.y >= 0 &&
      dialogBox.x + dialogBox.width <= 390 && dialogBox.y + dialogBox.height <= 844);
    for (const id of ['#login-passkey', '#login-google', '#login-linuxdo']) {
      const button = mobile.page.locator(id);
      assert.equal(await button.evaluate(element => getComputedStyle(element).opacity), '1');
      assert.ok((await button.boundingBox()).width > 0);
    }
    await mobile.page.screenshot({ path: qaDir + 'linuxdo-login-mobile.png' });
    await mobile.context.close();

    await page.locator('#login-passkey').click();
    await assertLinuxdoAccount(page);
    assert.deepEqual(errors, []);

    const accountMobile = await newPage(browser, { width: 390, height: 844 }, { reducedMotion: 'reduce' });
    await accountMobile.page.goto(localOrigin + '/');
    await accountMobile.page.locator('#btn-google-login-top:enabled').click();
    await chooseLinuxdo(accountMobile.page);
    await assertLinuxdoAccount(accountMobile.page);
    await accountMobile.page.locator('#user-profile-chip summary').click();
    await waitForAnimations(accountMobile.page);
    await accountMobile.page.screenshot({ path: qaDir + 'linuxdo-account-mobile.png', fullPage: true });
    assert.deepEqual(accountMobile.errors, []);
    await accountMobile.context.close();
    await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
    await context.close();
  }
  await stopPreview(both);
  previews.splice(previews.indexOf(both), 1);

  // E — login errors are plain text, include valid Connect IDs, and clear the query.
  const errorServer = await startPreview(['--linuxdo']);
  previews.push(errorServer);
  {
    const { context, page, errors } = await newPage(browser);
    await page.goto(errorServer.origin + '/?login_error=LINUXDO_ACCOUNT_NOT_ALLOWED&linuxdo_id=12345');
    await page.locator('.toast').first().waitFor();
    const validText = await page.locator('.toast').first().textContent();
    assert.ok(validText.includes('12345'));
    assert.ok(validText.includes('ALLOWED_LINUXDO_IDS'));
    await page.waitForFunction(() => !location.search);

    await page.goto(errorServer.origin + '/?login_error=LINUXDO_ACCOUNT_NOT_ALLOWED&linuxdo_id=' + encodeURIComponent('<img src=x>'));
    await page.locator('.toast').first().waitFor();
    const invalidText = await page.locator('.toast').first().textContent();
    assert.ok(invalidText.includes('此 Linux.do 账号没有管理权限，请切换账号'));
    assert.ok(!invalidText.includes('<img'));
    assert.equal(await page.locator('#toast-stack img').count(), 0);
    await page.waitForFunction(() => !location.search);
    assert.deepEqual(errors, []);
    await context.close();
  }
  await stopPreview(errorServer);
  previews.splice(previews.indexOf(errorServer), 1);

  // F — buttons use the canonical origin, while a direct alternate-host auth start is refused without a cookie.
  const canonicalServer = await startPreview(['--canonical-localhost', '--linuxdo']);
  previews.push(canonicalServer);
  {
    const alternate = canonicalServer.origin;
    const canonical = alternate.replace('127.0.0.1', 'localhost');
    const { context, page, errors } = await newPage(browser);
    await page.goto(alternate + '/');
    await page.locator('#btn-google-login-top:enabled').click();
    await chooseLinuxdo(page);
    await page.waitForURL(url => url.origin === canonical);
    await assertLinuxdoAccount(page);
    const direct = await fetch(alternate + '/api/auth/linuxdo', { redirect: 'manual' });
    assert.equal(direct.status, 303);
    assert.equal(direct.headers.get('location'), '/?login_error=LINUXDO_USE_CANONICAL_ORIGIN');
    assert.equal(direct.headers.get('set-cookie'), null);
    assert.deepEqual(errors, []);
    await context.close();
  }
  await stopPreview(canonicalServer);
  previews.splice(previews.indexOf(canonicalServer), 1);

  console.log('linuxdo browser flow passed: sole provider, provider choice, passkey, error text, canonical origin, screenshots');
} finally {
  await browser?.close();
  for (const preview of previews) preview.process.kill();
}
