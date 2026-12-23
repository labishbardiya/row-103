import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { runGate } from './gate.mjs';
import { bytes, head, json, safeTask, sha as hashBytes } from './shift-local.mjs';
import { replay } from './replay.mjs';
import { createExporter as baseline } from './fixtures/original.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const reference = 'validation-02';
const pinned = '2aefefac84ef05956cfd96a17f03b086bc1facc1c608cb36a74befbf5af2f809';
const prHead = '1544568271201fe1ad9db06b78f500fcc461d2e5';
const mainHead = '77fce82d7232424e95e7e5b053bf921a643d951d';
const web = 'https://github.com/labishbardiya/row-103';
const minute = 60_000;
const interval = 10 * minute;
const duration = 370 * minute;
const keys = ['prSonar', 'mainSonar', 'mainHarness', 'prCandidate'];
const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})(?![\s\S])/.test(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => count(value) && value > 0;
const slug = value => typeof value === 'string' && value.length <= 80 && /^[a-z]+(?:-[a-z0-9]+)*(?![\s\S])/.test(value) ? value : null;
const oneOf = (value, options) => options.includes(value) ? value : null;
const safeError = error => ({
  type: oneOf(error?.name, ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError']) ?? 'Error',
  code: oneOf(error?.code, ['ENOENT', 'EACCES', 'EEXIST', 'EPERM', 'ENOSPC', 'ERR_MODULE_NOT_FOUND', 'ERR_SQLITE_ERROR', 'ABORT_ERR']),
  category: /timeout|timed out/i.test(error?.message ?? '') ? 'timeout' : 'exception',
});
const state = task => join(root, '.row103', task);
const describeError = error => [error.type, error.code, error.category].filter(Boolean).join(' / ');
const humanElapsed = ms => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m ${seconds % 60}s`;
};
const describeCheck = (key, check) => {
  const link = check.checkUrl ?? (check.sha && check.checkId ? `${web}/commit/${check.sha}/checks?check_run_id=${check.checkId}` : null);
  return `${link ? `[${key}](${link})` : key}: ${check.ok ? 'passed' : 'not verified'} (${check.reason}, conclusion ${check.conclusion ?? 'unknown'}). Expected ${check.expectedSha ?? 'unknown'}. Checked ${check.sha ?? 'unknown'}.`;
};

function handover() {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ['handover.mjs', reference, '1'], {
      cwd: root, stdio: 'ignore', timeout: 90_000, killSignal: 'SIGKILL',
    });
    // stdout is Markdown. Only the process outcome is evidence here.
    proc.once('error', reject);
    proc.once('close', (exitCode, signal) => resolve({ exitCode, signal }));
  });
}

export function sweep(cycle, candidate, originalExporter = baseline) {
  const seed = (0x524f5731 ^ Math.imul(cycle, 0x9e3779b9)) >>> 0;
  let rng = seed;
  const n = max => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return (rng >>> 8) % max;
  };
  const counts = { cases: 0, originalFailures: 0, newFailures: 0, candidateCases: 0, exceptions: 0 };
  let example = null;
  for (let i = 0; i < 100; i++) {
    const size = n(25);
    const ties = 1 + n(10);
    const weight = n(6);
    const records = Array.from({ length: size }, (_, j) => ({ id: j + 1, timestamp: 1 + n(ties), tenant: n(5) < weight ? 'night' : 'other' }));
    const options = { tenant: 'night', timeDirection: n(2) ? 'asc' : 'desc', idDirection: n(2) ? 'asc' : 'desc', pageSize: 1 + n(8) };
    counts.cases++;
    for (const [label, exporter] of [['original', originalExporter], ['new', candidate]]) {
      if (!exporter) continue;
      if (label === 'new') counts.candidateCases++;
      let failure;
      try {
        const result = replay(exporter, records, options);
        if (result.ok !== true) failure = { missing: result.missing.length, unexpected: result.unexpected.length,
          duplicates: result.duplicates.length, misordered: result.misordered, loop: result.loop };
      } catch (error) {
        counts.exceptions++;
        failure = { error: safeError(error) };
      }
      if (failure) {
        counts[`${label}Failures`]++;
        if (!example || (label === 'new' && example.label !== 'new')) example = { label, seed, case: i + 1, size, ties, ...options, ...failure };
      }
    }
  }
  return { ...counts, seed, example };
}

export function runPassed({ issues, workers, last, smoke, elapsedMs, completed }) {
  return issues.length === 0 && workers.length > 0 && workers.every(worker => worker.status === 'completed') &&
    last?.validation.ok === true && last.gate.ok === true && (smoke || (elapsedMs >= duration && completed === duration / interval));
}

async function main([id, flag, ...extra]) {
  const smoke = flag === '--smoke';
  const child = `${id}-retry`;
  if (!safeTask(id) || (!smoke && !safeTask(child)) || (flag !== undefined && !smoke) || extra.length) {
    console.error('Usage: node nightwatch.mjs <safe-id> [--smoke]');
    return 2;
  }
  if (existsSync(state(id)) || (!smoke && existsSync(state(child)))) {
    console.error('NightWatch requires unused task IDs.');
    return 2;
  }
  const { shift } = await import('./shift.mjs');
  const integrationSha = head(root);
  if (integrationSha.length !== 40 || !sha(integrationSha)) throw new Error('invalid-integration-head');
  const dir = join(root, 'runs', id);
  mkdirSync(join(root, 'runs'), { recursive: true });
  mkdirSync(dir);
  const logfile = join(dir, 'night-shift.log');
  writeFileSync(logfile, '', { flag: 'wx' });
  const started = new Date().toISOString();
  const start = performance.now();
  const elapsed = () => Math.floor(performance.now() - start);
  const log = (event, data = {}) => appendFileSync(logfile, `${JSON.stringify({ ...data, at: new Date().toISOString(), elapsedMs: elapsed(), event, runId: id, integrationSha })}\n`);
  const totals = { cases: 0, originalFailures: 0, newFailures: 0, candidateCases: 0, exceptions: 0,
    gateFailures: 0, blockedCycles: 0, gaps: 0, missedSlots: 0 };
  const workers = [];
  const issues = [];
  let cycle = 0;
  let last = null;
  let lastStart = null;
  let example = null;
  let finished = false;
  let completed = 0;
  const passed = () => runPassed({ issues, workers, last, smoke, elapsedMs: elapsed(), completed });
  const report = phase => {
    const recommendation = !smoke && phase === 'complete' && passed()
      ? 'Review PR #1 and the run evidence, then explicitly sign off before any promotion.'
      : 'Hold promotion. Review the check SHAs, worker results, and cycle history. Rerun missing verification before human signoff.';
    const lines = [
      '# NightWatch morning report',
      '', `Run: \`${id}\`. Integration commit: \`${integrationSha}\`.`,
      `Mode: ${smoke ? 'smoke (one cycle, no soak certification)' : 'unattended (6h 10m target)'}. State: ${phase}.`,
      `Started: ${started}. Updated: ${new Date().toISOString()}. Elapsed: ${humanElapsed(elapsed())}.`,
      `Completed ${completed} of ${cycle} started cycles. Baseline SQLite failures: ${totals.originalFailures}/${totals.cases}. Monitored PR #1 SQLite failures: ${totals.newFailures}/${totals.candidateCases}.`,
      `Gate failures: ${totals.gateFailures}. Blocked validations: ${totals.blockedCycles}. Gaps over 15 min: ${totals.gaps}. Missed slots: ${totals.missedSlots}. Stress exceptions: ${totals.exceptions}.`,
      '', `## Monitored [PR #1](${web}/pull/1) — ${reference} artifact`,
      'Only the approved PR artifact is eligible for candidate stress tests. The fresh worker is never a substitute.',
      ...(last ? [
        `Cycle ${last.cycle}: gate ${last.gate.ok ? 'passed' : 'blocked'} (${last.gate.reason}). Artifact ${last.validation.ok ? `verified against main ${last.validation.baseHead}, PR ${last.validation.prHead}, and SHA-256 ${last.validation.sha256}` : `blocked (${last.validation.reason})`}.`,
        ...keys.map(key => describeCheck(key, last.gate.checks[key])),
        `Latest sweep (seed ${last.stress.seed}): ${last.stress.cases} baseline cases, ${last.stress.candidateCases} PR candidate cases. Triage: ${last.triage?.status ?? 'not invoked'}.`,
      ] : ['No completed cycle.']),
      ...(example ? [`Reproducible synthetic example: \`${JSON.stringify(example)}\`.`] : []),
      '', '## Fresh run worker — separate integration artifact',
      ...workers.map(worker => `- ${worker.label}: ${worker.status}.${worker.decision ? ` Decision: ${worker.decision}.` : ''}${worker.hash ? ` Repair SHA-256: ${worker.hash}.` : ''}${worker.baseHead ? ` Worker base: ${worker.baseHead}.` : ''}${worker.error ? ` Error: ${describeError(worker.error)}.` : ''}`),
      '', '## Gaps, errors, and triage history',
      ...(issues.length ? issues.map(issue => `- ${issue}`) : ['None recorded.']),
      '', 'See [structured log](./night-shift.log) for all cycle evidence.',
      '', `**Recommendation (human signoff only):** ${recommendation}`, '',
    ];
    const target = join(dir, 'morning-report.md');
    writeFileSync(`${target}.tmp`, lines.join('\n'));
    renameSync(`${target}.tmp`, target);
  };
  const trackGap = (previous, next) => {
    if (!previous) return;
    const gapMs = Math.max(next.mono - previous.mono, next.wall - previous.wall);
    if (gapMs > 15 * minute) {
      totals.gaps++;
      const from = new Date(previous.wall).toISOString(), to = new Date(next.wall).toISOString();
      issues.push(`Gap of ${humanElapsed(gapMs)} from ${from} to ${to}.`);
      log('gap', { gapMs, from, to });
    }
  };
  const clock = () => ({ mono: elapsed(), wall: Date.now() });
  const startWorker = (task, label) => {
    const worker = { task, label, status: 'running', offset: 0, tail: '' };
    workers.push(worker);
    log('worker.start', { label });
    worker.done = (async () => {
      try {
        const result = await shift('start', task);
        worker.status = result?.ok === true ? 'completed' : 'failed';
        worker.hash = sha(result?.repair?.hash);
        worker.baseHead = sha(result?.baseHead);
        worker.decision = decision(result?.decision);
      } catch (error) {
        worker.status = 'failed';
        worker.error = safeError(error);
      }
      if (!finished) {
        collect(worker, log);
        log('worker.result', { label, status: worker.status, hash: worker.hash, baseHead: worker.baseHead, decision: worker.decision, error: worker.error });
      }
    })();
    return worker;
  };
  log('run.start', { mode: smoke ? 'smoke' : 'unattended', pr: 1, started, intervalMs: interval, targetMs: smoke ? null : duration });
  const original = startWorker(id, 'fresh worker');
  let retry;
  const ticker = setInterval(() => {
    for (const worker of workers) collect(worker, log);
    if (!smoke && !retry && elapsed() >= 285 * minute && elapsed() < duration && original.status === 'failed') retry = startWorker(child, 'fresh worker retry');
  }, 2_000);
  report('running');
  const runCycle = async () => {
    const now = clock();
    if (!smoke) trackGap(lastStart, now);
    lastStart = now;
    const current = ++cycle;
    log('cycle.start', { cycle: current });
    let rawGate;
    let gate;
    let triage = null;
    const errors = [];
    const recordError = (stage, error) => {
      if (finished) return;
      const entry = { stage, ...safeError(error) };
      errors.push(entry);
      issues.push(`Cycle ${current} ${stage} error: ${describeError(entry)}.`);
      log('cycle.error', { cycle: current, ...entry });
    };
    try { rawGate = await runGate(1); } catch (error) { recordError('gate', error); }
    if (finished) return;
    gate = gateSummary(rawGate);
    if (!gate.ok) {
      totals.gateFailures++;
      issues.push(`Cycle ${current} gate blocked (${gate.reason}). ${keys.filter(key => !gate.checks[key].ok)
        .map(key => describeCheck(key, gate.checks[key])).join(' ')}`.trim());
    }
    log('gate.result', { cycle: current, ...gate });
    let candidate;
    let validation;
    try {
      const inspected = await handover();
      if (finished) return;
      ({ candidate, validation } = await verifyCandidate(inspected, gate));
    } catch (error) {
      recordError('candidate', error);
      validation = { ok: false, reason: 'verification-exception' };
    }
    if (finished) return;
    if (!validation.ok) {
      totals.blockedCycles++;
      issues.push(`Cycle ${current} PR artifact blocked (${validation.reason}).`);
    }
    log('validation.result', { cycle: current, ...validation });
    const stress = sweep(current, candidate);
    if (stress.newFailures || stress.exceptions) {
      issues.push(`Cycle ${current} sweep (seed ${stress.seed}): ${stress.newFailures} PR candidate failures and ${stress.exceptions} exceptions.`);
    }
    log('stress.result', { cycle: current, ...stress });
    for (const key of Object.keys(stress)) if (key in totals) totals[key] += stress[key];
    if (stress.example && (!example || stress.example.label === 'new')) example = stress.example;
    if (!gate.ok && rawGate?.checks && keys.some(key => rawGate.checks[key]?.ok === false)) {
      try {
        const { respond } = await import('./night-repair.mjs');
        if (finished) return;
        const result = await respond({ gate: rawGate, task: id, report: { cycle: current, validation, stress, totals: { ...totals } }, dir, log: (...args) => {
          if (!finished) log('triage.evidence', { cycle: current, ...triageEvidence(args.find(arg => arg && typeof arg === 'object')) });
        } });
        triage = triageEvidence(result);
      } catch (error) {
        triage = { status: 'exception' };
        recordError('triage', error);
      }
    }
    if (finished) return;
    if (triage) issues.push(`Cycle ${current} triage: ${triage.status}.`);
    completed++;
    last = { cycle: current, gate, validation, stress, triage, errors };
    log('cycle.result', last);
    report('running');
  };
  const stop = new AbortController();
  const interrupted = new Promise(resolve => stop.signal.addEventListener('abort', () => resolve(false), { once: true }));
  const sigint = () => stop.abort('SIGINT');
  const sigterm = () => stop.abort('SIGTERM');
  process.once('SIGINT', sigint);
  process.once('SIGTERM', sigterm);
  let timer;
  const endOnTime = () => {
    const remaining = duration - elapsed();
    if (remaining <= 0) stop.abort('deadline');
    else timer = setTimeout(endOnTime, remaining);
  };
  if (!smoke) endOnTime();
  let active = false;
  let complete = false;
  let nextSlot = 0;
  const skipSlots = until => {
    if (until <= nextSlot) return;
    const missed = until - nextSlot;
    totals.missedSlots += missed;
    issues.push(`Missed ${missed} scheduled cycle start(s), slots ${nextSlot + 1}–${until}.`);
    log('schedule.missed', { firstSlot: nextSlot + 1, lastSlot: until, missed });
    nextSlot = until;
  };
  const attemptCycle = async () => {
    active = true;
    if (await Promise.race([runCycle().then(() => true), interrupted])) active = false;
  };
  try {
    if (smoke) {
      await attemptCycle();
      complete = !active && await Promise.race([original.done.then(() => true), interrupted]);
    } else {
      while (!stop.signal.aborted && elapsed() < duration) {
        const slot = Math.floor(elapsed() / interval);
        if (slot >= duration / interval) break;
        if (slot < nextSlot) {
          // Wait for the next anchored start rather than drifting with cycle runtime.
          await Promise.race([sleep(nextSlot * interval - elapsed(), undefined, { ref: false }), interrupted]);
          continue;
        }
        skipSlots(slot);
        nextSlot++;
        await attemptCycle();
      }
      complete = !active && elapsed() >= duration && (stop.signal.reason === 'deadline' || !stop.signal.aborted);
    }
  } catch (error) {
    const info = safeError(error);
    issues.push(`Run error: ${describeError(info)}.`);
    log('run.error', info);
  } finally {
    clearTimeout(timer);
    clearInterval(ticker);
    process.removeListener('SIGINT', sigint);
    process.removeListener('SIGTERM', sigterm);
    for (const worker of workers) {
      collect(worker, log);
      if (worker.readError) issues.push(`${worker.label} evidence could not be fully read: ${describeError(worker.readError)}.`);
      if (worker.status === 'running') {
        worker.status = 'interrupted';
        log('worker.result', { label: worker.label, status: worker.status });
      }
    }
    if (!smoke) {
      trackGap(lastStart, clock());
      skipSlots(Math.min(duration / interval, Math.floor(elapsed() / interval)));
    }
    finished = true;
    const reason = stop.signal.reason ?? 'run-error';
    if (active) {
      issues.push(`Cycle ${cycle} did not finish (${reason}).`);
      log('cycle.incomplete', { cycle, reason });
    }
    if (!complete) issues.push(`Run interrupted (${reason}).`);
    const phase = !complete || workers.some(worker => worker.status === 'interrupted') ? 'incomplete' : passed() ? 'complete' : 'complete with failures';
    log('run.end', { phase, totals, lastCompletedCycle: last?.cycle ?? null });
    report(phase);
    complete = phase === 'complete';
  }
  return complete ? 0 : 1;
}

