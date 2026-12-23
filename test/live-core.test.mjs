import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connect, publish, run, verify } from '../live-core.mjs';
import { probeCandidate } from '../shift-local.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const original = await readFile(join(root, 'sample/exporter.mjs'), 'utf8');
const proposed = `${original}\n// Reviewed change.\n`;
const target = { repo: 'test-owner/test-repo', path: 'src/exporter.mjs', branch: 'main', base: 'a'.repeat(40), original };
const { repo, path, base } = target;
const sha = 'b'.repeat(40);
const moved = 'c'.repeat(40);
const pr = { number: 42, sha, url: `https://github.com/${repo}/pull/42` };
const owner = { login: 'test-owner', id: 9, type: 'User' };
const repository = { full_name: repo, owner, fork: false, permissions: { push: true }, default_branch: 'main' };
const ref = (branch, sha) => ({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha } });
const blob = source => ({ type: 'file', path, size: Buffer.byteLength(source), encoding: 'base64',
  sha: childProcess.execFileSync('git', ['hash-object', '--stdin'], {
    input: source, encoding: 'utf8', shell: false, cwd: '/', env: { PATH: process.env.PATH },
    timeout: 5_000, maxBuffer: 4 * 1024,
  }).trim(),
  content: Buffer.from(source).toString('base64') });
const before = blob(original);
const after = blob(proposed);
const sonar = { id: 123, name: 'SonarCloud Code Analysis', app: { id: 12526, slug: 'sonarqubecloud' },
  head_sha: sha, status: 'completed', conclusion: 'success' };
const execFile = childProcess.execFile;
const ignore = () => {};

function github(t) {
  const calls = [];
  const errors = [];
  const state = { repository, base, branch: null, draft: null, runs: [sonar], mode: '100755', extraFiles: [] };
  const writes = () => calls.filter(({ method }) => method !== 'GET');
  const makeDraft = branch => ({ number: pr.number, state: 'open', draft: true, user: owner,
    base: { repo: repository, ref: 'main', sha: base }, head: { repo: repository, ref: branch, sha } });

  function respond({ endpoint, method, body, paginated }) {
    if (endpoint === 'user') return owner;
    if (endpoint === `repos/${repo}`) return state.repository;
    assert.ok(endpoint.startsWith(`repos/${repo}/`), endpoint);
    const route = endpoint.slice(`repos/${repo}/`.length);
    if (method === 'POST' && route === 'git/refs') {
      state.branch = body.ref.slice('refs/heads/'.length);
      return ref(state.branch, base);
    }
    if (method === 'PUT' && route === `contents/${path}`) {
      return { content: after, commit: { sha, parents: [{ sha: base }] } };
    }
    if (method === 'POST' && route === 'pulls') return (state.draft = makeDraft(body.head));
    assert.equal(method, 'GET');
    if (route === 'git/ref/heads/main') return ref('main', state.base);
    if (state.branch && route === `git/ref/heads/${state.branch}`) return ref(state.branch, sha);
    if (route === `pulls/${pr.number}`) return state.latest ?? state.draft;
    if (route === 'pulls?state=open&base=main&per_page=100') {
      assert.ok(paginated);
      return [[], state.draft ? [state.draft] : []];
    }
    if (route === `commits/${sha}/check-runs?filter=all&per_page=100`) {
      assert.ok(paginated);
      if (state.moveHead) state.latest = { ...state.draft, head: { ...state.draft.head, sha: moved } };
      return [{ check_runs: [] }, { check_runs: state.runs }];
    }
    if (route === `compare/${base}...${sha}?per_page=1`) return { status: 'ahead', merge_base_commit: { sha: base },
      files: [{ filename: path, status: 'modified', sha: after.sha }, ...state.extraFiles] };
    for (const [commit, content, digit] of [[base, before, '1'], [sha, after, '3']]) {
      const tree = digit.repeat(40);
      const sub = String(+digit + 1).repeat(40);
      if (route === `git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
      if (route === `git/trees/${tree}`) return { sha: tree, tree: [{ path: 'src', type: 'tree', mode: '040000', sha: sub }] };
      if (route === `git/trees/${sub}`) return { sha: sub, tree: [{ ...content, path: 'exporter.mjs', type: 'blob', mode: state.mode }] };
      if (route === `contents/${path}?ref=${commit}`) return content;
    }
    assert.fail(`Unexpected API request: ${method} ${endpoint}`);
  }

  const mock = t.mock.method(childProcess, 'execFile', (program, args, options, callback) => {
    if (program === process.execPath && args[0] === '--experimental-vm-modules') {
      return execFile(program, args, options, callback);
    }
    if (program === 'git') {
      assert.deepEqual(args, ['hash-object', '--stdin']);
      assert.equal(options.shell, false);
      assert.equal(options.cwd, '/');
      assert.deepEqual(options.env, { PATH: process.env.PATH });
      return execFile(program, args, options, callback);
    }
    assert.equal(program, 'gh'); // Never fall through to a real gh or any other command.
    return { stdin: { on: ignore, end(input) {
      queueMicrotask(() => {
        try {
          assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', '--method']);
          const call = { endpoint: args.at(-1), method: args[4], body: input && JSON.parse(input),
            paginated: args.includes('--paginate') && args.includes('--slurp') };
          calls.push(call);
          callback(null, JSON.stringify(respond(call)));
        } catch (error) {
          errors.push(error);
          callback(error);
        }
      });
    } } };
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
    assert.deepEqual(errors, []);
  });
  return { state, calls, writes, makeDraft };
}

test('connect pins a regular exporter; unsafe paths, foreign owners and symlinks are rejected', async t => {
  const { state, calls } = github(t);
  for (const unsafe of ['../exporter.mjs', '/exporter.mjs', 'src/.hidden.mjs', 'src/api-token.mjs']) {
    await assert.rejects(connect(repo, unsafe), /safe relative/);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await connect(repo, path), target);

  state.repository = { ...repository, owner: { ...owner, login: 'foreign-owner' } };
  await assert.rejects(connect(repo, path), /own non-fork repository/);
  state.repository = repository;
  state.mode = '120000';
  calls.length = 0;
  await assert.rejects(connect(repo, path), /regular .mjs file/);
  assert.ok(!calls.some(({ endpoint }) => endpoint.includes('/contents/')));
});

test('publish creates one reviewed file on a branch from the pinned base, then reuses the identical draft', async t => {
  const { state, calls, writes } = github(t);
  assert.deepEqual(await publish(target, proposed, ignore), pr);
  const branch = state.branch;
  assert.match(branch, /^row103\/[0-9a-f-]+$/);
  assert.deepEqual(writes().map(({ method, endpoint, body }) => [method, endpoint, body]), [
    ['POST', `repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: base }],
    ['PUT', `repos/${repo}/contents/${path}`, { branch, message: 'Repair tied exporter pagination',
      sha: before.sha, content: after.content }],
    ['POST', `repos/${repo}/pulls`, { head: branch, base: 'main', draft: true,
      title: 'Repair tied exporter pagination', body: 'Contains the reviewed exporter repair. SonarCloud evidence is required.' }],
  ]);
  calls.length = 0;
  assert.deepEqual(await publish(target, proposed, ignore), pr);
  assert.ok(calls.some(({ endpoint }) => endpoint.endsWith(`/pulls/${pr.number}`)));
  assert.deepEqual(writes(), []);
});

