import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ensureWorker, fingerprint, INTERVAL, mainSonar, portableNight, runSlot, runSlots, writeReport } from '../portable-night.mjs';
import { json, lock, sha, store } from '../shift-local.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HEAD = 'a'.repeat(40);
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'row103-portable-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function put(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
}
function worker(root, overrides = {}) {
  const candidatePath = '.row103/demo-work/candidate/exporter.mjs';
  put(join(root, candidatePath), '// synthetic candidate: must NEVER be imported\nthrow new Error("do not import");');
  const report = { task: 'demo-work', baseHead: HEAD, ok: true, summary: { ok: true },
    decision: 'local-verification-passed-sonar-required', candidatePath,
    repair: { hash: sha(readFileSync(join(root, candidatePath))) }, ...overrides };
  put(join(root, '.row103/demo-work/report.json'), report);
  return report;
}
function workerOptions(t) {
  const root = scratch(t), dir = join(root, '.row103/portable-night/demo');
  mkdirSync(dir, { recursive: true });
  return { root, dir, task: 'demo', head: HEAD, stable() {}, run() { assert.fail('unexpected child launch'); } };
}
const check = (overrides = {}) => ({ id: 42, name: 'SonarCloud Code Analysis', head_sha: HEAD,
  app: { id: 12526, slug: 'sonarqubecloud' }, status: 'completed', conclusion: 'success', ...overrides });
const ref = { ref: 'refs/heads/main', object: { type: 'commit', sha: HEAD } };
function publicApi(pages, refs = [ref, ref]) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(Object.keys(options.headers).some(key => /authorization|token|cookie/i.test(key)), false);
    const data = url.includes('/check-runs?') ? pages.shift() : refs.shift();
    return { ok: data !== undefined, json: async () => data };
  };
  return { request, calls };
}

test('public main Sonar is SHA-bound, app-bound and paginated, with no authenticated client', async () => {
  const api = publicApi([{ total_count: 2, check_runs: [check()] },
    { total_count: 2, check_runs: [check({ id: 43, conclusion: 'failure' })] }]);
  const result = await mainSonar(api.request);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'failed');
  assert.equal(result.mainSha, HEAD);
  assert.equal(result.checkId, 43); // never prefer an older green
  assert.equal(api.calls.length, 4);
  assert.match(api.calls[2].url, /page=2$/);
  assert.ok(Date.parse(result.checkedAt));
  const passing = publicApi([{ total_count: 1, check_runs: [check()] }]);
  assert.equal((await mainSonar(passing.request)).ok, true);
});

test('unavailable, incomplete, moving, stale, pending and impostor Sonar evidence holds', async () => {
  assert.equal((await mainSonar(async () => { throw new Error('offline'); })).reason, 'unknown');
  for (const runs of [[], [check({ head_sha: 'b'.repeat(40) })], [check({ status: 'in_progress' })],
    [check({ app: { id: 1, slug: 'sonarqubecloud' } })], [check(), check()]]) {
    const api = publicApi([{ total_count: runs.length, check_runs: runs }]);
    assert.equal((await mainSonar(api.request)).ok, false);
  }
  for (const pages of [[{ check_runs: [] }], [{ total_count: 2, check_runs: [] }]]) {
    assert.equal((await mainSonar(publicApi(pages).request)).reason, 'unknown');
  }
  const moved = publicApi([{ total_count: 1, check_runs: [check()] }],
    [ref, { ...ref, object: { type: 'commit', sha: 'b'.repeat(40) } }]);
  assert.equal((await mainSonar(moved.request)).reason, 'unknown');
});

test('a real Omega tool-only slot sweeps tracked exporters and adapts to the worst failure offline', async () => {
  let guards = 0;
  const options = { root: ROOT, stable() { guards++; }, sonar: async () => ({ ok: false, reason: 'unknown', mainSha: null }) };
  const first = await runSlot({ ...options, index: 1 });
  const second = await runSlot({ ...options, index: 2, previous: first.worst });
  assert.notEqual(first.stress.seed, second.stress.seed);
  for (const item of [first, second]) {
    assert.equal(item.stress.cases, 100);
    assert.equal(item.stress.candidateCases, 100);
    assert.equal(item.stress.newFailures, 0);
    assert.ok(item.stress.originalFailures > 0);
    assert.equal(item.stress.exceptions, 0);
    assert.equal(item.focus.candidatePassed, true);
    assert.equal(item.worst.label, 'original');
    assert.equal(item.sonar.ok, false);
  }
  assert.equal(second.focus.reason, 'previous-worst-failure');
  assert.deepEqual(second.focus.records, first.worst.records);
  assert.equal(second.focus.options.timeDirection, first.worst.options.timeDirection);
  assert.equal(second.focus.options.pageSize, Math.max(1, first.worst.options.pageSize - 1));
  assert.ok(guards >= 10);
});