// Only typed, allowlisted fields leave worker state. Never copy free text or model identifiers.
const nodes = ['input', 'scan', 'investigate', 'repair', 'review', 'verify', 'output'];
const events = ['start', 'resume', 'baseline', 'handoff', 'model_response', 'diagnosis_rejected',
  'repair_started', 'repair_completed', 'repair_reused', 'verify_started', 'decision', 'workflow.started',
  'workflow.step.started', 'workflow.step.retrying', 'workflow.step.waiting', 'workflow.step.finished',
  'workflow.step.failed', 'workflow.checkpointed', 'workflow.subgraph.checkpointed', 'workflow.waiting',
  'workflow.finished', 'workflow.failed'];
const responses = ['Continuation ignores the ID at equal timestamps.',
  'The equal-timestamp continuation uses the wrong ID direction.', 'The first page uses the wrong tie order.',
  'desc/asc', 'asc/desc'];
const decision = value => oneOf(value, ['baseline-blocked', 'invalid-investigator-response', 'candidate-unchanged',
  'repair-blocked', 'invalid-reviewer-response', 'verification-blocked', 'verification-failed',
  'local-verification-passed-sonar-required', 'repair-interrupted-no-receipt', 'repair-receipt-mismatch',
  'checkpoint-input-mismatch', 'workflow-blocked']);
