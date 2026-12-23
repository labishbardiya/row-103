// Node 24; npm ci --ignore-scripts. Live repair also needs the shift.mjs prerequisites
// (Tirion/provider, local Ollama and sandbox-exec or bwrap). No historical pins.
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core/framework';
import { bytes, directory, json, lock, readReceipt, safeTask, sha, stat, store } from './shift-local.mjs';
import { checkEvidence } from './gate.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
export const INTERVAL = 600_000;
const at = () => new Date().toISOString();
const git = (root, args) => execFileSync('/usr/bin/git', args, { cwd: root, encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin' }, maxBuffer: 16 * 1024 * 1024 }).trim();
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};

export function fingerprint(root) {
  const files = git(root, ['ls-files', '-z']).split('\0').filter(Boolean).sort();
  for (const required of ['sample/exporter.mjs', 'fixtures/original.mjs', 'nightwatch.mjs', 'shift.mjs']) {
    if (!files.includes(required)) throw new Error('required-source-not-tracked');
  }
  // Include the runner even while developing it as an untracked, assigned file.
  const paths = [...new Set([...files, 'portable-night.mjs'])];
  return { head: git(root, ['rev-parse', '--verify', 'HEAD']),
    hash: sha(JSON.stringify([git(root, ['ls-files', '--stage', '-z']),
      paths.map(path => [path, stat(join(root, path))?.mode, sha(bytes(join(root, path)))])])) };
}

// Public GETs only: no gh, environment tokens, authorization header or redirects.
export async function mainSonar(request = fetch) {
  let mainSha = null;
  const get = async path => {
    const response = await request(`https://api.github.com/repos/labishbardiya/row-103/${path}`, {
      method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(15_000),
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'row103-portable-night' },
    });
    if (!response.ok) throw new Error('public-api-unavailable');
    return response.json();
  };
  try {
    const ref = await get('git/ref/heads/main');
    mainSha = ref?.object?.sha;
    if (ref.ref !== 'refs/heads/main' || ref.object?.type !== 'commit' || !/^[a-f0-9]{40}$/.test(mainSha)) {
      throw new Error('unknown-main');
    }
    const runs = [];
    for (let page = 1; ; page++) {
      const data = await get(`commits/${mainSha}/check-runs?filter=all&per_page=100&page=${page}`);
      if (!Array.isArray(data?.check_runs) || !Number.isSafeInteger(data.total_count) || data.total_count < 0) {
        throw new Error('unknown-checks');
      }
      runs.push(...data.check_runs);
      if (runs.length === data.total_count) break;
      if (!data.check_runs.length || runs.length > data.total_count || page >= 20) throw new Error('incomplete-checks');
    }
    const again = await get('git/ref/heads/main');
    if (again?.ref !== 'refs/heads/main' || again.object?.type !== 'commit' || again.object.sha !== mainSha) throw new Error('main-moved');
    return { ...checkEvidence(runs, { kind: 'sonar', sha: mainSha }), mainSha, checkedAt: at() };
  } catch {
    return { ok: false, reason: 'unknown', mainSha: /^[a-f0-9]{40}$/.test(mainSha) ? mainSha : null, checkedAt: at() };
  }
}

export function verifiedWorker(root, task, head) {
  const dir = join(root, '.row103', task), path = join(dir, 'report.json');
  if (!stat(path)) return null;
  directory(dir);
  const report = json(path);
  if (report.ok !== true) return null;
  const candidate = report.candidatePath;
  if (report.task !== task || report.baseHead !== head || report.summary?.ok !== true ||
      report.decision !== 'local-verification-passed-sonar-required' ||
      !['candidate', 'candidate-revision'].some(name => candidate === `.row103/${task}/${name}/exporter.mjs`) ||
      !/^[a-f0-9]{64}$/.test(report.repair?.hash) || sha(bytes(join(root, candidate))) !== report.repair.hash) {
    throw new Error('completed-worker-evidence-changed');
  }
  directory(dirname(join(root, candidate)));
  return { task, hash: report.repair.hash, reportHash: sha(bytes(path)), verifiedAt: at() };
}

