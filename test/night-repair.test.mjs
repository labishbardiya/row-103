import assert from 'node:assert/strict';
import test from 'node:test';
import { annotationFeedback, checkEvidence } from '../gate.mjs';
import { respond, triage } from '../night-repair.mjs';

const PR = '1544568271201fe1ad9db06b78f500fcc461d2e5';
const BASE = '77fce82d7232424e95e7e5b053bf921a643d951d';
const OTHER = 'a'.repeat(40);
const target = { file: 'sample/exporter.mjs', line: 6, rule: 'javascript:S108' };
const passed = { ok: true, reason: 'passed' };
const sonar = (sha, conclusion, id = 10) => checkEvidence([{
  id, name: 'SonarCloud Code Analysis', app: { id: 12526, slug: 'sonarqubecloud' },
  head_sha: sha, status: 'completed', conclusion,
}], { kind: 'sonar', sha });
const green = { ok: true, reason: 'passed', checks: {
  prSonar: sonar(PR, 'success'), mainSonar: sonar(BASE, 'success', 20),
  prCandidate: passed, mainHarness: passed,
} };
const rejected = checks => ({ ok: false, reason: 'checks-blocked', checks: { ...green.checks, ...checks } });
const failedPR = { ...sonar(PR, 'failure'), annotations: [target] };
const prGate = overrides => rejected({ prSonar: { ...failedPR, ...overrides } });

const blocked = status => ({ status: `blocked-${status}` });

test('exact pinned PR1 failure yields only the structured Sonar target', () => {
  const annotation = annotationFeedback({ path: target.file, start_line: 6, end_line: 7,
    title: 'Untrusted title', message: 'Untrusted prose with javascript%3AS108', raw_details: 'ignored' });
  assert.deepEqual(annotation, { ...target, endLine: 7 });
  assert.deepEqual(triage(prGate({ annotations: [annotation] })), {
    status: 'actionable', check: 'prSonar', checkId: 10, revision: PR, target,
  });
});

test('wrong revisions, invalid check IDs and unpinned PR1 evidence are blocked', () => {
  for (const overrides of [{ sha: OTHER }, { expectedSha: `${PR}\n` }, { checkId: 0 }]) {
    assert.deepEqual(triage(prGate(overrides)), blocked('wrong-revision-or-check'));
  }
  assert.deepEqual(triage(prGate({ sha: OTHER, expectedSha: OTHER })), blocked('unpinned-pr'));
  assert.deepEqual(triage(rejected({ prSonar: failedPR, mainSonar: sonar(OTHER, 'success', 20) })),
    blocked('unpinned-pr'));
});

test('stale or absent checks are pending; unrelated failures are not Sonar repair targets', () => {
  for (const prSonar of [{ ...failedPR, sha: OTHER, reason: 'stale' }, { reason: 'missing' }, undefined]) {
    assert.deepEqual(triage(rejected({ prSonar })), blocked('pending-checks'));
  }
  assert.deepEqual(triage(rejected({ prCandidate: failedPR, mainHarness: failedPR, otherSonar: failedPR })),
    blocked('no-failed-sonar'));
  assert.deepEqual(triage(prGate({ annotations: undefined })), {
    status: 'needs-annotations', check: 'prSonar', checkId: 10, revision: PR,
  });
});

test('a null rule on an otherwise valid annotation needs annotation evidence', () => {
  assert.deepEqual(triage(prGate({ annotations: [{ ...target, rule: null }] })), {
    status: 'needs-annotations', check: 'prSonar', checkId: 10, revision: PR,
  })
})

test('unsupported filenames and malformed rules cannot become repair targets', () => {
  for (const annotation of [
    { ...target, file: 'other.mjs' }, { ...target, file: 'gate.mjs' },
    ...['java:S108', 'javascript:S', 'javascript:S12345678', 'javascript:S108\n']
      .map(rule => ({ ...target, rule })),
  ]) {
    assert.deepEqual(triage(prGate({ annotations: [annotation] })), blocked('no-safe-annotation'));
  }
});

test('untrusted paths are rejected by annotation parsing and cannot bypass triage', () => {
  for (const path of ['../sample/exporter.mjs', '/sample/exporter.mjs', 'sample/./exporter.mjs',
    'sample//exporter.mjs', 'sample\\exporter.mjs']) {
    assert.equal(annotationFeedback({ path, start_line: 6, title: target.rule }), null, path);
    assert.deepEqual(triage(prGate({ annotations: [{ ...target, file: path }] })), blocked('no-safe-annotation'), path);
  }
});

test('real Omega response holds on a failed main check with empty annotations and no token', async t => {
  // node --test isolates this file in its own process; restore the environment for other tests here.
  const token = process.env.SONAR_TOKEN;
  delete process.env.SONAR_TOKEN;
  t.after(() => { if (token !== undefined) process.env.SONAR_TOKEN = token; });
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('Unexpected fetch'); });
  const gate = rejected({ mainSonar: { ...sonar(BASE, 'failure', 20), annotations: [] } });
  assert.deepEqual(triage(gate), {
    status: 'needs-annotations', check: 'mainSonar', checkId: 20, revision: BASE,
  });
  assert.deepEqual(await respond({ gate, task: 'night-repair-test' }), blocked('annotations-unavailable'));
  assert.equal(fetch.mock.callCount(), 0);
});

test('green gate does not act, and invalid task IDs are rejected before triage', async () => {
  assert.deepEqual(triage(green), blocked('no-current-gate-rejection'));
  assert.deepEqual(await respond({ gate: green, task: 'night-repair-test' }), blocked('no-current-gate-rejection'));
  for (const task of [undefined, '', 'bad task', '../escape', 'nested/../../escape']) {
    assert.deepEqual(await respond({ gate: green, task }), blocked('invalid-task'));
  }
});