const gateReason = value => oneOf(value, ['invalid-check', 'missing', 'stale', 'not-completed', 'passed', 'failed',
  'non-success', 'github-api-error', 'ineligible-pr', 'uncertain-heads', 'unverified-merge', 'heads-changed',
  'checks-blocked', 'gate-error', 'invalid-pr-number', 'omega-workflow-error']);
const utc = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z(?![\s\S])/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const tokens = value => Object.fromEntries(['input_tokens', 'output_tokens']
  .filter(key => count(value?.[key])).map(key => [key, value[key]]));

export function workerEvidence(row) {
  if (!events.includes(row?.event)) return null;
  const out = { event: row.event };
  for (const key of ['nodeId', 'from', 'to']) if (nodes.includes(row[key])) out[key] = row[key];
  if (utc(row.timestamp)) out.timestamp = row.timestamp;
  if (positive(row.pid)) out.pid = row.pid;
  if (Array.isArray(row.completedNodeIds)) out.completedNodeIds = row.completedNodeIds.filter(node => nodes.includes(node));
  if (typeof row.checkpointId === 'string' && /^workflow_checkpoint_[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}(?![\s\S])/i.test(row.checkpointId) &&
      row.checkpointId.startsWith('workflow_checkpoint_')) out.checkpointId = row.checkpointId;
  if (sha(row.hash)) out.hash = row.hash;
  const usage = tokens(row.usage), repairUsage = tokens(row.repair?.usage);
  if (Object.keys(usage).length) out.usage = usage;
  if (sha(row.repair?.hash)?.length === 64) {
    out.repair = { hash: row.repair.hash };
    if (Object.keys(repairUsage).length) out.repair.usage = repairUsage;
  }
  if (responses.includes(row.response) || row.response === null) out.response = row.response;
  if (responses.slice(-2).includes(row.priority)) out.priority = row.priority;
  for (const key of ['ok', 'accepted']) if (typeof row[key] === 'boolean') out[key] = row[key];
  const status = oneOf(row.status, ['succeeded', 'failed', 'skipped', 'waiting']);
  if (status) out.status = status;
  if (decision(row.decision)) out.decision = row.decision;
  return out;
}

