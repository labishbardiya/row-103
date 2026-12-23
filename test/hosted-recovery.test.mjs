import test from 'node:test';
import assert from 'node:assert/strict';
import auth from '../hosted/api/auth.mjs';
import draft from '../hosted/api/draft.mjs';
import { issueProof, challengeEdit } from '../hosted/lib/proof.mjs';
import { scan } from '../hosted/lib/scan.mjs';

const origin = 'https://row.example', login = 'octocat', repo = 'octocat/example', path = 'query.sql';
const base = 'a'.repeat(40), sha = 'b'.repeat(40), blob = 'c'.repeat(40);
const oldTree = 'd'.repeat(40), newTree = 'e'.repeat(40), newBlob = 'f'.repeat(40);
const original = 'CREATE TABLE events (id INTEGER PRIMARY KEY, timestamp INTEGER);\nSELECT * FROM events ORDER BY timestamp DESC LIMIT 1;';
const proposed = scan(original).proposed;
const repository = { private: false, visibility: 'public', archived: false, fork: false,
  full_name: repo, owner: { login }, default_branch: 'main' };
const ref = (branch, value) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha: value } });
async function call(handler, req) {
  const out = {};
  const res = { setHeader(k, v) { out[k.toLowerCase()] = v; },
    status(n) { out.status = n; return this; }, json(body) { out.body = body; },
    set statusCode(n) { out.status = n; }, end(body) { if (body) out.body = JSON.parse(body); } };
  await handler(req, res);
  return out;
}
async function fixture(t, fault, source = original, schema = null) {
  const proposed = scan(source, schema ?? undefined).proposed;
  const env = { ROW_ORIGIN: origin, GH_CLIENT_ID: 'client', GH_CLIENT_SECRET: 'test-only',
    ROW_SECRET: Buffer.alloc(32, 1).toString('base64'), GH_APP_SLUG: 'test-app' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [k, v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; });
  const state = { head: null, branch: null, pr: null, writes: [], fault, prs: 0,
    schema, schemaReads: 0, annotationReads: 0, runs: null };
  const commit = () => ({ sha, parents: [{ sha: base }], commit: { message: state.message, tree: { sha: newTree } }, tree: { sha: newTree } });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const method = options.method ?? 'GET';
    if (url === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'test-only' });
    if (url === 'https://api.github.com/user') return Response.json({ login });
    if (url === `https://raw.githubusercontent.com/${repo}/${base}/schema.sql`) {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers?.Authorization, undefined);
      state.schemaReads++;
      return state.schema === null ? new Response('', { status: 404 }) : new Response(state.schema);
    }
    assert.ok(url.startsWith(`https://api.github.com/repos/${repo}`));
    const route = url.slice(`https://api.github.com/repos/${repo}`.length);
    const body = options.body && JSON.parse(options.body);
    if (method !== 'GET') state.writes.push({ route, body });
    if (method === 'GET') {
      if (!route) return Response.json(repository);
      if (route.startsWith('/commits/heads')) return Response.json({ sha: base });
      if (route.startsWith('/contents/')) return Response.json({ type: 'file', path, sha: blob, size: Buffer.byteLength(source), encoding: 'base64', content: Buffer.from(source).toString('base64') });
      if (route === '/git/ref/heads/main') return Response.json(ref('main', base));
      if (route.startsWith('/git/ref/heads/')) return state.head ? Response.json(ref(state.branch, state.head)) : new Response('', { status: 404 });
      if (route.startsWith('/pulls?')) return Response.json(state.pr ? (state.duplicate ? [state.pr, { ...state.pr, number: 8 }] : [state.pr]) : []);
      if (route === '/pulls/7') return Response.json(state.pr);
      if (route.endsWith('/check-runs?filter=all&per_page=100')) return Response.json({ total_count: state.runs?.length ?? 1, check_runs: state.runs ?? [{
        id: 42, name: 'SonarCloud Code Analysis', app: { id: 12526, slug: 'sonarqubecloud' },
        head_sha: sha, status: 'completed', conclusion: 'failure', html_url: `https://github.com/${repo}/runs/42`,
      }] });
      if (route === '/check-runs/42/annotations?per_page=100') {
        state.annotationReads++;
        return Response.json([
        { path, start_line: 2, annotation_level: 'failure', title: 'sql:S3649', message: 'DO NOT REFLECT secret prose' },
        { path, start_line: 3, annotation_level: 'failure', title: 'secret arbitrary prose', message: 'hidden' },
        { path: '../secret', start_line: 1, annotation_level: 'warning', title: 'sql:S3649' },
        ]);
      }
      if (route === `/git/commits/${base}`) return Response.json({ sha: base, tree: { sha: oldTree } });
      if (route.startsWith('/git/trees/')) {
        const tree = route.split('/').at(-1);
        return Response.json({ sha: tree, truncated: false, tree: [{ path, mode: '100644', type: 'blob', sha: tree === oldTree ? blob : newBlob }] });
      }
      if (route.startsWith('/compare/')) return Response.json({ status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
        base_commit: { sha: base }, merge_base_commit: { sha: base }, commits: [commit()], files: [{ filename: path, status: 'modified', sha: newBlob }] });
      if (route === `/git/blobs/${newBlob}`) return Response.json({ sha: newBlob, size: Buffer.byteLength(proposed), encoding: 'base64', content: Buffer.from(proposed).toString('base64') });
    }
    if (method === 'POST') {
      if (route === '/git/blobs') {
        if (state.fault === 'before') { state.fault = null; throw Error('interrupted'); }
        return Response.json({ sha: newBlob });
      }
      if (route === '/git/trees') return Response.json({ sha: newTree });
      if (route === '/git/commits') { state.message = body.message; return Response.json(commit()); }
      if (route === '/git/refs') {
        if (state.head) return new Response('', { status: 422 });
        state.branch = body.ref.slice('refs/heads/'.length); state.head = sha;
        if (state.fault === 'ref') { state.fault = null; throw Error('lost reply'); }
        return Response.json(ref(state.branch, sha));
      }
      if (route === '/pulls') {
        if (state.pr) return new Response('', { status: 422 });
        if (state.fault === 'commit') { state.fault = null; throw Error('interrupted after commit'); }
        state.prs++;
        state.pr = { number: 7, state: 'open', draft: true, user: { login },
          base: { repo: repository, ref: 'main', sha: base }, head: { repo: repository, ref: state.branch, sha } };
        state.copy = body;
        if (state.fault === 'pr' || state.fault === 'race') { state.fault = null; throw Error('lost reply or competing PR'); }
        return Response.json(state.pr);
      }
    }
    assert.fail(`Unexpected mock request ${method} ${route}`);
  });
  const started = await call(auth, { method: 'GET', url: '/api/auth?action=login', headers: {} });
  const csrf = started['set-cookie'].split(';')[0];
  const query = new URLSearchParams({ action: 'callback', code: 'test', state: new URL(started.location).searchParams.get('state') });
  const signed = await call(auth, { method: 'GET', url: `/api/auth?${query}`, headers: { cookie: csrf } });
  const cookie = signed['set-cookie'].find(v => v.startsWith('__Host-row-session=')).split(';')[0];
  const input = { repo, path, base, original: source, proposed };
  const challenge = challengeEdit(source, proposed);
  input.proof = issueProof({ ...input, login, repairStatus: 'verified', schemaStatus: 'verified', challenge,
    impact: { checked: 3, affected: 2, oldestMatch: null, limited: true } });
  assert.equal(typeof input.proof, 'string');
  const submit = (action = 'publish', extra = {}) => call(draft, { method: 'POST', headers: { origin, cookie }, body: { ...input, action, ...extra } });
  return { state, submit };
}