test('publish blocks a moved base or archived read-only repository, and refuses a multi-file commit', async t => {
  const { state, writes } = github(t);
  state.base = moved;
  await assert.rejects(publish(target, proposed, ignore), /default branch changed/);
  state.base = base;
  state.repository = { ...repository, archived: true, permissions: { push: false } };
  await assert.rejects(publish(target, proposed, ignore), /push access/);
  assert.deepEqual(writes(), []);

  state.repository = repository;
  state.extraFiles = [{ filename: 'another.mjs', status: 'modified' }];
  await assert.rejects(publish(target, proposed, ignore), /one-file repair commit/);
  assert.deepEqual(writes().map(({ method }) => method), ['POST', 'PUT']);
});

test('verify binds paginated Sonar evidence to the current owned draft and its exact head', async t => {
  const { state, calls, writes, makeDraft } = github(t);
  const draft = makeDraft('row103/test');
  state.draft = draft;
  const passed = await verify(target, pr);
  assert.deepEqual([passed.ok, passed.sha, passed.checkId], [true, sha, sonar.id]);
  for (const [runs, reason] of [
    [[sonar, { ...sonar, id: 124, head_sha: base }], 'stale'],
    [[{ ...sonar, app: { ...sonar.app, id: 1 } }], 'missing'],
  ]) {
    state.runs = runs;
    const result = await verify(target, pr);
    assert.deepEqual([result.ok, result.reason], [false, reason]);
  }
  state.runs = [sonar];
  for (const invalid of [
    { ...draft, state: 'closed' },
    { ...draft, base: { ...draft.base, sha: moved } },
    { ...draft, head: { ...draft.head, repo: { ...repository, owner: { login: 'foreign-owner' } } } },
  ]) {
    state.draft = invalid;
    calls.length = 0;
    await assert.rejects(verify(target, pr), /no longer matches/);
    assert.ok(!calls.some(({ endpoint }) => endpoint.includes('/check-runs?')));
  }
  state.draft = draft;
  state.moveHead = true; // Change the head only after check-runs are fetched.
  calls.length = 0;
  await assert.rejects(verify(target, pr), /no longer matches/);
  assert.ok(calls.some(({ endpoint }) => endpoint.includes('/check-runs?')));
  assert.deepEqual(writes(), []);
});

test('run returns no proposal for a clean exporter under native replay isolation', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'live-core-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const candidate = join(dir, 'exporter.mjs');
  await writeFile(candidate, original);
  const baseline = await probeCandidate(root, candidate).catch(error => {
    if (error.message !== 'candidate-probe-unavailable') throw error;
    return null;
  });
  if (!baseline) return t.skip('Native probe sandbox is unavailable');
  assert.equal(baseline.exit, 0);
  assert.equal(baseline.probe.ok, true);
  const events = [];
  assert.equal(await run(target, event => {
    assert.doesNotMatch(event, /Replay found/); // Stop before any specialist or repair call.
    events.push(event);
  }), null);
  assert.ok(events.includes('Original exporter passed all replay cases.'));
});
