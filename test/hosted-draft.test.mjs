import assert from 'node:assert/strict';
import test from 'node:test';
import auth from '../hosted/api/auth.mjs';
import draft from '../hosted/api/draft.mjs';

const origin = 'https://row.example';
const token = 'ghu_test_token';
const login = 'octocat';
const repo = `${login}/example`;
const repoUrl = `https://api.github.com/repos/${repo}`;
const settings = {
  ROW_ORIGIN: origin, GH_CLIENT_ID: 'client', GH_CLIENT_SECRET: 'test-secret',
  ROW_SECRET: Buffer.alloc(32).toString('base64'), GH_APP_SLUG: 'test-app',
};

async function call(handler, req) {
  const result = { headers: new Map() };
  const res = {
    set statusCode(status) { result.status = status; },
    setHeader(name, value) { result.headers.set(name.toLowerCase(), value); },
    end(body) { if (body !== undefined) result.body = JSON.parse(body); },
    status(code) { this.statusCode = code; return this; },
    json(body) { result.body = body; },
  };
  await handler(req, res);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  return result;
}

function setup(t, routes = {}) {
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const calls = [];
  const unexpected = [];
  let authorizing = true;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const method = options?.method ?? 'GET';
    if (authorizing && method === 'POST' && url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: token });
    }
    if (authorizing && method === 'GET' && url === 'https://api.github.com/user') {
      assert.equal(options.headers.Authorization, `Bearer ${token}`);
      return Response.json({ login });
    }
    calls.push({ method, url });
    const route = url.startsWith(repoUrl) ? url.slice(repoUrl.length) : null;
    if (method === 'GET' && route !== null && Object.hasOwn(routes, route)) {
      const data = routes[route];
      return Response.json(typeof data === 'function' ? data() : data);
    }
    unexpected.push({ method, url });
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  });
  t.after(() => {
    assert.deepEqual(calls.filter(({ method }) => method !== 'GET'), [], 'no GitHub writes');
    assert.deepEqual(unexpected, [], 'no unmocked fetches');
  });

  return {
    calls,
    async signIn() {
      const started = await call(auth, { method: 'GET', url: '/api/auth?action=login', headers: {} });
      assert.equal(started.status, 302);
      const state = new URL(started.headers.get('location')).searchParams.get('state');
      const csrf = started.headers.get('set-cookie').split(';')[0];
      const query = new URLSearchParams({ action: 'callback', code: 'code', state });
      const done = await call(auth, { method: 'GET', url: `/api/auth?${query}`, headers: { cookie: csrf } });
      authorizing = false;
      assert.equal(done.status, 302);
      const cookie = done.headers.get('set-cookie').find(line => line.startsWith('__Host-row-session='));
      assert.ok(cookie);
      return cookie.split(';')[0];
    },
  };
}

const submit = (body, cookie) => call(draft, {
  method: 'POST', url: '/api/draft', headers: { origin, cookie, 'content-type': 'application/json' }, body,
});
const base = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const stale = 'c'.repeat(40);
const path = 'query.sql';
const original = 'CREATE TABLE events (id integer, timestamp integer);\nSELECT * FROM events ORDER BY timestamp DESC LIMIT 1;\n';
const review = {
  action: 'publish', repo, path, base, original,
  proposed: original.replace('timestamp DESC LIMIT', 'timestamp DESC, id ASC LIMIT'),
};
const repository = {
  private: false, visibility: 'public', archived: false, fork: false, full_name: repo,
  owner: { login }, default_branch: 'main',
};
const ref = (branch, head) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha: head } });

test('draft publishing requires an authenticated repository owner', async t => {
  const { calls, signIn } = setup(t);
  const missing = await submit(review);
  assert.equal(missing.status, 401);
  assert.deepEqual(missing.body, { error: 'Sign in with GitHub.' });
  const wrong = await submit({ ...review, repo: 'someone-else/example' }, await signIn());
  assert.equal(wrong.status, 403);
  assert.deepEqual(wrong.body, { error: 'Repository must be yours.' });
  assert.deepEqual(calls, []);
});

for (const [name, owner] of [['missing', undefined], ['wrong', { login: 'someone-else' }]]) {
  test(`draft publishing rejects ${name} owner in repository metadata`, async t => {
    const { signIn } = setup(t, { '': { ...repository, owner } });
    const result = await submit(review, await signIn());
    assert.equal(result.status, 502);
    assert.deepEqual(result.body, { error: 'Could not verify the request.' });
  });
}

test('draft publishing rejects a forged proposal before any GitHub write', async t => {
  const { signIn } = setup(t, {
    '': repository,
    '/commits/heads%2Fmain?per_page=1': { sha: base },
    [`/contents/${path}?ref=${base}`]: {
      type: 'file', path, sha: stale, size: Buffer.byteLength(original), encoding: 'base64',
      content: Buffer.from(original).toString('base64'),
    },
    '/git/ref/heads/main': ref('main', base),
  });
  const result = await submit(review, await signIn());
  assert.equal(result.status, 400);
  assert.deepEqual(result.body, { error: 'Proposed text does not match the static repair.' });
});

const number = 7;
const branch = 'row103-draft';
const checkUrl = `https://github.com/${repo}/runs/42`;
const sonar = {
  id: 42, name: 'SonarCloud Code Analysis', app: { id: 12526, slug: 'sonarqubecloud' },
  status: 'completed', conclusion: 'success', head_sha: sha, html_url: checkUrl,
};
const blocked = { status: 'blocked', checkUrl: null };

for (const [name, runs, expected, moved] of [
  ['passes a trusted Sonar success on the exact head', [sonar], { status: 'pass', checkUrl }],
  ['blocks a newer trusted success on a stale head', [sonar, { ...sonar, id: 43, head_sha: stale }], blocked],
  ['blocks if the branch head moves during verification', [sonar], blocked, true],
  ['does not pass a same-name success from the wrong app', [{ ...sonar, app: { ...sonar.app, id: 1 } }],
    { status: 'pending', checkUrl: null }],
]) {
  test(`draft check ${name}`, async t => {
    let readChecks = false;
    const { signIn } = setup(t, {
      '': repository,
      [`/pulls/${number}`]: {
        number, state: 'open', draft: true, user: { login },
        base: { repo: repository }, head: { repo: repository, ref: branch, sha },
      },
      [`/git/ref/heads/${branch}`]: () => ref(branch, moved && readChecks ? stale : sha),
      [`/commits/${sha}/check-runs?filter=all&per_page=100`]: () => {
        readChecks = true;
        return { total_count: runs.length, check_runs: runs };
      },
    });
    const result = await submit({ action: 'check', repo, number, sha }, await signIn());
    assert.equal(result.status, 200);
    assert.ok(readChecks, 'queried check runs for the requested head');
    assert.deepEqual(result.body, expected);
  });
}