for (const fault of ['before', 'commit', 'ref', 'pr', 'race']) test(`publication recovers ${fault} interruption without duplicate PR`, async t => {
  const { state, submit } = await fixture(t, fault);
  const first = await submit();
  assert.ok([200, 502].includes(first.status));
  const result = await submit();
  assert.deepEqual(result.body, { pr: { number: 7, sha, url: `https://github.com/${repo}/pull/7` } });
  assert.equal(state.prs, 1);
  const writes = state.writes.length;
  assert.deepEqual((await submit('recover')).body, result.body);
  assert.equal(state.writes.length, writes);
  assert.match(state.copy.body, /Synthetic SQLite challenge/);
  assert.match(state.copy.body, /Synthetic SQLite only/);
  assert.match(state.copy.body, new RegExp(sha));
});

test('sibling-only schema supports publishing and read-only recovery at the pinned base', async t => {
  const source = 'SELECT * FROM events ORDER BY timestamp DESC LIMIT 1;';
  const schema = 'CREATE TABLE events (id INTEGER PRIMARY KEY, timestamp INTEGER);';
  assert.equal(scan(source).proposed, null);
  const { state, submit } = await fixture(t, undefined, source, schema);
  assert.equal((await submit()).status, 200);
  assert.match(state.copy.body, /Schema status: \*\*verified\*\*/);
  const writes = state.writes.length;
  assert.equal((await submit('recover')).status, 200);
  assert.equal(state.schemaReads, 2);
  assert.equal(state.writes.length, writes);
  for (const unavailable of [null, 'CREATE TABLE events (id INTEGER, timestamp INTEGER);']) {
    state.schema = unavailable;
    for (const action of ['publish', 'recover']) assert.equal((await submit(action)).status, 400);
    assert.equal(state.writes.length, writes);
  }
});