export function triageEvidence(value) {
  const out = { status: slug(value?.status) ?? 'unclassified' };
  if (decision(value?.decision)) out.decision = value.decision;
  if (keys.includes(value?.check)) out.check = value.check;
  for (const key of ['checkId', 'line', 'attempts']) if (positive(value?.[key])) out[key] = value[key];
  for (const key of ['revision', 'hash']) if (sha(value?.[key])) out[key] = value[key];
  for (const key of ['requiresFreshSonar', 'requiresFullTests']) if (typeof value?.[key] === 'boolean') out[key] = value[key];
  return out;
}

function collect(worker, log) {
  let fd;
  try {
    fd = openSync(join(state(worker.task), 'events.jsonl'), 'r');
    const buffer = Buffer.alloc(64 * 1024);
    for (let block = 0; block < 16; block++) {
      const size = readSync(fd, buffer, 0, buffer.length, worker.offset);
      if (!size) break;
      worker.offset += size;
      const lines = (worker.tail + buffer.toString('utf8', 0, size)).split('\n');
      worker.tail = lines.pop();
      if (worker.tail.length > 256_000) worker.tail = '';
      for (const line of lines) {
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const safe = workerEvidence(row);
        if (safe) {
          const { event, ...data } = safe;
          log(event, { worker: worker.label, ...data });
        }
      }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && !worker.readError) {
      worker.readError = safeError(error);
      log('worker.evidence.error', { worker: worker.label, ...worker.readError });
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function gateSummary(raw) {
  const checks = Object.fromEntries(keys.map(key => {
    const value = raw?.checks?.[key];
    return [key, {
      ok: value?.ok === true,
      reason: gateReason(value?.reason) ?? (value ? 'unclassified' : 'missing'),
      conclusion: oneOf(value?.conclusion, ['success', 'failure', 'cancelled', 'timed_out', 'skipped', 'neutral', 'action_required', 'stale', 'startup_failure']),
      checkId: positive(value?.checkId) ? value.checkId : null,
      expectedSha: sha(value?.expectedSha), sha: sha(value?.sha),
      checkUrl: typeof value?.checkUrl === 'string' && /^https:\/\/github\.com\/labishbardiya\/row-103\/actions\/runs\/\d+(?:\/job\/\d+)?(?![\s\S])/.test(value.checkUrl) ? value.checkUrl : null,
    }];
  }));
  return { ok: raw?.ok === true && keys.every(key => checks[key].ok), reason: gateReason(raw?.reason) ?? (raw ? 'unclassified' : 'unavailable'), checks };
}

const blocked = reason => ({ ok: false, reason });

export function validatePins(gate, handoff, loadReport) {
  if (gate?.ok !== true) return blocked('gate-not-passed');
  if (keys.some(key => gate.checks?.[key]?.expectedSha !== (key.startsWith('pr') ? prHead : mainHead))) {
    return blocked('gate-head-mismatch');
  }
  if (handoff.exitCode !== 0 || handoff.signal) return blocked(handoff.signal ? 'handover-terminated' : 'handover-rejected');
  const report = loadReport();
  if (report?.baseHead !== mainHead) return blocked('report-main-head-mismatch');
  if (report.repair?.hash !== pinned) return blocked('report-repair-hash-mismatch');
  return { ok: true, source: reference, pr: 1, baseHead: mainHead, prHead, sha256: pinned };
}

async function verifyCandidate(inspected, gate) {
  const validation = validatePins(gate, inspected, () => json(join(state(reference), 'report.json')));
  if (!validation.ok) return { validation };
  const data = bytes(join(state(reference), 'candidate', 'exporter.mjs'));
  if (hashBytes(data) !== pinned) return { validation: blocked('candidate-byte-mismatch') };
  const { createExporter } = await import(`data:text/javascript;base64,${data.toString('base64')}`);
  if (typeof createExporter !== 'function') return { validation: blocked('candidate-export-missing') };
  return { candidate: createExporter, validation };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(`NightWatch stopped: ${JSON.stringify(safeError(error))}`);
    process.exit(1);
  }
}
