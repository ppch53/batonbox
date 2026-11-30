import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { bundleWorker } from './bundle.js';

test('workerd establishes the Google session and rejects redirects from either Google endpoint', async t => {
  let redirectAt;
  const contacted = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: [
      { type: 'ESModule', path: 'src/index.js', contents: await bundleWorker('src/worker.js') },
    ],
    compatibilityDate: '2026-11-12', r2Buckets: ['FILES'], d1Databases: ['DB'],
    bindings: { SESSION_SECRET: 'test-only-google-session-secret-12345678', GOOGLE_CLIENT_ID: 'qa',
      GOOGLE_CLIENT_SECRET: 'qa-secret', ALLOWED_EMAILS: 'qa@example.test' },
    outboundService(request) {
      const { hostname } = new URL(request.url);
      contacted.push(hostname);
      if (hostname === redirectAt) return Response.redirect('https://unexpected.example.test');
      if (hostname === 'oauth2.googleapis.com') return Response.json({ access_token: 'qa-access' });
      if (hostname === 'openidconnect.googleapis.com') return Response.json({
        sub: 'qa', email_verified: true, email: 'qa@example.test'
      });
      return new Response(null, { status: 404 });
    }
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const migrationsDir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort()) {
    await db.batch(readFileSync(new URL(file, migrationsDir), 'utf8').split(';')
      .filter(statement => statement.trim()).map(statement => db.prepare(statement)));
  }
  const origin = 'https://files.example.test';
  const collaboration = new URLSearchParams({ folder: '周报 / 一组' });
  for (const [loginQuery, expectedLocation, upstreamRedirect] of [
    ['', '/'],
    ['?view=collaboration&' + collaboration, '/collaboration.html?' + collaboration],
    ['?view=clipboard&' + collaboration, '/?' + collaboration + '#clipboard'],
    ['?view=downloads&' + collaboration, '/?' + collaboration + '#downloads'],
    ['?view=upload&' + collaboration, '/?' + collaboration],
    ['', '/?login_error=GOOGLE_TOKEN_FAILED', 'oauth2.googleapis.com'],
    ['', '/?login_error=GOOGLE_USERINFO_FAILED', 'openidconnect.googleapis.com']
  ]) {
    redirectAt = upstreamRedirect;
    contacted.length = 0;
    const login = await mf.dispatchFetch(origin + '/api/auth/google' + loginQuery, { redirect: 'manual' });
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    const response = await mf.dispatchFetch(origin + '/api/auth/google/callback?code=qa&state=' + state,
      { redirect: 'manual', headers: { cookie: login.headers.get('set-cookie').split(';')[0] } });
    assert.deepEqual(contacted, redirectAt === 'oauth2.googleapis.com' ? [redirectAt] :
      ['oauth2.googleapis.com', 'openidconnect.googleapis.com']);
    assert.equal(response.headers.get('location'), expectedLocation);
    if (!redirectAt) {
      const cookie = response.headers.getSetCookie().find(c => c.startsWith('__Host-r2links_session=')).split(';')[0];
      const session = await mf.dispatchFetch(origin + '/api/session', { headers: { cookie } });
      assert.equal((await session.json()).data.user.email, 'qa@example.test');
    }
  }
});