for (const mode of ['missing-url', 'stale', 'newer-pending', 'wrong-app', 'malformed']) {
  test(`Sonar annotations require the latest trusted failure on the exact SHA: ${mode}`, async t => {
    const { state, submit } = await fixture(t);
    assert.equal((await submit()).status, 200);
    const failed = { id: 42, name: 'SonarCloud Code Analysis',
      app: { id: 12526, slug: 'sonarqubecloud' }, head_sha: sha,
      status: 'completed', conclusion: 'failure' };
    state.runs = [failed];
    if (mode === 'stale') state.runs.push({ ...failed, id: 43, head_sha: base });
    if (mode === 'newer-pending') state.runs.push({ ...failed, id: 43, status: 'in_progress', conclusion: null });
    if (mode === 'wrong-app') state.runs = [{ ...failed, app: { id: 1, slug: 'sonarqubecloud' } }];
    if (mode === 'malformed') state.runs.push({ ...failed });
    const result = await submit('check', { number: 7, sha });
    assert.equal(result.status, 200);
    assert.equal(result.body.checkUrl, null);
    assert.equal(state.annotationReads, mode === 'missing-url' ? 1 : 0);
    if (mode === 'missing-url') assert.deepEqual(result.body.issues, [{ path, line: 2, rule: 'sql:S3649' }]);
    else assert.equal(result.body.issues, undefined);
  });
}

test('parallel publishers converge on one exact draft', async t => {
  const { state, submit } = await fixture(t);
  const results = await Promise.all([submit(), submit()]);
  assert.ok(results.every(result => [200, 409].includes(result.status)));
  assert.equal(state.prs, 1);
  assert.equal((await submit('recover')).body.pr.number, 7);
});

test('recover does not finish an interrupted commit or create a PR', async t => {
  const { state, submit } = await fixture(t, 'commit');
  assert.equal((await submit()).status, 502);
  const writes = state.writes.length;
  assert.equal((await submit('recover')).status, 404);
  assert.equal(state.writes.length, writes);
  assert.equal((await submit()).status, 200);
});

test('Sonar failure returns only structured allowlisted annotations', async t => {
  const { submit } = await fixture(t);
  await submit();
  const result = await submit('check', { number: 7, sha });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { status: 'blocked', checkUrl: `https://github.com/${repo}/runs/42`,
    issues: [{ path, line: 2, rule: 'sql:S3649' }] });
});

test('recover absent draft and forged proof never write', async t => {
  const { state, submit } = await fixture(t);
  assert.equal((await submit('recover')).status, 404);
  assert.equal((await submit('publish', { proof: 'forged', repairStatus: 'verified', challenge: { ok: true } })).status, 403);
  assert.deepEqual(state.writes, []);
});

for (const mode of ['drift', 'closed', 'duplicates']) test(`publication refuses ${mode} without writes`, async t => {
  const { state, submit } = await fixture(t);
  assert.equal((await submit()).status, 200);
  if (mode === 'drift') state.head = '1'.repeat(40);
  if (mode === 'closed') state.pr.state = 'closed';
  if (mode === 'duplicates') state.duplicate = true;
  const writes = state.writes.length;
  assert.equal((await submit()).status, 409);
  assert.equal((await submit('recover')).status, 409);
  assert.equal(state.writes.length, writes);
});