test('verified completed worker is reused without importing or rerunning its candidate; mutation holds', async t => {
  const options = workerOptions(t);
  const record = worker(options.root);
  const first = await ensureWorker(options);
  assert.equal(first.hash, record.repair.hash);
  assert.deepEqual(await ensureWorker(options), first);
  put(join(options.root, record.candidatePath), '// changed');
  await assert.rejects(ensureWorker(options), /completed-worker-evidence-changed/);
});

test('successful child launch is exactly node shift start semantics and is not repeated', async t => {
  const options = workerOptions(t), calls = [];
  options.run = async (root, mode, task, logfile, onSpawn) => {
    calls.push({ mode, task });
    assert.match(logfile, /worker\.log$/);
    onSpawn(2147483647); // synthetic absent PID, not a real launched process
    worker(root);
    return { code: 0, signal: null };
  };
  await ensureWorker(options);
  await ensureWorker(options);
  assert.deepEqual(calls, [{ mode: 'start', task: 'demo-work' }]);
  assert.equal(json(join(options.dir, 'worker-launch.json')).status, 'launched');
});

test('default launcher executes local Node shift.mjs once, without running any live repair', async t => {
  const options = workerOptions(t);
  delete options.run;
  put(join(options.root, 'shift.mjs'), `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    const [mode, task] = process.argv.slice(2);
    if (mode !== 'start' || task !== 'demo-work') process.exit(2);
    const dir = '.row103/' + task;
    mkdirSync(dir + '/candidate', { recursive: true });
    const source = '// synthetic subprocess candidate';
    writeFileSync(dir + '/candidate/exporter.mjs', source);
    writeFileSync(dir + '/report.json', JSON.stringify({ task, baseHead: '${HEAD}', ok: true,
      summary: { ok: true }, decision: 'local-verification-passed-sonar-required',
      candidatePath: dir + '/candidate/exporter.mjs',
      repair: { hash: createHash('sha256').update(source).digest('hex') } }));
    console.log(JSON.stringify({ mode, task, node: process.versions.node }));
  `);
  await ensureWorker(options);
  await ensureWorker(options);
  const log = readFileSync(join(options.dir, 'worker.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 1);
  assert.deepEqual(JSON.parse(log[0]), { mode: 'start', task: 'demo-work', node: process.versions.node });
});

test('a direct live shift lock also prevents reusing an early report', async t => {
  const options = workerOptions(t);
  worker(options.root);
  put(join(options.root, `.row103/demo-work/running-${process.pid}`), '');
  await assert.rejects(ensureWorker(options), /worker-still-running/);
});

test('interrupted launch without identity/checkpoint holds, never repeats start', async t => {
  const options = workerOptions(t);
  store(join(options.dir, 'worker-launch.json'), { status: 'launching', launcher: 2147483647 });
  await assert.rejects(ensureWorker(options), /ambiguous-worker-launch/);
  store(join(options.dir, 'worker-launch.json'), { status: 'launched', pid: 2147483647 });
  await assert.rejects(ensureWorker(options), /ambiguous-worker-launch/);
});

test('live child holds; dead child resumes checkpoint without redoing a receipted repair', async t => {
  const options = workerOptions(t), childDir = join(options.root, '.row103/demo-work');
  store(join(options.dir, 'worker-launch.json'), { status: 'launched', pid: process.pid });
  await assert.rejects(ensureWorker(options), /worker-still-running/);
  store(join(options.dir, 'worker-launch.json'), { status: 'launched', pid: 2147483647 });
  put(join(childDir, 'identity.json'), {});
  put(join(childDir, 'checkpoint.json'), {});
  put(join(childDir, 'repair-started.json'), {});
  await assert.rejects(ensureWorker(options), /repair-interrupted-no-receipt/);
  const candidate = join(childDir, 'candidate/exporter.mjs');
  put(candidate, '// completed repair');
  put(join(childDir, 'repair-receipt.json'), { hash: sha(readFileSync(candidate)), sessionId: 'synthetic' });
  const calls = [];
  options.run = async (root, mode, task, log, onSpawn) => {
    calls.push({ mode, task }); onSpawn(2147483647); worker(root); return { code: 0 };
  };
  await ensureWorker(options);
  assert.deepEqual(calls, [{ mode: 'resume', task: 'demo-work' }]);
});

test('saved report changes, invalid reports and nonzero workers never become approved', async t => {
  const options = workerOptions(t);
  worker(options.root);
  await ensureWorker(options);
  const path = join(options.root, '.row103/demo-work/report.json');
  const changed = json(path);
  put(path, { ...changed, unexpected: true });
  await assert.rejects(ensureWorker(options), /completed-worker-evidence-changed/);
  put(path, { ...changed, ok: false });
  await assert.rejects(ensureWorker(options), /completed-worker-evidence-changed/);
  const failed = workerOptions(t);
  failed.run = async (root, mode, task, log, onSpawn) => {
    onSpawn(2147483647); worker(root); return { code: 1 };
  };
  await assert.rejects(ensureWorker(failed), /worker-not-verified/);
});

function slotsOptions(t, smoke) {
  const dir = scratch(t);
  let time = Date.parse('2026-01-01T00:00:00Z'), slept = 0;
  const calls = [];
  return { dir, smoke, stable() {}, now: () => time, monotonic: () => time,
    wait: async ms => { time += ms; slept += ms; },
    advance: ms => { time += ms; }, slept: () => slept, calls,
    slot: async ({ index, previous }) => {
      calls.push(index);
      return { stress: { seed: index, newFailures: 0 }, worst: { index, previous: previous?.index } };
    } };
}

test('37 scheduled slots use distinct seeds and at least six observed hours; clock is synthetic only in this unit test', async t => {
  const options = slotsOptions(t, false);
  const slots = await runSlots(options);
  assert.equal(slots.length, 37);
  assert.equal(new Set(slots.map(slot => slot.stress.seed)).size, 37);
  assert.equal(options.slept(), 36 * INTERVAL);
  assert.equal(Date.parse(slots.at(-1).startedAt) - Date.parse(slots[0].startedAt), 36 * INTERVAL);
  assert.ok(slots.slice(1).every(slot => slot.spacingMs === INTERVAL));
  assert.equal(slots[1].worst.previous, 1);
  options.slot = () => assert.fail('completed slot must not run again');
  await runSlots(options);
});

test('smoke is two immediate actual-timestamp passes, not a simulated soak', async t => {
  const options = slotsOptions(t, true);
  options.now = Date.now;
  options.monotonic = () => performance.now();
  const before = Date.now();
  const slots = await runSlots(options);
  assert.deepEqual(options.calls, [1, 2]);
  assert.equal(options.slept(), 0);
  assert.equal(slots[0].lateMs, null);
  assert.ok(slots.every(slot => Date.parse(slot.startedAt) >= before && Date.parse(slot.finishedAt) <= Date.now()));
});

test('interrupted slots are atomic; resume shows gaps, waits conservatively and never backfills', async t => {
  const options = slotsOptions(t, false), normal = options.slot;
  options.slot = async input => {
    if (input.index === 2) throw new Error('synthetic interruption');
    return normal(input);
  };
  await assert.rejects(runSlots(options), /synthetic interruption/);
  assert.equal(json(join(options.dir, 'slot-01.json')).status, 'completed');
  assert.equal(json(join(options.dir, 'slot-02.json')).status, 'running');
  options.advance(3 * INTERVAL);
  options.slot = normal;
  const resumed = await runSlots(options);
  assert.equal(resumed[1].interruptedAttempts.length, 1);
  assert.equal(resumed[1].gapMs, 5 * INTERVAL);
  assert.equal(resumed[1].lateMs, 4 * INTERVAL);
  assert.equal(options.calls.filter(index => index === 1).length, 1);
});

test('duplicate seeds and changed guards stop slot completion', async t => {
  const options = slotsOptions(t, true);
  options.slot = async () => ({ stress: { seed: 1 } });
  await assert.rejects(runSlots(options), /duplicate-slot-seed/);
  assert.equal(json(join(options.dir, 'slot-02.json')).status, 'running');
  const held = slotsOptions(t, true);
  held.slot = async () => { held.stable = () => {}; return { stress: { seed: 1 } }; };
  let checks = 0;
  held.stable = () => { if (++checks > 1) throw new Error('changed'); };
  await assert.rejects(runSlots(held), /changed/);
  assert.equal(json(join(held.dir, 'slot-01.json')).status, 'running');
});

test('fingerprint guards HEAD, index, tracked bytes and required imports; global lock excludes other tasks', t => {
  const root = scratch(t);
  const git = args => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  for (const path of ['sample/exporter.mjs', 'fixtures/original.mjs', 'nightwatch.mjs', 'shift.mjs', 'portable-night.mjs']) put(join(root, path), '// synthetic');
  git(['init', '-q']); git(['add', '.']);
  git(['-c', 'user.name=Offline Test', '-c', 'user.email=offline@example.invalid', 'commit', '-qm', 'fixture']);
  const initial = fingerprint(root);
  put(join(root, 'sample/exporter.mjs'), '// changed');
  assert.notEqual(fingerprint(root).hash, initial.hash);
  git(['add', '.']);
  const staged = fingerprint(root);
  git(['-c', 'user.name=Offline Test', '-c', 'user.email=offline@example.invalid', 'commit', '-qm', 'changed']);
  assert.notEqual(fingerprint(root).head, staged.head);
  git(['rm', '--cached', 'sample/exporter.mjs']);
  assert.throws(() => fingerprint(root), /required-source-not-tracked/);
  const release = lock(root);
  try {
    assert.throws(() => lock(root));
    const output = execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { lock } from ${JSON.stringify(new URL('../shift-local.mjs', import.meta.url).href)};
       try { lock(${JSON.stringify(root)}); process.exitCode = 1; }
       catch (error) { process.stdout.write(error.message); }`], { encoding: 'utf8' });
    assert.equal(output, 'task-already-running');
  } finally { release(); }
});

test('human report labels smoke, holds unknown checks and interruptions, and never approves a fresh repair', t => {
  const dir = scratch(t), start = Date.parse('2026-01-01T00:00:00Z');
  const state = { task: 'synthetic', smoke: false, startedAt: new Date(start).toISOString(),
    identity: { head: HEAD }, sessions: [{ mode: 'start', at: new Date(start).toISOString() }] };
  const slots = Array.from({ length: 37 }, (_, i) => ({ index: i + 1,
    startedAt: new Date(start + i * INTERVAL).toISOString(), finishedAt: new Date(start + i * INTERVAL + 1).toISOString(),
    gapMs: i ? INTERVAL : null, spacingMs: i ? INTERVAL : null, lateMs: 0, interruptedAttempts: [],
    stress: { seed: i + 1, newFailures: 0, originalFailures: 1, exceptions: 0 },
    sonar: { ok: true, reason: 'passed', mainSha: HEAD }, focus: { candidatePassed: true } }));
  assert.equal(writeReport(dir, state, slots, 'held'), false);
  assert.equal(writeReport(dir, state, slots, 'complete'), true);
  let text = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.match(text, /Fresh repair is NOT Sonar-approved/);
  assert.match(text, /Broken-baseline failures: 37/);
  slots[0].sonar = { ok: false, reason: 'unknown', mainSha: null };
  assert.equal(writeReport(dir, state, slots, 'complete'), false); // a later green cannot erase an unknown
  slots[0].sonar.ok = true;
  slots[1].interruptedAttempts.push(slots[1].startedAt);
  state.sessions.push({ mode: 'resume', at: slots[1].startedAt });
  assert.equal(writeReport(dir, state, slots, 'complete'), false);
  state.smoke = true;
  assert.equal(writeReport(dir, state, slots.slice(0, 2), 'complete'), false);
  text = readFileSync(join(dir, 'report.md'), 'utf8');
  assert.match(text, /SMOKE — 2 immediate distinct passes; NOT QUALIFYING/);
  assert.match(text, /Sessions: start .*resume/);
});

test('invalid CLI/library requests reject before network, workers or state creation', async () => {
  for (const [mode, task, options] of [['start', '../escape'], ['resume', 'demo', { smoke: true }],
    ['wrong', 'demo'], ['start', 'a'.repeat(64)]]) {
    await assert.rejects(portableNight(mode, task, options), /Usage:/);
  }
});
