import assert from 'node:assert/strict';
import test from 'node:test';
import { sweep, triageEvidence, validatePins, workerEvidence } from '../nightwatch.mjs';
import { createExporter } from '../sample/exporter.mjs';
import { timestampOnlyRegression } from '../fixtures/timestamp-only-regression.mjs';

const prHead = '1544568271201fe1ad9db06b78f500fcc461d2e5';
const mainHead = '77fce82d7232424e95e7e5b053bf921a643d951d';
const hash = '2aefefac84ef05956cfd96a17f03b086bc1facc1c608cb36a74befbf5af2f809';
const staleHead = 'a'.repeat(40);
const gate = {
  ok: true,
  checks: {
    prSonar: { expectedSha: prHead },
    mainSonar: { expectedSha: mainHead },
    mainHarness: { expectedSha: mainHead },
    prCandidate: { expectedSha: prHead },
  },
};
const handoff = { exitCode: 0, signal: null };
const report = { baseHead: mainHead, repair: { hash } };
const unexpectedReportLoad = () => assert.fail('report must not be loaded');

test('validatePins rejects a stale gate head or nonzero handover before loading the report', () => {
  for (const check of Object.keys(gate.checks)) {
    const staleGate = { ...gate, checks: { ...gate.checks, [check]: { expectedSha: staleHead } } };
    assert.deepEqual(validatePins(staleGate, handoff, unexpectedReportLoad), {
      ok: false, reason: 'gate-head-mismatch',
    }, check);
  }
  assert.deepEqual(validatePins(gate, { ...handoff, exitCode: 1 }, unexpectedReportLoad), {
    ok: false, reason: 'handover-rejected',
  });
});

test('validatePins rejects an invalid report head or repair hash', () => {
  for (const [badReport, reason] of [
    [null, 'report-main-head-mismatch'],
    [{ ...report, baseHead: staleHead }, 'report-main-head-mismatch'],
    [{ ...report, repair: { hash: 'b'.repeat(64) } }, 'report-repair-hash-mismatch'],
  ]) {
    assert.deepEqual(validatePins(gate, handoff, () => badReport), { ok: false, reason });
  }
});

test('validatePins accepts synthetic evidence without accessing handover stdout', () => {
  const outcome = { ...handoff, get stdout() { assert.fail('stdout is not pin evidence'); } };
  assert.deepEqual(validatePins(gate, outcome, () => report), {
    ok: true, source: 'validation-02', pr: 1, baseHead: mainHead, prHead, sha256: hash,
  });
});

test('workerEvidence keeps handoff and token usage but drops unrelated fields', () => {
  assert.deepEqual(workerEvidence({
    event: 'handoff', from: 'investigate', to: 'repair', accepted: true,
    model: 'synthetic-model', prompt: 'synthetic prompt', response: 'synthetic free text',
    usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
    repair: { hash, prompt: 'synthetic repair prompt', usage: { input_tokens: 7, output_tokens: 0, extra: 3 } },
  }), {
    event: 'handoff', from: 'investigate', to: 'repair', accepted: true,
    usage: { input_tokens: 12, output_tokens: 5 },
    repair: { hash, usage: { input_tokens: 7, output_tokens: 0 } },
  });
});

test('triageEvidence preserves the blocked-annotations-unavailable status', () => {
  const status = 'blocked-annotations-unavailable';
  assert.deepEqual(triageEvidence({ status, check: 'prSonar', detail: 'synthetic free text' }), {
    status, check: 'prSonar',
  });
});

test('sweep compares 100 original and repaired cases deterministically and changes seed by cycle', () => {
  const first = sweep(1, createExporter, timestampOnlyRegression);
  assert.deepEqual(sweep(1, createExporter, timestampOnlyRegression), first);
  const second = sweep(2, createExporter, timestampOnlyRegression);
  assert.notEqual(second.seed, first.seed);
  for (const result of [first, second]) {
    assert.equal(result.cases, 100);
    assert.equal(result.candidateCases, 100);
    assert.equal(result.newFailures, 0);
    assert.equal(result.exceptions, 0);
    assert.ok(result.originalFailures > 0);
    assert.equal(result.example?.label, 'original');
    const { missing, unexpected, duplicates, misordered, loop } = result.example;
    assert.ok(missing > 0 || unexpected > 0 || duplicates > 0 || misordered || loop);
  }
});
