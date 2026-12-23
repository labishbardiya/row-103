import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

const loopback = '127.0.0.1';
const target = { repo: 'test-owner/test-repo', path: 'src/exporter.mjs' };
const base = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const original = 'TEST original exporter';
const proposed = 'TEST proposed exporter';
const credential = 'TEST private credential';
const pr = { number: 42, url: `https://github.com/${target.repo}/pull/42`, sha };
const checkId = 123;
const checkUrl = `https://github.com/${target.repo}/runs/${checkId}`;

const stub = `
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';

assert.equal(process.env.TEST, '1');
export async function connect(repo, path) {
  assert.deepEqual({ repo, path }, ${JSON.stringify(target)});
  return { repo, path, base: '${base}', branch: 'main', original: '${original}', credential: '${credential}' };
}
export async function run(target, emit) {
  emit('TEST run waiting for release.');
  await once(process.stdin, 'data');
  return '${proposed}';
}
export async function publish(target, proposed) {
  assert.equal(target.original, '${original}');
  assert.equal(proposed, '${proposed}');
  await writeFile('published', proposed, { flag: 'wx' });
  return ${JSON.stringify(pr)};
}
let checks = 0;
export async function verify(target, draft) {
  assert.equal(draft.sha, '${sha}');
  if (++checks === 1) return { ok: false, reason: 'not-completed' };
  return { ok: true, sha: checks === 2 ? draft.sha : '${base}', checkId: ${checkId} };
}
`;

async function freePort() {
  const server = createServer();
  server.listen(0, loopback);
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function startDashboard(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'live-api-test-'));
  let child;
  let closed;
  t.after(async () => {
    if (child) {
      child.kill();
      await closed;
    }
    await rm(cwd, { recursive: true, force: true });
  });
  await mkdir(join(cwd, 'dashboard'));
  await Promise.all([
    copyFile(new URL('../dashboard-server.mjs', import.meta.url), join(cwd, 'dashboard-server.mjs')),
    writeFile(join(cwd, 'dashboard/index.html'), '<title>TEST dashboard</title>'),
    writeFile(join(cwd, 'dashboard/style.css'), '/* TEST dashboard */'),
    writeFile(join(cwd, 'live-core.mjs'), stub),
  ]);

  const port = await freePort();
  const host = `${loopback}:${port}`;
  const origin = `http://${host}`;
  child = spawn(process.execPath, ['dashboard-server.mjs'], { cwd, env: { PORT: String(port), TEST: '1' } });
  closed = new Promise(resolve => child.once('close', resolve));
  let diagnostics = '';
  child.on('error', error => { diagnostics += `${error}\n`; });
  child.stderr.setEncoding('utf8').on('data', chunk => { diagnostics += chunk; });
  const lines = createInterface({ input: child.stdout });
  const ready = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(3000) }).then(([line]) => line),
    closed.then(code => `child exited (${code}): ${diagnostics}`),
  ]);
  assert.equal(ready, `Dashboard: ${origin}/`);

  const send = (path, { method = 'GET', headers, body } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: loopback, port, path, method, headers, signal: AbortSignal.timeout(2000) }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const apiHeaders = { Host: host, Origin: origin, 'X-Row103': '1', 'Content-Type': 'application/json' };
  async function api(action, input, status, overrides = {}) {
    const headers = { ...apiHeaders, ...overrides };
    for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key];
    const res = await send(`/api/${action}`, { method: 'POST', headers, body: JSON.stringify(input) });
    assert.equal(res.status, status, `${action}: ${res.text}`);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.ok(!res.text.includes(credential), 'API must not expose credentials');
    return JSON.parse(res.text);
  }
  return { api, apiHeaders, send, releaseRun: () => child.stdin.end('release'), published: join(cwd, 'published') };
}