function launch(root, mode, task, log, onSpawn) {
  return new Promise((resolveExit, reject) => {
    const fd = openSync(log, 'a', 0o600);
    const env = Object.fromEntries(['PATH', 'HOME', 'TMPDIR', 'TIRION_HOME', 'ROW103_PROFILE', 'ROW103_MODEL']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    let child;
    try {
      child = spawn(process.execPath, ['shift.mjs', mode, task], { cwd: root, env, stdio: ['ignore', fd, fd] });
    } finally { closeSync(fd); }
    child.once('error', reject);
    child.once('spawn', () => {
      try { onSpawn(child.pid); } catch (error) { child.kill(); reject(error); }
    });
    child.once('close', (code, signal) => resolveExit({ code, signal }));
  });
}

export async function ensureWorker({ root, dir, task, head, stable, run = launch }) {
  const child = `${task}-work`, childDir = join(root, '.row103', child);
  const intent = join(dir, 'worker-launch.json'), saved = join(dir, 'worker-verified.json');
  const old = stat(intent) ? json(intent) : null;
  stable();
  // Even a completed report may precede child exit: never overlap a live worker,
  // including a shift started directly rather than through this wrapper.
  let childRunning = false;
  if (stat(childDir)) {
    directory(childDir);
    childRunning = readdirSync(childDir).some(name => alive(Number(/^running-([1-9]\d*)$/.exec(name)?.[1])));
  }
  if (childRunning || (old && (alive(old.pid) || (old.status === 'launching' && alive(old.launcher))))) {
    throw new Error('worker-still-running');
  }
  const verified = verifiedWorker(root, child, head);
  if (stat(saved)) {
    const previous = json(saved);
    if (!verified || verified.hash !== previous.hash || verified.reportHash !== previous.reportHash) {
      throw new Error('completed-worker-evidence-changed');
    }
    return previous;
  }
  if (verified) { store(saved, verified, true); return verified; }
  let mode = 'start';
  if (old) {
    // The spawn/receipt boundary cannot be made transactional. Ambiguity holds,
    // rather than repeating start. shift owns its own lock and repair receipts.
    if (old.status !== 'launched' || !stat(join(childDir, 'identity.json')) || !stat(join(childDir, 'checkpoint.json'))) {
      throw new Error('ambiguous-worker-launch');
    }
    readReceipt(join(childDir, 'repair-started.json'), join(childDir, 'repair-receipt.json'), join(childDir, 'candidate'));
    mode = 'resume';
  } else if (stat(childDir)) throw new Error('child-task-already-exists');
  store(intent, { status: 'launching', launcher: process.pid, mode, at: at() });
  const outcome = await run(root, mode, child, join(dir, 'worker.log'), pid => {
    store(intent, { status: 'launched', pid, mode, at: at() });
  });
  stable();
  const result = verifiedWorker(root, child, head);
  if (outcome.code !== 0 || outcome.signal || !result) throw new Error('worker-not-verified');
  store(saved, result, true);
  return result;
}

export async function runSlot({ root, index, previous, stable, sonar = mainSonar }) {
  stable();
  // Only these guarded, tracked modules are loaded. Worker candidates are data,
  // never imported here, even when their local verification report is green.
  const [{ sweep }, { replay }, candidate, original] = await Promise.all([
    import(pathToFileURL(join(root, 'nightwatch.mjs'))), import(pathToFileURL(join(root, 'replay.mjs'))),
    import(pathToFileURL(join(root, 'sample/exporter.mjs'))), import(pathToFileURL(join(root, 'fixtures/original.mjs'))),
  ]);
  const evidence = {};
  let worst = null;
  const remember = (label, records, options, result) => {
    if (result.ok) return;
    const severity = result.missing.length + result.unexpected.length + result.duplicates.length +
      Number(result.misordered) + (result.loop ? 100 : 0) + 1;
    const score = severity + (label === 'candidate' ? 10_000 : 0);
    if (!worst || score > worst.score) worst = { label, score, records, options,
      missing: result.missing.length, duplicates: result.duplicates.length,
      unexpected: result.unexpected.length, misordered: result.misordered, loop: result.loop };
  };
  const observe = (factory, label) => records => {
    const exporter = factory(records);
    let options;
    return { page(input) { options ??= { ...input, cursor: null }; return exporter.page(input); },
      close() {
        exporter.close();
        if (options) remember(label, records, options, replay(factory, records, options));
      } };
  };
  const step = (id, execute) => toolStep(id, tool({ name: `portable_${id}`,
    description: `Portable night ${id}; read-only evidence.`, inputSchema: {}, execute }), { arguments: {} });
  const workflow = defineWorkflow({ name: 'portable-night-slot', steps: [inputStep(),
    step('focus', () => {
      stable();
      evidence.focus = previous ? { reason: 'previous-worst-failure', label: previous.label,
        records: previous.records, options: { ...previous.options, pageSize: Math.max(1, previous.options.pageSize - 1) } } :
        { reason: 'initial-mixed-directions', records: Array.from({ length: 24 }, (_, i) =>
          ({ id: i + 1, timestamp: Math.floor(i / 8), tenant: 'night' })),
        options: { tenant: 'night', timeDirection: 'asc', idDirection: 'desc', pageSize: 2 } };
      return evidence.focus;
    }),
    step('sweep', () => {
      stable();
      evidence.stress = sweep(index, observe(candidate.createExporter, 'candidate'), observe(original.createExporter, 'original'));
      for (const [label, factory] of [['candidate', candidate.createExporter], ['original', original.createExporter]]) {
        const { records, options } = evidence.focus;
        const result = replay(factory, records, options);
        remember(label, records, options, result);
        evidence.focus[`${label}Passed`] = result.ok;
      }
      evidence.worst = worst;
      stable();
      return evidence.stress;
    }),
    step('sonar', async () => { stable(); evidence.sonar = await sonar(); stable(); return evidence.sonar; }),
    outputStep('output', { input: '{{nodes.sonar.content}}' }),
  ] });
  const app = createOmega({ providers: [], tools: workflow.tools, autoTracing: false, journal: false });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, agents: [], journal: false });
  const result = await runner.run(workflow.workflow, { input: { index } });
  if (result.status !== 'succeeded') throw new Error('slot-workflow-failed');
  stable();
  return evidence;
}

