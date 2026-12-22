import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assessProbe, baselineEvidence, diagnosisForRepair, makeWorkflow, modelChoice } from '../shift.mjs';
import { candidateHash, json, parseRepair, readReceipt, safeTask, store } from '../shift-local.mjs';
import { runProbe } from '../replay.mjs';

function scratch(t) {
  const path = mkdtempSync(join(tmpdir(), 'row103-test-'));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

// Test-only regression fixture: sort on both keys but intentionally resume on timestamp alone.
function timestampOnlyRegression(records) {
  return {
    page({ tenant, timeDirection = 'asc', idDirection = 'asc', pageSize, cursor = null }) {
      const time = timeDirection === 'asc' ? 1 : -1;
      const id = idDirection === 'asc' ? 1 : -1;
      const rows = records.filter(row => row.tenant === tenant &&
        (cursor === null || time * (row.timestamp - cursor.timestamp) > 0))
        .sort((a, b) => time * (a.timestamp - b.timestamp) || id * (a.id - b.id))
        .slice(0, pageSize);
      const last = rows.at(-1);
      return { rows, nextCursor: rows.length === pageSize ? { timestamp: last.timestamp, id: last.id } : null };
    },
    close() {},
  };
}

test('the timestamp-only regression fixture provides the original gap, minimal witness and healthy control', () => {
  const evidence = baselineEvidence(timestampOnlyRegression);
  assert.deepEqual(evidence.original.pages, [[101, 102], [104]]);
  assert.deepEqual(evidence.original.missing, [103]);
  assert.equal(evidence.witness.records.length, 2);
  assert.equal(evidence.noTieControl.ok, true);
  const result = assessProbe({ exit: 1, probe: runProbe(timestampOnlyRegression) }, evidence, 'desc/asc');
  assert.equal(result.ok, false);
  assert.equal(result.matrixCases, 92);
  assert.equal(result.correctionExample.timeDirection, 'desc');
  assert.equal(result.correctionExample.idDirection, 'asc');
});

test('the real exporter supplies the expected first page and passes the no-tie control', () => {
  const evidence = baselineEvidence();
  assert.deepEqual(evidence.firstPage, { expected: [101, 102], actual: [101, 102], matches: true });
  assert.equal(evidence.cases, 92);
  assert.deepEqual(evidence.noTieControl, { ok: true, cases: 16 });
});

test('a contradicted first-page diagnosis is rejected in favor of boundary facts', () => {
  const evidence = baselineEvidence(timestampOnlyRegression);
  const contradicted = 'The first page uses the wrong tie order.';
  const plausible = 'Continuation ignores the ID at equal timestamps.';
  assert.deepEqual(evidence.allowedDiagnoses, [plausible, 'The equal-timestamp continuation uses the wrong ID direction.']);
  const events = [];
  const log = (event, details) => events.push({ event, ...details });
  assert.equal(diagnosisForRepair(evidence, contradicted, log),
    'After boundary ID 101, expected next ID 103; observed no ID on the next page. Diagnose independently from the evidence.');
  assert.equal(events[0].accepted, false);
  assert.deepEqual(events[1], { event: 'diagnosis_rejected', response: contradicted,
    reason: 'first-page-matches-expected', firstPage: { expected: [101, 102], actual: [101, 102], matches: true } });
  assert.equal(diagnosisForRepair(evidence, plausible, log), plausible);
  assert.equal(diagnosisForRepair(evidence, 'unchecked text', log), null);
});

test('production Omega graph builds without making a model call', t => {
  const { graph } = makeWorkflow({ dir: scratch(t) });
  assert.deepEqual(graph.nodes.map(node => node.id), ['input', 'scan', 'investigate', 'repair', 'review', 'verify', 'output']);
  assert.equal(graph.nodes.find(node => node.id === 'verify').config.arguments.priority, '{{nodes.review.content}}');
});

test('the real runner persists and resumes its checkpoint without reaching a model', async t => {
  const dir = scratch(t);
  const input = { task: 'demo', baseHead: 'a'.repeat(40) };
  let checkpoint;
  let scans = 0;
  let modelStarts = 0;
  const attempt = stopAfter => {
    const abort = new AbortController();
    const workflow = makeWorkflow({ dir, factory: timestampOnlyRegression, stable() {}, log(event, details) {
      if (event === 'workflow.step.started' && details.nodeId === 'investigate') {
        modelStarts++;
        throw new Error('test forbids all model calls');
      }
      if (event === 'baseline') scans++;
      if (event === 'workflow.checkpointed' && details.completedNodeIds.includes(stopAfter) && !abort.signal.aborted) {
        checkpoint = json(join(dir, 'checkpoint.json'));
        abort.abort();
      }
    } });
    return { ...workflow, input: { input, signal: abort.signal } };
  };
  const initial = attempt('input');
  await initial.runner.run(initial.graph, initial.input).catch(() => {});
  assert.deepEqual(checkpoint.state.input, input);
  assert.deepEqual(checkpoint.completedNodeIds, ['input']);
  assert.equal(scans, 0);
  const resumed = attempt('scan');
  await resumed.runner.resume(resumed.graph, resumed.input, { checkpoint }).catch(() => {});
  assert.deepEqual(checkpoint.completedNodeIds, ['input', 'scan']);
  assert.equal(scans, 1);
  assert.equal(modelStarts, 0);
});

test('repair intent is exclusive, blocks receipt-less resume and checks the candidate hash', t => {
  const dir = scratch(t);
  const cwd = join(dir, 'candidate');
  const marker = join(dir, 'started.json');
  const receipt = join(dir, 'receipt.json');
  assert.equal(readReceipt(marker, receipt, cwd), null);
  store(marker, { pid: process.pid }, true);
  assert.throws(() => store(marker, {}, true), { code: 'EEXIST' });
  assert.throws(() => readReceipt(marker, receipt, cwd), /repair-interrupted-no-receipt/);
  mkdirSync(cwd);
  const candidate = join(cwd, 'exporter.mjs');
  writeFileSync(candidate, '// test fixture');
  const saved = { sessionId: 'sess_fixture', hash: candidateHash(cwd) };
  store(receipt, saved, true);
  assert.deepEqual(readReceipt(marker, receipt, cwd), saved);
  writeFileSync(candidate, '// changed');
  assert.throws(() => readReceipt(marker, receipt, cwd), /repair-receipt-mismatch/);
  rmSync(candidate);
  symlinkSync(marker, candidate);
  assert.throws(() => candidateHash(cwd), /unsafe-file/);
});

test('only closed model decisions and documented Tirion completion metadata are public', () => {
  assert.equal(modelChoice([{ type: 'text', text: ' desc/asc ' }], ['desc/asc']), 'desc/asc');
  assert.equal(modelChoice('desc/asc plus arbitrary text', ['desc/asc']), null);
  assert.equal(safeTask('a-task_103'), true);
  for (const task of ['.', '../demo', 'a/b', 'x\n', '']) assert.equal(safeTask(task), false);
  const result = { outcome: { status: 'completed' }, exit_code: 0, session_id: 'sess_103', model_steps: 4,
    usage: { input_tokens: 999, session: { input_tokens: 42, output_tokens: 7, cached_input_tokens: 12,
      estimated_usd_micros: 300, subscription_covered_usd_micros: 300, private: 'ignored',
      reasoning_tokens: '5', total_tokens: -1, unknown: 1 } }, final_text: 'ignored' };
  assert.deepEqual(parseRepair(JSON.stringify(result)), { sessionId: 'sess_103', model_steps: 4,
    usage: { input_tokens: 42, output_tokens: 7, cached_input_tokens: 12,
      estimated_usd_micros: 300, subscription_covered_usd_micros: 300 } });
  delete result.usage.session;
  assert.deepEqual(parseRepair(JSON.stringify(result)).usage, {});
  result.outcome.status = 'incomplete';
  assert.throws(() => parseRepair(JSON.stringify(result)), /tirion-did-not-complete/);
});
