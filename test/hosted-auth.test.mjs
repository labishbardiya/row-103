import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import handler, { sameOrigin, session } from '../hosted/api/auth.mjs';

const origin = 'https://row.example';
const token = 'ghu_test_token';
const settings = {
  ROW_ORIGIN: origin, GH_CLIENT_ID: 'client', GH_CLIENT_SECRET: 'test-secret',
  ROW_SECRET: Buffer.from(new Uint8Array(32)).toString('base64'), GH_APP_SLUG: 'test-app',
};

async function call(query, headers = {}, method = 'GET') {
  const req = { url: `/api/auth?${query}`, method, headers };
  const result = { req, headers: {} };
  await handler(req, {
    set statusCode(status) { result.status = status; },
    setHeader(name, value) { result.headers[name] = value; },
    end(body) { result.body = body; },
  });
  assert.equal(result.headers['Cache-Control'], 'no-store');
  return result;
}

const pair = line => line.split(';')[0];
const tamper = value => value.replace(/=(.)/, (_, first) => `=${first === 'A' ? 'B' : 'A'}`);

async function login() {
  const result = await call('action=login');
  assert.equal(result.status, 302);
  const url = new URL(result.headers.Location);
  assert.equal(`${url.origin}${url.pathname}`, 'https://github.com/login/oauth/authorize');
  assert.equal(url.searchParams.get('redirect_uri'), `${origin}/api/auth?action=callback`);
  assert.equal(url.searchParams.get('client_id'), settings.GH_CLIENT_ID);
  assert.equal(url.searchParams.get('scope'), null);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const line = result.headers['Set-Cookie'];
  assert.match(line, /^__Host-row-csrf=[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=300$/);
  return { params: url.searchParams, cookie: pair(line) };
}

function setup(t, fetch) {
  const original = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return t.mock.method(globalThis, 'fetch', fetch);
}

const callback = (state, cookie) => call(`action=callback&code=code&state=${state}&next=https://elsewhere.example`, { cookie });

test('GitHub App login exchanges a PKCE code and exposes only identity', async t => {
  let started;
  const fetch = setup(t, async (url, options) => {
    assert.equal(options.redirect, 'error');
    if (url === 'https://github.com/login/oauth/access_token') {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('code'), 'code');
      assert.equal(options.body.get('client_id'), settings.GH_CLIENT_ID);
      assert.equal(options.body.get('client_secret'), settings.GH_CLIENT_SECRET);
      assert.equal(options.body.get('redirect_uri'), started.params.get('redirect_uri'));
      assert.equal(createHash('sha256').update(options.body.get('code_verifier')).digest('base64url'),
        started.params.get('code_challenge'));
      return Response.json({ access_token: token, expires_in: 1200 });
    }
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return Response.json({ login: 'octocat' });
  });
  started = await login();
  const state = started.params.get('state');
  const done = await callback(state, started.cookie);
  assert.equal(done.status, 302);
  assert.equal(done.headers.Location, '/');
  const [clear, line] = done.headers['Set-Cookie'];
  assert.equal(pair(clear), '__Host-row-csrf=');
  assert.match(clear, /Max-Age=0$/);
  assert.match(line, /^__Host-row-session=[\w-]+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=1200$/);
  assert.ok(!line.includes(token));
  assert.equal((await callback(state, pair(clear))).status, 400);
  assert.equal(fetch.mock.callCount(), 2);

  const cookie = pair(line);
  const me = await call('action=me', { cookie });
  assert.deepEqual(JSON.parse(me.body), { login: 'octocat', configured: true,
    installUrl: 'https://github.com/apps/test-app/installations/new' });
  assert.deepEqual(await session(me.req), { login: 'octocat', token });
  const invalid = await call('action=me', { cookie: tamper(cookie) });
  assert.equal(JSON.parse(invalid.body).login, null);
  assert.equal(await session(invalid.req), null);
  const later = Date.now() + 1_201_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(await session(me.req), null);
});

test('rejects invalid, tampered, missing, and expired state before calling GitHub', async t => {
  const fetch = setup(t, () => { throw new Error('unexpected GitHub request'); });
  const started = await login();
  const state = started.params.get('state');
  for (const [value, cookie] of [['A'.repeat(43), started.cookie], [state, tamper(started.cookie)], [state, undefined]]) {
    const result = await callback(value, cookie);
    assert.equal(result.status, 400);
    assert.match(result.headers['Set-Cookie'], /^__Host-row-csrf=; .*Max-Age=0$/);
    assert.deepEqual(JSON.parse(result.body), { error: 'Authentication request failed' });
  }
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await callback(state, started.cookie)).status, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test('only same-origin POST can clear cookies; invalid configuration fails closed', async t => {
  const fetch = setup(t, () => { throw new Error('unexpected GitHub request'); });
  for (const value of [undefined, 'null', `${origin}/`, 'https://elsewhere.example', [origin]]) {
    const rejected = await call('action=logout', { origin: value }, 'POST');
    assert.equal(sameOrigin(rejected.req), false);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers['Set-Cookie'], undefined);
  }
  assert.equal((await call('action=logout', { origin })).status, 405);
  const logout = await call('action=logout', { origin }, 'POST');
  assert.equal(sameOrigin(logout.req), true);
  assert.equal(logout.status, 204);
  assert.deepEqual(logout.headers['Set-Cookie'].map(pair), ['__Host-row-session=', '__Host-row-csrf=']);
  assert.ok(logout.headers['Set-Cookie'].every(line => line.endsWith('Max-Age=0')));
  assert.equal(logout.body, undefined);

  process.env.ROW_SECRET = 'invalid';
  assert.deepEqual(JSON.parse((await call('action=me')).body), { login: null, configured: false, installUrl: null });
  assert.equal((await call('action=login')).status, 503);
  assert.equal(fetch.mock.callCount(), 0);
});