export async function runSlots({ root, dir, smoke, stable, slot = runSlot, now = Date.now,
  monotonic = () => performance.now(), wait = sleep, update = () => {} }) {
  const total = smoke ? 2 : 37, completed = [];
  let lastMono = null;
  for (let index = 1; index <= total; index++) {
    stable();
    const path = join(dir, `slot-${String(index).padStart(2, '0')}.json`);
    const old = stat(path) ? json(path) : null;
    if (old?.status === 'completed') {
      if (old.index !== index || completed.some(item => item.stress.seed === old.stress.seed)) throw new Error('invalid-slot-evidence');
      completed.push(old);
      // Across processes, conservatively wait a full real interval next time.
      lastMono = monotonic();
      continue;
    }
    const previous = completed.at(-1);
    const due = previous ? Date.parse(previous.startedAt) + INTERVAL : now();
    if (!smoke && previous) {
      while (now() < due || monotonic() < lastMono + INTERVAL) {
        if (now() < Date.parse(previous.startedAt)) throw new Error('clock-moved-backwards');
        await wait(Math.min(Math.max(due - now(), lastMono + INTERVAL - monotonic()), 30_000));
        stable();
      }
    }
    const spacingMs = previous ? Math.floor(monotonic() - lastMono) : null;
    lastMono = monotonic();
    const started = now();
    if (previous && started < Date.parse(previous.startedAt)) throw new Error('clock-moved-backwards');
    const running = { index, status: 'running', startedAt: new Date(started).toISOString(),
      interruptedAttempts: [...(old?.interruptedAttempts ?? []), ...(old ? [old.startedAt] : [])],
      gapMs: previous ? started - Date.parse(previous.startedAt) : null, spacingMs,
      lateMs: smoke ? null : Math.max(0, started - due) };
    store(path, running);
    update(completed, running);
    const evidence = await slot({ root, index, previous: previous?.worst, stable });
    stable();
    if (completed.some(item => item.stress.seed === evidence.stress.seed)) throw new Error('duplicate-slot-seed');
    const result = { ...running, ...evidence, status: 'completed', finishedAt: new Date(now()).toISOString() };
    store(path, result);
    completed.push(result);
    update(completed);
  }
  return completed;
}

