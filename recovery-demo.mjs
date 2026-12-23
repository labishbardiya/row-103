// Controlled drill: the bundled repair replaces a paid model call. The worker,
// Omega checkpoint, interruption, receipt checks and SQLite replay are real.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentWorkflowRunner } from '@future-agi/omega-core';
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from '@future-agi/omega-core/framework';
import { timestampOnlyRegression } from './fixtures/timestamp-only-regression.mjs';
import { FIXTURE, replay, runProbe } from './replay.mjs';
import { bytes, json, readReceipt, saveCandidate, sha, store } from './shift-local.mjs';

const sample = fileURLToPath(new URL('./sample/exporter.mjs', import.meta.url));
const input = { task: 'offline-recovery' };
const marker = 'started.json';
const receipt = 'receipt.json';
const candidate = 'candidate';
const snapshot = 'checkpoint.json';

function validate(dir, hash) {
  const saved = readReceipt(join(dir, marker), join(dir, receipt), join(dir, candidate), input);
  assert.equal(saved?.hash, hash);
  // Execute only the trusted sample, never load code from the scratch directory.
  assert.equal(sha(bytes(sample)), hash);
}

function stage() {
  const partial = replay(timestampOnlyRegression, FIXTURE, { tenant: 'night', pageSize: 2 });
  assert.deepEqual(partial.missing, [103]);
  const source = bytes(sample);
  const hash = sha(source);
  // Exclusive creation makes a repeated stage fail loudly after a restart.
  store(marker, input, true);
  saveCandidate(candidate, source);
  store(receipt, { hash, sessionId: 'bundled_sample' }, true);
  console.log('Rejected incomplete cursor: missing row 103. Staged bundled repair once.');
  return { hash };
}

async function verify({ hash }) {
  validate('.', hash);
  if (process.argv[2] === 'start') {
    process.send('verifying');
    await delay(15000);
    throw new Error('Worker was not interrupted');
  }
  const result = runProbe();
  assert.equal(result.ok, true);
  assert.equal(result.cases, 92);
  validate('.', hash);
  return { hash, cases: result.cases };
}

async function worker(mode) {
  const prepare = tool({ name: 'stage_sample', description: 'Stage the bundled repair',
    inputSchema: { type: 'object', properties: {} }, execute: stage });
  const check = tool({ name: 'check_sample', description: 'Verify the stored receipt and run SQLite cases',
    inputSchema: { type: 'object', properties: { hash: { type: 'string' } }, required: ['hash'] }, execute: verify });
  const { workflow, tools } = defineWorkflow({ name: 'row103-offline-drill', steps: [
    inputStep(), toolStep('stage', prepare, { arguments: {} }),
    toolStep('verify', check, { arguments: { hash: '{{nodes.stage.content.hash}}' } }),
    outputStep('output', { input: '{{nodes.verify.content}}' }),
  ] });
  const app = createOmega({ providers: [], tools, autoTracing: false, journal: false });
  const runner = new AgentWorkflowRunner({ runtime: app.runtime, journal: false, onEvent(event) {
    if (event.kind === 'workflow.checkpointed') store(snapshot, event.checkpoint);
  } });
  if (mode === 'start') return runner.run(workflow, { input });
  const checkpoint = json(snapshot);
  assert.deepEqual(checkpoint.completedNodeIds, ['input', 'stage']);
  assert.deepEqual(checkpoint.nextNodeIds, ['verify']);
  const result = await runner.resume(workflow, { input }, { checkpoint });
  assert.equal(result.status, 'succeeded');
  store('verified.json', result.output, true);
}

async function runWorker(dir, mode) {
  const child = fork(fileURLToPath(import.meta.url), [mode], {
    cwd: dir, env: {}, execArgv: [], timeout: 30000, killSignal: 'SIGKILL',
  });
  let interrupted = false;
  child.once('message', message => {
    if (mode === 'start' && message === 'verifying') interrupted = child.kill('SIGKILL');
  });
  const [code, signal] = await once(child, 'exit');
  if (mode === 'start') {
    assert.ok(interrupted);
    assert.equal(signal, 'SIGKILL');
    console.log(`Stopped worker ${child.pid} during verification. Omega saved input and stage.`);
  } else {
    assert.equal(code, 0);
    console.log(`Replacement worker ${child.pid} resumed verification. All 92 SQLite cases passed.`);
  }
  return child.pid;
}

async function drill() {
  const dir = mkdtempSync(join(tmpdir(), 'row103-recovery-'));
  try {
    console.log('Offline Omega recovery drill · bundled repair · no model calls or live SonarQube scan');
    const stopped = await runWorker(dir, 'start');
    const resumed = await runWorker(dir, 'resume');
    assert.notEqual(stopped, resumed);
    const { hash, cases } = json(join(dir, 'verified.json'));
    validate(dir, hash);
    appendFileSync(join(dir, candidate, 'exporter.mjs'), '\n// changed after verification\n');
    assert.throws(() => validate(dir, hash), /repair-receipt-mismatch/);
    console.log('Modified copy blocked by the repair receipt check.');
    console.log(JSON.stringify({ stopped, resumed, hash, cases, tamperBlocked: true }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.send && ['start', 'resume'].includes(process.argv[2])) await worker(process.argv[2]);
else await drill();
