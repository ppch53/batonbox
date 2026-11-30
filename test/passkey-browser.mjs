import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

// First-run passkey setup and login against the no-Google preview mode, driving a
// CDP virtual authenticator. localhost is a secure context, so WebAuthn works over http.
const preview = spawn(process.execPath,
  [fileURLToPath(new URL('./preview-server.js', import.meta.url)), '--port', '0', '--no-google'], {
  env: { ...process.env, PREVIEW_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
try {
  const lines = createInterface({ input: preview.stdout });
  const { value: line } = await lines[Symbol.asyncIterator]().next();
  assert.match(line ?? '', /^Local QA only: http:\/\/127\.0\.0\.1:\d+$/);
  // Navigate through localhost instead of 127.0.0.1: Chrome accepts "localhost" as an rpID.
  const origin = line.slice('Local QA only: '.length).replace('127.0.0.1', 'localhost');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal',
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });

  // First visit starts on /collaboration with a folder containing slashes, quotes and
  // spaces: the gate bounces through home (setup wizard first), then the exact folder URL.
  const special = '联调/特殊 "组" A';
  const collab = () => origin + '/collaboration?folder=' + encodeURIComponent(special);
  await page.goto(collab());
  await page.locator('.gate button[data-action="login"]').click();
  await page.waitForURL(u => u.pathname === '/' && u.searchParams.get('next'));
  await page.locator('#setup-dialog[open]').waitFor();
  await page.locator('#setup-token').fill('qa-setup-token-for-preview');
  await page.locator('#setup-submit').click();
  await page.waitForURL(u => u.pathname === '/collaboration');
  assert.equal(new URL(page.url()).searchParams.get('folder'), special);
  await page.locator('#group-label', { hasText: special }).waitFor();
  // The empty list doubles as MCP onboarding with the canonical address and grants link.
  await page.locator('.onboarding code', { hasText: '/mcp' }).waitFor();
  await page.locator('.onboarding a[href$="/agent/grants"]').waitFor();
  // Success also signed the home page in.
  await page.goto(origin + '/');
  await page.locator('#user-profile-chip').waitFor();
  assert.equal(await page.locator('#user-display-name').textContent(), '管理员');

  // Log out, then the full /collaboration round trip: gate → home admin-only login → passkey → back.
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-google-logout').click();
  await page.locator('#logout-dialog button.logout-confirm').click();
  await page.locator('#btn-google-login-top:visible').waitFor();
  await page.goto(collab());
  await page.locator('.gate button[data-action="login"]').click();
  await page.waitForURL(u => u.pathname === '/' && u.searchParams.get('next'));
  await page.locator('#login-dialog[open]').waitFor();
  // Admin-only mode: passkey is the sole owner method; lite form and register toggle hidden.
  assert.equal(await page.locator('#login-passkey').isVisible(), true);
  assert.equal(await page.locator('#login-google').isVisible(), false);
  assert.equal(await page.locator('#login-form').isVisible(), false);
  assert.equal(await page.locator('#login-mode').isVisible(), false);
  await page.locator('#login-passkey').click();
  await page.waitForURL(u => u.pathname === '/collaboration');
  assert.equal(new URL(page.url()).searchParams.get('folder'), special);
  await page.locator('#group-label', { hasText: special }).waitFor();
  await page.goto(origin + '/');
  await page.locator('#user-profile-chip').waitFor();

  // A failed passkey assertion must still surface its error and the cancel button,
  // even though the lite password form is hidden in both dialog variants.
  const bits = (bogus) => cdp.send('WebAuthn.setResponseOverrideBits',
    { authenticatorId, isBogusSignature: bogus });
  async function logout() {
    await page.locator('#user-profile-chip summary').click();
    await page.locator('#btn-google-logout').click();
    await page.locator('#logout-dialog button.logout-confirm').click();
    await page.locator('#btn-google-login-top:visible').waitFor();
  }
  await logout();

  // Case A — admin-only dialog opened by a legal next target.
  const nextTarget = '/collaboration?folder=QA 组';
  await page.goto(origin + '/?next=' + encodeURIComponent(nextTarget));
  await page.locator('#login-dialog[open]').waitFor();
  assert.equal(await page.locator('#login-passkey').isVisible(), true);
  assert.equal(await page.locator('#login-submit').isVisible(), false);
  await bits(true);
  try {
    await page.locator('#login-passkey').click();
    await page.locator('#login-error:visible').waitFor();
    assert.ok((await page.locator('#login-error').textContent()).trim().length > 0);
    assert.equal(await page.locator('#login-cancel').isVisible(), true);
    assert.equal(await page.locator('#login-dialog .dialog-actions button:visible').count(), 1);
    await page.locator('#login-cancel').click();
    await page.waitForFunction(() => !document.getElementById('login-dialog').open);
    assert.equal(new URL(page.url()).searchParams.get('next'), nextTarget);
    await page.locator('#btn-google-login-top').click();
    await page.locator('#login-dialog[open]').waitFor();
    assert.equal(await page.locator('#login-error').isVisible(), false);
  } finally {
    await bits(false);
  }
  await page.locator('#login-passkey').click();
  await page.waitForURL(u => u.pathname === '/collaboration');
  assert.equal(new URL(page.url()).searchParams.get('folder'), 'QA 组');

  // Case B — plain home dialog without a next target.
  await page.goto(origin + '/');
  await page.locator('#user-profile-chip').waitFor();
  await logout();
  await page.locator('#btn-google-login-top').click();
  await page.locator('#login-dialog[open]').waitFor();
  await bits(true);
  try {
    await page.locator('#login-passkey').click();
    await page.locator('#login-error:visible').waitFor();
    assert.equal(await page.locator('#login-cancel').isVisible(), true);
    await page.locator('#login-cancel').click();
    await page.waitForFunction(() => !document.getElementById('login-dialog').open);
  } finally {
    await bits(false);
  }
  // Log back in for the passkey-management section below.
  await page.locator('#btn-google-login-top').click();
  await page.locator('#login-dialog[open]').waitFor();
  await page.locator('#login-passkey').click();
  await page.locator('#user-profile-chip').waitFor();

  // Account menu passkey management: add a second passkey, then delete it.
  await page.locator('#user-profile-chip summary').click();
  await page.locator('#btn-passkeys').click();
  await page.locator('#passkeys-dialog[open]').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#passkeys-body .account-row').length === 1);
  // The first authenticator is in excludeCredentials for this account, so the second
  // passkey must come from a different device: swap in a fresh virtual authenticator
  // (Chrome allows only one internal authenticator at a time).
  await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2', transport: 'internal',
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await page.locator('#passkey-label').fill('备用密钥');
  await page.locator('#passkey-add').click();
  await page.waitForFunction(() => document.querySelectorAll('#passkeys-body .account-row').length === 2);
  assert.ok((await page.locator('#passkeys-body').textContent()).includes('备用密钥'));
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#passkeys-body .account-row', { hasText: '备用密钥' }).locator('button[data-passkey-delete]').click();
  await page.waitForFunction(() => document.querySelectorAll('#passkeys-body .account-row').length === 1);

  assert.deepEqual(errors, []);
  console.log('passkey browser flow passed: /collaboration round trips (setup + relogin), onboarding block, add/delete passkeys');
} finally {
  browser?.close().catch(() => {});
  preview.kill();
}
