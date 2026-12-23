import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentWorkflowRunner, createProviderFromModel } from '@future-agi/omega-core';
import { agent, agentStep, createOmega, defineWorkflow, inputStep, outputStep, tool,
  toolStep } from '@future-agi/omega-core/framework';
import { createExporter } from './fixtures/original.mjs';
import { FIXTURE, historicalCase, replay, runProbe } from './replay.mjs';
import { append, bytes, candidateHash, directory, exec, head, json, lock, parseRepair,
  observeCandidate, probeCandidate, readReceipt, readRevisionReceipt, safeTask, saveCandidate, sha, stat, store } from './shift-local.mjs';
import { challenge } from './challenger.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const MODEL = 'ollama:qwen2.5vl:3b';
const FIRST_PAGE_DIAGNOSIS = 'The first page uses the wrong tie order.';
const DIAGNOSES = [
  'Continuation ignores the ID at equal timestamps.',
  'The equal-timestamp continuation uses the wrong ID direction.',
  FIRST_PAGE_DIAGNOSIS,
];
const PRIORITIES = ['asc/desc', 'desc/asc'];
const GATE = 'Manually promote the candidate to a PR and run node gate.mjs <PR-number>. Do not merge without the separate Sonar gate.';
const REPRO = { tenant: 'night', pageSize: 2, timeDirection: 'asc', idDirection: 'asc' };
const baseSource = 'fixtures/original.mjs';
const nodes = id => `{{nodes.${id}.content}}`;

export function baselineEvidence(factory = createExporter) {
  const probe = runProbe(factory);
  const original = replay(factory, FIXTURE, REPRO);
  const expected = original.expected.slice(0, REPRO.pageSize);
  const actual = original.pages[0];
  const matches = actual.length === expected.length && actual.every((id, i) => id === expected[i]);
  return { cases: probe.cases, failures: probe.failures.length, noTieControl: probe.noTieControl,
    directions: PRIORITIES, original: { options: REPRO, ...original }, witness: probe.witness,
    firstPage: { expected, actual, matches },
    allowedDiagnoses: DIAGNOSES.filter(diagnosis => !matches || diagnosis !== FIRST_PAGE_DIAGNOSIS) };
}

export function modelChoice(content, allowed) {
  const text = typeof content === 'string' ? content :
    Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ? content[0].text : null;
  const answer = typeof text === 'string' ? text.trim() : null;
  return allowed.includes(answer) ? answer : null;
}

export function diagnosisForRepair(evidence, content, log) {
  const response = modelChoice(content, DIAGNOSES);
  const accepted = response !== null && evidence.allowedDiagnoses.includes(response);
  log('model_response', { nodeId: 'investigate', model: MODEL, response, accepted });
  if (accepted || response === null) return response;

  log('diagnosis_rejected', { response, reason: 'first-page-matches-expected', firstPage: evidence.firstPage });
  const { boundary, expected, pages } = evidence.witness;
  const nextExpected = expected[expected.indexOf(boundary) + 1];
  const nextPage = pages[pages.findIndex(page => page.at(-1) === boundary) + 1];
  return `After boundary ID ${boundary}, expected next ID ${nextExpected}; observed ${nextPage?.[0] ?? 'no ID'} on the next page. Diagnose independently from the evidence.`;
}

function example(failure) {
  if (!failure || !Array.isArray(failure.expected) || !Array.isArray(failure.actual) ||
      !failure.expected.every(Number.isSafeInteger) || !failure.actual.every(Number.isSafeInteger)) return null;
  const { timeDirection, idDirection, pageSize } = failure.options ?? {};
  if (![timeDirection, idDirection].every(x => x === 'asc' || x === 'desc') ||
      !Number.isSafeInteger(pageSize)) return null;
  return { timeDirection, idDirection, pageSize, expected: failure.expected, actual: failure.actual };
}

export function assessProbe({ exit, probe }, evidence, priority) {
  const failures = Array.isArray(probe?.failures) ? probe.failures : null;
  const count = failures?.length ?? null;
  const ok = exit === 0 && probe?.ok === true && probe.cases === evidence.cases && count === 0 &&
    probe.witness === null && probe.noTieControl?.ok === true &&
    probe.noTieControl.cases === evidence.noTieControl.cases;
  return { ok, matrixCases: probe?.cases === evidence.cases ? probe.cases : null, failures: count,
    controlCases: probe?.noTieControl?.cases === evidence.noTieControl.cases ? probe.noTieControl.cases : null,
    controlPassed: probe?.noTieControl?.ok === true, reviewerPriority: priority,
    correctionExample: ok ? null : example(failures?.find(f =>
      `${f?.options?.timeDirection}/${f?.options?.idDirection}` === priority)) ??
      example(failures?.[0]) ?? example(evidence.original) };
}