async function waitFor(api, label, predicate) {
  const deadline = performance.now() + 3000;
  let state;
  do {
    state = await api('state', {}, 200);
    if (predicate(state)) return state;
    await delay(15);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${label}: ${JSON.stringify(state)}`);
}

test('standalone dashboard restricts GET and requires review before publishing a draft', { timeout: 9000 }, async t => {
  const { api, apiHeaders, send, releaseRun, published } = await startDashboard(t);
  for (const path of ['/', '/index.html?test=1']) {
    const res = await send(path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers['content-type'], /^text\/html\b/);
    assert.equal(res.text, '<title>TEST dashboard</title>');
  }
  assert.equal((await send('/style.css')).text, '/* TEST dashboard */');
  for (const path of ['/dashboard-server.mjs', '/live-core.mjs', '/dashboard/index.html', '/%69ndex.html']) {
    assert.equal((await send(path)).status, 404, path);
  }
  assert.equal((await send('/api/state', { headers: apiHeaders })).status, 405);

  await api('state', {}, 403, { Origin: 'https://example.invalid' });
  await api('state', {}, 403, { 'X-Row103': undefined });
  await api('state', {}, 403, { Host: 'localhost' });
  await api('state', { padding: 'a'.repeat(2048) }, 413);
  const idle = await api('state', {}, 200);
  assert.equal(idle.phase, 'idle');
  for (const invalid of [{ repo: 'not-a-repo' }, { path: '../exporter.mjs' }, { path: '/exporter.mjs' }, { path: 'exporter.js' }]) {
    await api('connect', { ...target, ...invalid, version: idle.version }, 400);
  }
  assert.deepEqual(await api('state', {}, 200), idle);

  await api('connect', { ...target, version: idle.version }, 202);
  const connected = await waitFor(api, 'connection', state => state.phase === 'connected' && !state.busy);
  assert.deepEqual(connected.target, { ...target, base });
  assert.equal(connected.diff, null);
  assert.equal(connected.review, null);
  assert.ok(!JSON.stringify(connected).includes(original));
  await api('publish', { version: connected.version }, 409);
  await api('run', { version: idle.version }, 409);

  await api('run', { version: connected.version }, 202);
  const running = await waitFor(api, 'gated run', state => state.events.some(event => event.message === 'TEST run waiting for release.'));
  assert.equal(running.phase, 'running');
  assert.equal(running.busy, true);
  assert.equal(running.diff, null);
  assert.equal(running.review, null);
  assert.ok(!JSON.stringify(running).includes(original));
  await api('connect', { ...target, version: running.version }, 409);
  releaseRun();

  const review = await waitFor(api, 'review', state => state.phase === 'review' && !state.busy);
  assert.equal(typeof review.review, 'string');
  assert.ok(review.review);
  assert.deepEqual(review.diff, { original, proposed });
  assert.equal((await api('state', { review: review.review }, 200)).diff, null);
  await api('publish', { version: review.version }, 409);
  await api('publish', { version: review.version, review: 'wrong-nonce' }, 409);
  await api('publish', { version: running.version, review: review.review }, 409);
  await assert.rejects(readFile(published), { code: 'ENOENT' });
  assert.equal((await api('state', {}, 200)).pr, null);

  await api('publish', { version: review.version, review: review.review }, 202);
  const draft = await waitFor(api, 'draft', state => state.phase === 'published' && !state.busy);
  assert.deepEqual(draft.pr, pr);
  assert.equal(draft.sonar.status, 'pending');
  assert.equal(await readFile(published, 'utf8'), proposed);
  await api('publish', { version: draft.version, review: review.review }, 409);

  async function recheck(previous) {
    await api('recheck', { version: previous.version }, 202);
    return waitFor(api, 'completed recheck', state => !state.busy && state.version !== previous.version);
  }
  const pending = await recheck(draft);
  assert.deepEqual(pending.sonar, { status: 'pending', message: 'Waiting for a completed Sonar check.' });
  const passed = await recheck(pending);
  assert.deepEqual(passed.sonar, {
    status: 'pass', message: `Sonar passed on the draft commit. (${sha.slice(0, 7)})`, checkId, checkUrl,
  });
  await api('recheck', { version: pending.version }, 409);
  const stale = await recheck(passed);
  assert.deepEqual(stale.sonar, { status: 'blocked', message: 'Sonar evidence does not match the draft commit.' });
});