export function writeReport(dir, state, slots, phase, reason = null) {
  const last = slots.at(-1), elapsed = slots.length > 1 ? Date.parse(last.startedAt) - Date.parse(slots[0].startedAt) : 0;
  const gaps = slots.filter(slot => slot.gapMs > INTERVAL * 1.5 || slot.interruptedAttempts.length);
  const qualifying = phase === 'complete' && !state.smoke && slots.length === 37 && elapsed >= 36 * INTERVAL && !gaps.length &&
    slots.slice(1).every(slot => slot.spacingMs >= INTERVAL) &&
    slots.every(slot => slot.sonar.ok && slot.stress.newFailures === 0 && slot.stress.exceptions === 0 && slot.focus.candidatePassed);
  const baselineFailures = slots.reduce((sum, slot) => sum + slot.stress.originalFailures, 0);
  const text = ['# Portable night — new evidence', '',
    `Task: ${state.task}. HEAD: ${state.identity.head}.`,
    `Mode: ${state.smoke ? 'SMOKE — 2 immediate distinct passes; NOT QUALIFYING' : '37 passes, at least 10 minutes apart (six hours)'}.`,
    `Started: ${state.startedAt}. Updated: ${at()}. State: ${phase}${reason ? ` (${reason})` : ''}.`,
    `Completed: ${slots.length}/${state.smoke ? 2 : 37}. Observed first-to-last start span: ${elapsed} ms.`,
    `Sessions: ${state.sessions.map(session => `${session.mode} ${session.at}`).join('; ')}.`,
    `Broken-baseline failures: ${baselineFailures}. Monitored source: tracked sample/exporter.mjs, NOT the fresh worker.`,
    `Result: ${qualifying ? 'monitoring complete' : 'HOLD / not qualifying'}. Fresh repair is NOT Sonar-approved; human signoff and its own SHA-bound gate are required.`,
    'Worker: ' + (stat(join(dir, 'worker-verified.json')) ? 'verified locally; receipt retained.' : 'not verified.'), '',
    '| Slot | Started (UTC) | Finished (UTC) | Seed | Gap ms | Late ms | Interrupted attempts | Candidate failures | Main Sonar / SHA |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...slots.map(slot => `| ${slot.index} | ${slot.startedAt} | ${slot.finishedAt} | ${slot.stress.seed} | ${slot.gapMs ?? '-'} | ${slot.lateMs ?? '-'} | ${slot.interruptedAttempts.length} | ${slot.stress.newFailures} | ${slot.sonar.reason} / ${slot.sonar.mainSha ?? 'unknown'} |`),
    '', 'Atomic slot JSON files contain focus, worst failure, API check IDs and timestamps. Resumes never backfill clock time.',
    'This evidence is separate from runs/ and all historical logs. No promotion or external writes are performed.', ''];
  const path = join(dir, 'report.md');
  writeFileSync(`${path}.tmp`, text.join('\n'), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  return qualifying;
}

export async function portableNight(mode, task, { smoke = false, root = ROOT } = {}) {
  if (process.versions.node.split('.')[0] !== '24') throw new Error('node-24-required');
  if (!['start', 'resume'].includes(mode) || !safeTask(task) || !safeTask(`${task}-work`) || (mode === 'resume' && smoke)) {
    throw new Error('Usage: node portable-night.mjs start TASK [--smoke] | resume TASK');
  }
  if (git(root, ['check-ignore', '.row103/portable-night/probe']) !== '.row103/portable-night/probe') throw new Error('state-must-be-ignored');
  const area = join(root, '.row103'), base = join(area, 'portable-night'), dir = join(base, task);
  // Dot-prefixed lock namespace cannot collide with a valid task ID.
  const guard = join(base, '.run-lock');
  for (const path of [area, base, guard]) { if (!stat(path)) mkdirSync(path, { mode: 0o700 }); directory(path); }
  const release = lock(guard);
  let state, slots = [];
  try {
    if (mode === 'start') {
      mkdirSync(dir, { mode: 0o700 });
      state = { task, smoke, startedAt: at(), identity: fingerprint(root), sessions: [] };
      store(join(dir, 'state.json'), state, true);
    } else { directory(dir); state = json(join(dir, 'state.json')); }
    const stable = () => {
      const current = fingerprint(root);
      if (state.task !== task || current.head !== state.identity.head || current.hash !== state.identity.hash) {
        throw new Error('head-or-tracked-files-changed');
      }
    };
    stable();
    state.sessions.push({ mode, at: at() });
    store(join(dir, 'state.json'), state);
    // Recover completed records for an honest report even if worker recovery holds.
    for (let i = 1; i <= (state.smoke ? 2 : 37); i++) {
      const path = join(dir, `slot-${String(i).padStart(2, '0')}.json`);
      if (stat(path) && json(path).status === 'completed') slots.push(json(path));
    }
    writeReport(dir, state, slots, 'worker');
    await ensureWorker({ root, dir, task, head: state.identity.head, stable });
    await runSlots({ root, dir, smoke: state.smoke, stable, update(completed) {
      slots = [...completed]; writeReport(dir, state, slots, 'monitoring');
    } });
    const qualifying = writeReport(dir, state, slots, 'complete');
    return { ok: state.smoke ? slots.length === 2 && slots.every(slot => slot.stress.newFailures === 0 &&
      slot.stress.exceptions === 0 && slot.focus.candidatePassed && slot.sonar.ok) : qualifying,
      report: join(dir, 'report.md'), qualifying };
  } catch (error) {
    // Never include provider output, arbitrary errors, or secrets in the report.
    if (state) writeReport(dir, state, slots, 'held', 'guard, worker, or verification blocked; inspect local evidence');
    throw error;
  } finally { release(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, task, flag, ...extra] = process.argv.slice(2);
  try {
    if (extra.length || (flag !== undefined && (mode !== 'start' || flag !== '--smoke'))) throw new Error('invalid-arguments');
    const result = await portableNight(mode, task, { smoke: flag === '--smoke' });
    console.log(`${result.qualifying ? 'Monitoring complete' : 'Not qualifying / HOLD'}: ${result.report}`);
    process.exitCode = result.ok ? 0 : 1;
  } catch {
    console.error('Portable night held. Use Node 24: node portable-night.mjs start TASK [--smoke] | resume TASK. Inspect .row103/portable-night/TASK/.');
    process.exitCode = 1;
  }
}