function repairPrompt(evidence, diagnosis) {
  return `Repair only the standalone exporter.mjs in this directory. No git, network, installs, tests, or other file edits. Do not inspect outside this directory.
Contract: synchronous createExporter(records) returns {page, close}. Records have unique integer id, integer timestamp, string tenant. Keep tenant isolation, independently asc/desc timestamp and id directions (default asc), positive safe integer page size, and existing two-key {timestamp,id} cursors in every direction. Start at null and continue exclusively after both keys until a null nextCursor. Keep the public interface and SQLite parameter binding.
Frozen verifier evidence: ${JSON.stringify(evidence)}
Diagnostic guidance: ${diagnosis}
Make the minimal source correction. Verification and the Sonar gate are separate.`;
}

export function makeWorkflow({ task, dir, identity, log, report, stable, factory = createExporter }) {
  const cwd = join(dir, 'candidate');
  const candidate = join(cwd, 'exporter.mjs');
  const marker = join(dir, 'repair-started.json');
  const receipt = join(dir, 'repair-receipt.json');
  const fail = (reason, evidence = {}) => {
    report({ ok: false, decision: reason, ...evidence,
      nextAction: 'Inspect the local evidence; correct manually or start a new task. No promotion.' });
    throw new Error(reason);
  };
  const examiner = agent({ name: 'investigator', model: MODEL, tools: [], instructions:
    'Diagnose the baseline keyset pagination failure from the evidence. Return exactly one of its allowedDiagnoses and nothing else.' });
  const reviewer = agent({ name: 'reviewer', model: MODEL, tools: [], instructions:
    `Choose the mixed timestamp/ID sort directions most likely to catch a partial repair. All checks still run. Respond with exactly ${PRIORITIES.join(' or ')} and no other text.` });
  const scan = tool({ name: 'scan_baseline', description: 'Replay the frozen baseline and find a minimal witness.',
    inputSchema: {}, execute: () => {
      stable();
      const evidence = baselineEvidence(factory);
      log('baseline', { evidence });
      if (!evidence.noTieControl.ok || !evidence.witness) fail('baseline-blocked', { evidence });
      log('handoff', { from: 'scan', to: 'investigate' });
      return evidence;
    } });
  const repair = tool({ name: 'repair_candidate', description: 'Repair one isolated exporter with Tirion.',
    inputSchema: { type: 'object', properties: { evidence: { type: 'object' }, diagnosis: {} },
      required: ['evidence', 'diagnosis'] }, execute: async ({ evidence, diagnosis: content }) => {
      const diagnosis = diagnosisForRepair(evidence, content, log);
      if (!diagnosis) fail('invalid-investigator-response', { evidence });
      log('handoff', { from: 'investigate', to: 'repair' });
      try {
        stable();
        const saved = readReceipt(marker, receipt, cwd, { task, baseHead: identity.baseHead });
        if (saved) {
          log('repair_reused', { repair: saved });
          log('handoff', { from: 'repair', to: 'review' });
          return saved;
        }
        store(marker, { task, baseHead: identity.baseHead, pid: process.pid }, true);
        const tempRoot = realpathSync(tmpdir());
        const fromProject = relative(realpathSync(ROOT), tempRoot);
        if ((fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) || tempRoot.split(sep).includes('.git')) {
          throw new Error('unsafe-repair-temp-directory');
        }
        const repairDir = mkdtempSync(join(tempRoot, 'row103-repair-'));
        let repaired, savedRepair;
        try {
          const exporter = join(repairDir, 'exporter.mjs');
          writeFileSync(exporter, bytes(join(ROOT, baseSource)), { flag: 'wx', mode: 0o600 });
          const before = candidateHash(repairDir);
          log('repair_started', { hash: before });
          const env = {};
          for (const key of ['PATH', 'HOME', 'TIRION_HOME', 'TMPDIR']) {
            if (process.env[key] !== undefined) env[key] = process.env[key];
          }
          env.GIT_CEILING_DIRECTORIES = tempRoot;
          const { stdout } = await exec('tirion', [
            '--build-provider-profile', identity.profile, '--build-base-model', identity.model,
            '--mode', 'build', '--access', 'workspace', '--shell-sandbox', 'required',
            '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
            '--reasoning-effort', 'medium', '--max-model-requests', '12', '--timeout', '210',
            '--format', 'result-json', '--prompt', repairPrompt(evidence, diagnosis),
          ], { cwd: repairDir, env, timeout: 220_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
          const session = parseRepair(stdout);
          const hash = candidateHash(repairDir);
          if (hash === before) fail('candidate-unchanged', { evidence, repair: { hash, ...session } });
          repaired = bytes(exporter);
          if (sha(repaired) !== hash) throw new Error('candidate-hash-mismatch');
          savedRepair = { hash, ...session };
        } finally {
          rmSync(repairDir, { recursive: true, force: true });
        }
        stable();
        mkdirSync(cwd, { mode: 0o700 });
        writeFileSync(candidate, repaired, { flag: 'wx', mode: 0o600 });
        if (candidateHash(cwd) !== savedRepair.hash) throw new Error('candidate-hash-mismatch');
        store(receipt, savedRepair, true);
        log('repair_completed', { repair: savedRepair });
        log('handoff', { from: 'repair', to: 'review' });
        return savedRepair;
      } catch (error) {
        if (error.message === 'candidate-unchanged') throw error;
        fail('repair-blocked', { evidence, correctionExample: example(evidence.original) });
      }
    } });
  const verify = tool({ name: 'verify_candidate', description: 'Run the unchanged verifier on the candidate.',
    inputSchema: { type: 'object', properties: { evidence: { type: 'object' }, repair: { type: 'object' }, priority: {} },
      required: ['evidence', 'repair', 'priority'] }, execute: async ({ evidence, repair, priority: content }) => {
      const priority = modelChoice(content, PRIORITIES);
      if (!priority) fail('invalid-reviewer-response', { evidence, repair });
      const details = { evidence, repair, candidatePath: `.row103/${task}/candidate/exporter.mjs`, reviewerPriority: priority };
      let summary;
      let active = candidate, activeDir = cwd, activeRepair = repair;
      const revisionDir = join(dir, 'candidate-revision');
      const revisionMarker = join(dir, 'revision-started.json');
      const revisionReceipt = join(dir, 'revision-receipt.json');
      try {
        stable();
        if (readReceipt(marker, receipt, cwd, { task, baseHead: identity.baseHead })?.hash !== repair.hash) throw new Error('candidate-hash-mismatch');
        log('verify_started', { hash: repair.hash, priority });
        const pause = Number(process.env.ROW103_DRILL_PAUSE_MS);
        if (Number.isFinite(pause) && pause > 0) await delay(Math.min(pause, 60_000));
        if (candidateHash(cwd) !== repair.hash) throw new Error('candidate-hash-mismatch');
        const check = async () => {
          const observed = await probeCandidate(ROOT, active);
          const historical = assessProbe(observed, evidence, priority);
          const failures = Array.isArray(observed.probe?.failures) ? observed.probe.failures : [];
          const selected = failures.find(f => `${f?.options?.timeDirection}/${f?.options?.idDirection}` === priority) ?? failures[0];
          const trustedCase = historicalCase(selected) ?? { name: 'historical', records: FIXTURE, options: REPRO };
          const deadline = Date.now() + 25_000;
          const independent = await challenge(cases => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error('challenge-deadline');
            return observeCandidate(ROOT, active, cases, Math.min(5000, remaining));
          }, priority, trustedCase);
          if (candidateHash(activeDir) !== activeRepair.hash) throw new Error('candidate-hash-mismatch');
          return { ...historical, ok: historical.ok && independent.ok, independent };
        };
        // Any interrupted revision is ambiguous: never re-run a partially completed edit.
        const saved = readRevisionReceipt(dir, task, repair);
        if (saved) {
          activeDir = revisionDir;
          active = join(activeDir, 'exporter.mjs');
          activeRepair = saved;
          log('revision_reused', { repair: saved });
        }
        summary = await check();
        if (!summary.ok && !saved && summary.independent.reproducible === true) {
          store(revisionMarker, { task, originalHash: repair.hash, pid: process.pid }, true);
          // Preserve the original byte-for-byte before invoking any second attempt.
          const originalDir = join(dir, 'candidate-original');
          saveCandidate(originalDir, bytes(candidate));
          if (candidateHash(originalDir) !== repair.hash) throw new Error('candidate-hash-mismatch');
          const tempRoot = realpathSync(tmpdir());
          const fromProject = relative(realpathSync(ROOT), tempRoot);
          if ((fromProject !== '..' && !fromProject.startsWith(`..${sep}`)) || tempRoot.split(sep).includes('.git')) {
            throw new Error('unsafe-repair-temp-directory');
          }
          const revisionWork = mkdtempSync(join(tempRoot, 'row103-revision-'));
          try {
            writeFileSync(join(revisionWork, 'exporter.mjs'), bytes(candidate), { flag: 'wx', mode: 0o600 });
            const env = {};
            for (const key of ['PATH', 'HOME', 'TIRION_HOME', 'TMPDIR']) {
              if (process.env[key] !== undefined) env[key] = process.env[key];
            }
            env.GIT_CEILING_DIRECTORIES = tempRoot;
            const structured = { cases: summary.independent.cases, failures: summary.independent.failures,
              counterexample: summary.independent.counterexample };
            log('revision_started', { originalHash: repair.hash, evidence: structured });
            const { stdout } = await exec('tirion', [
              '--build-provider-profile', identity.profile, '--build-base-model', identity.model,
              '--mode', 'build', '--access', 'workspace', '--shell-sandbox', 'required',
              '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
              '--reasoning-effort', 'medium', '--max-model-requests', '12', '--timeout', '210',
              '--format', 'result-json', '--prompt', repairPrompt(structured, 'Correct the independently reproduced behavioral counterexample.'),
            ], { cwd: revisionWork, env, timeout: 220_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 });
            const session = parseRepair(stdout);
            const hash = candidateHash(revisionWork);
            if (hash === repair.hash) throw new Error('revision-unchanged');
            stable();
            saveCandidate(revisionDir, bytes(join(revisionWork, 'exporter.mjs')));
            if (candidateHash(revisionDir) !== hash) throw new Error('candidate-hash-mismatch');
            activeRepair = { hash, ...session, originalHash: repair.hash };
            store(revisionReceipt, activeRepair, true);
            log('revision_completed', { repair: activeRepair });
          } finally { rmSync(revisionWork, { recursive: true, force: true }); }
          activeDir = revisionDir;
          active = join(activeDir, 'exporter.mjs');
          summary = await check();
        }
        if (activeDir === revisionDir) {
          if (candidateHash(join(dir, 'candidate-original')) !== repair.hash || activeRepair.originalHash !== repair.hash) {
            throw new Error('original-candidate-mismatch');
          }
          details.originalRepair = repair;
          details.repair = activeRepair;
          details.candidatePath = `.row103/${task}/candidate-revision/exporter.mjs`;
        }
        if (candidateHash(cwd) !== repair.hash) throw new Error('candidate-hash-mismatch');
        stable();
      } catch {
        fail('verification-blocked', { ...details, correctionExample: example(evidence.original) });
      }
      if (!summary.ok) fail('verification-failed', { ...details, summary });
      const decision = { ok: true, decision: 'local-verification-passed-sonar-required', ...details, summary, nextAction: GATE };
      report(decision);
      return decision;
    } });
  const workflow = defineWorkflow({ name: 'row103-night-shift-v1', steps: [inputStep(),
    toolStep('scan', scan, { arguments: {} }),
    agentStep('investigate', examiner, { inline: true, input: `Baseline evidence: ${nodes('scan')}` }),
    toolStep('repair', repair, { arguments: { evidence: nodes('scan'), diagnosis: nodes('investigate') } }),
    agentStep('review', reviewer, { inline: true,
      input: `Baseline evidence: ${nodes('scan')}\nRepair SHA-256: {{nodes.repair.content.hash}}` }),
    toolStep('verify', verify, { arguments: { evidence: nodes('scan'), repair: nodes('repair'), priority: nodes('review') } }),
    outputStep('output', { input: nodes('verify') }),
  ] });
  const app = createOmega({ providers: [createProviderFromModel(MODEL)], tools: workflow.tools,
    autoTracing: false, journal: false, maxModelCalls: 1, modelRetry: false });
  return { graph: workflow.workflow, runner: new AgentWorkflowRunner({ runtime: app.runtime,
    agents: [examiner.spec, reviewer.spec], journal: false,
    stepHooks: { agentRunOptions: () => ({ deadline: { inMs: 60_000 },
      deadlineFinishNudge: false, modelSettings: { maxOutputTokens: 96 } }) },
    onEvent(event) {
      const { kind, nodeId, step } = event;
      if (kind === 'workflow.model.stream' || kind === 'workflow.superstep.started') return;
      if (kind === 'workflow.checkpointed') {
        store(join(dir, 'checkpoint.json'), event.checkpoint);
        log(kind, { checkpointId: event.checkpoint.id, completedNodeIds: event.checkpoint.completedNodeIds });
        return;
      }
      log(kind, { nodeId, status: step?.status });
      if (kind === 'workflow.step.finished' && nodeId === 'review') {
        const response = modelChoice(step?.output?.content, PRIORITIES);
        log('model_response', { nodeId, model: MODEL, response, accepted: response !== null });
        if (response) log('handoff', { from: nodeId, to: 'verify' });
      }
    },
  }) };
}

export async function shift(mode, task) {
  if (!['start', 'resume'].includes(mode) || !safeTask(task)) throw new Error('invalid-invocation');
  if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('node-24-required');
  const state = join(ROOT, '.row103');
  const dir = join(state, task);
  const meta = join(dir, 'identity.json');
  const baselineHash = () => sha(Buffer.concat(['shift.mjs', 'shift-local.mjs', baseSource, 'replay.mjs', 'challenger.mjs']
    .map(path => Buffer.from(sha(bytes(join(ROOT, path)))))));
  const baseHead = head(ROOT);
  if (mode === 'start' && !stat(state)) {
    try { mkdirSync(state, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  directory(state);
  if (mode === 'start') mkdirSync(dir, { mode: 0o700 });
  directory(dir);
  const release = lock(dir);
  try {
    const identity = mode === 'start' ? { task, baseHead, fingerprint: baselineHash(),
      profile: process.env.ROW103_PROFILE || 'openai-codex', model: process.env.ROW103_MODEL || 'gpt-6.2-sol' } : json(meta);
    const stable = () => {
      if (identity.task !== task || identity.baseHead !== head(ROOT) || identity.fingerprint !== baselineHash()) {
        throw new Error('base-or-workflow-changed');
      }
    };
    stable();
    if (mode === 'start') store(meta, identity, true);
    const log = (event, details = {}) => append(join(dir, 'events.jsonl'), {
      timestamp: new Date().toISOString(), task, pid: process.pid, baseHead, event, ...details });
    let decision;
    const report = result => {
      const record = { task, baseHead, ...result };
      store(join(dir, 'report.json'), record);
      decision = record;
      log('decision', { decision: record.decision, ok: record.ok, summary: record.summary,
        candidatePath: record.candidatePath, nextAction: record.nextAction });
      return record;
    };
    log(mode);
    try {
      const checkpoint = mode === 'resume' ? json(join(dir, 'checkpoint.json')) : null;
      if (checkpoint && (checkpoint.state?.input?.task !== task || checkpoint.state?.input?.baseHead !== baseHead)) {
        throw new Error('checkpoint-input-mismatch');
      }
      if (checkpoint) {
        const repair = readReceipt(join(dir, 'repair-started.json'), join(dir, 'repair-receipt.json'),
          join(dir, 'candidate'), { task, baseHead: identity.baseHead });
        readRevisionReceipt(dir, task, repair);
      }
      const { graph, runner } = makeWorkflow({ task, dir, identity, log, report, stable });
      const result = checkpoint ? await runner.resume(graph, { input: checkpoint.state.input }, { checkpoint }) :
        await runner.run(graph, { input: { task, baseHead } });
      if (result.status === 'succeeded' && result.output?.ok === true) {
        return decision ?? json(join(dir, 'report.json'));
      }
      if (decision?.ok === false) return decision;
      throw new Error('workflow-not-succeeded');
    } catch (error) {
      const known = ['repair-interrupted-no-receipt', 'repair-receipt-mismatch', 'checkpoint-input-mismatch'];
      return report({ ok: false, decision: known.includes(error.message) ? error.message : 'workflow-blocked',
        nextAction: 'Inspect the task log and local setup. Do not promote the candidate.' });
    }
  } finally { release(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 4 || !['start', 'resume'].includes(process.argv[2]) || !safeTask(process.argv[3])) {
      throw new Error('Usage: node shift.mjs start|resume <safe-task-id>');
    }
    const { ok, decision, candidatePath, nextAction } = await shift(...process.argv.slice(2));
    console.log(JSON.stringify({ ok, decision, candidatePath, nextAction }));
    process.exitCode = ok ? 0 : 1;
  } catch (error) {
    const safe = ['node-24-required', 'base-or-workflow-changed', 'task-already-running'];
    console.error(error.message.startsWith('Usage:') || safe.includes(error.message) ? error.message : 'Night Shift could not open this task.');
    process.exitCode = 1;
  }
}
