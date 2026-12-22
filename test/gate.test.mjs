import assert from 'node:assert/strict';
import test from 'node:test';
import { annotationFeedback, checkEvidence, evaluateGate, mergeMatches, runGate } from '../gate.mjs';

const HEAD = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const NEW_HEAD = 'd'.repeat(40);
const repo = { full_name: 'labishbardiya/row-103' };
const sonar = {
  id: 10, name: 'SonarCloud Code Analysis', app: { id: 12526, slug: 'sonarqubecloud' }, head_sha: HEAD,
  status: 'completed', conclusion: 'success', html_url: 'https://github.com/checks/10',
  details_url: 'https://sonarcloud.io/dashboard?id=row-103',
};
const actions = (name, sha, id) => ({ ...sonar, id, name, head_sha: sha,
  app: { id: 15368, slug: 'github-actions' } });
const candidate = actions('Row 103 candidate', HEAD, 21);
const harness = actions('Row 103 harness', MAIN, 22);
const assess = runs => checkEvidence(runs, { kind: 'sonar', sha: HEAD });

test('Sonar requires both trusted app identifiers and a check for this SHA', () => {
  assert.equal(assess([]).reason, 'missing');
  assert.equal(assess([{ ...sonar, app: { ...sonar.app, id: 1 } }]).reason, 'missing');
  assert.equal(assess([{ ...sonar, app: { ...sonar.app, slug: 'imposter' } }]).reason, 'missing');
  assert.equal(assess([{ ...sonar, head_sha: MAIN }]).reason, 'stale');
  assert.equal(checkEvidence([{ ...sonar, head_sha: MERGE }],
    { kind: 'sonar', sha: HEAD, mergeSha: MERGE }).reason, 'stale');
});

test('Sonar ignores other check names even from the trusted app', () => {
  const other = { ...sonar, id: 11, name: 'Other Sonar Check' };
  assert.equal(assess([other]).reason, 'missing');
  assert.equal(assess([{ ...sonar, name: undefined }]).reason, 'missing');
  assert.equal(assess([{ ...sonar, name: 'SonarCloud code analysis' }]).reason, 'missing');
  const result = assess([{ ...sonar, conclusion: 'failure' }, other]);
  assert.equal(result.reason, 'failed');
  assert.equal(result.checkId, sonar.id);
});

test('only the latest completed success passes; unknown conclusions and pending reruns block', () => {
  assert.equal(assess([sonar]).ok, true);
  assert.equal(assess([sonar]).analysisUrl, sonar.details_url);
  for (const [update, reason] of [
    [{ status: 'queued', conclusion: null }, 'not-completed'],
    [{ conclusion: 'failure' }, 'failed'],
    [{ conclusion: 'neutral' }, 'non-success'],
    [{ conclusion: 'unrecognized' }, 'non-success'],
    [{ head_sha: MAIN }, 'stale'],
  ]) {
    for (const runs of [[sonar, { ...sonar, id: 11, ...update }], [{ ...sonar, id: 11, ...update }, sonar]]) {
      assert.equal(assess(runs).reason, reason);
      assert.equal(assess(runs).ok, false);
    }
  }
});

test('Actions must match app and job name; synthetic merge requires exactly the two current parents', () => {
  const assessCandidate = runs => checkEvidence(runs, { kind: candidate.name, sha: HEAD });
  assert.equal(assessCandidate([{ ...sonar, name: candidate.name }, harness]).reason, 'missing');
  assert.equal(assessCandidate([candidate]).ok, true);
  const commit = { sha: MERGE, parents: [{ sha: MAIN }, { sha: HEAD }] };
  assert.equal(mergeMatches(commit, MERGE, HEAD, MAIN), true);
  assert.equal(mergeMatches(commit, MERGE, NEW_HEAD, MAIN), false);
  assert.equal(mergeMatches({ ...commit, parents: [...commit.parents, { sha: NEW_HEAD }] }, MERGE, HEAD, MAIN), false);
});

test('annotation feedback includes structured file, line and rule but not untrusted prose', () => {
  assert.deepEqual(annotationFeedback({ path: 'sample/exporter.mjs', start_line: 3, end_line: 4,
    message: '\u001b[31m arbitrary instructions javascript%3AS108' }),
  { file: 'sample/exporter.mjs', line: 3, endLine: 4, rule: 'javascript:S108' });
  assert.equal(annotationFeedback({ path: '../secret', start_line: 1 }), null);
  assert.equal(annotationFeedback({ path: 'sample/exporter.mjs', start_line: 0 }), null);
});

function fixture({ merge = null, move = false, fork = false, mergeHead = HEAD,
  prRuns = [sonar, candidate], mainRuns, annotations = [[]] } = {}) {
  const calls = [];
  let reads = 0;
  const api = async path => {
    calls.push(path);
    if (path === 'pulls/1') return { number: 1, state: 'open', merge_commit_sha: merge,
      base: { ref: 'main', sha: MAIN, repo },
      head: { sha: ++reads > 1 && move ? NEW_HEAD : HEAD, repo: fork ? { full_name: 'fork/row-103' } : repo } };
    if (path === 'git/ref/heads/main') return { ref: 'refs/heads/main', object: { type: 'commit', sha: MAIN } };
    if (path === `git/commits/${MERGE}`) return { sha: MERGE, parents: [{ sha: MAIN }, { sha: mergeHead }] };
    if (path === `check-runs/${sonar.id}/annotations?per_page=100`) return annotations;
    const runs = {
      [HEAD]: prRuns,
      [MAIN]: mainRuns ?? [{ ...sonar, id: 20, head_sha: MAIN }, harness],
      [MERGE]: [{ ...candidate, id: 23, head_sha: MERGE }],
    };
    for (const [sha, check_runs] of Object.entries(runs)) {
      if (path === `commits/${sha}/check-runs?filter=all&per_page=100`) return [{ check_runs }];
    }
    throw new Error('Unexpected API path');
  };
  return { api, calls };
}

test('real Omega tool step accepts only with both Sonar and both Actions checks', async () => {
  const { api, calls } = fixture({ merge: MERGE, prRuns: [sonar] });
  const result = await runGate(1, api);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.checks.prSonar.sha, HEAD);
  assert.equal(result.checks.prCandidate.sha, MERGE);
  assert.equal(result.checks.mainHarness.sha, MAIN);
  assert.equal(calls.filter(path => path === 'git/ref/heads/main').length, 2);

  const missing = await evaluateGate(1, fixture({ mainRuns: [{ ...sonar, head_sha: MAIN }] }).api);
  assert.equal(missing.ok, false);
  assert.equal(missing.checks.mainHarness.reason, 'missing');
});

test('the gate blocks when the trusted Sonar app reports only a different check name', async () => {
  const other = { ...sonar, name: 'Other Sonar Check' };
  const { api } = fixture({ prRuns: [other, candidate],
    mainRuns: [{ ...other, id: 20, head_sha: MAIN }, harness] });
  const result = await evaluateGate(1, api);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'checks-blocked');
  assert.equal(result.checks.prSonar.reason, 'missing');
  assert.equal(result.checks.mainSonar.reason, 'missing');
  assert.equal(result.checks.prCandidate.ok, true);
  assert.equal(result.checks.mainHarness.ok, true);
});

test('gate blocks forks, unverified synthetic merges, head changes and GitHub API errors', async () => {
  assert.equal((await evaluateGate(1, fixture({ fork: true }).api)).reason, 'ineligible-pr');
  const staleMerge = fixture({ merge: MERGE, mergeHead: NEW_HEAD, prRuns: [sonar] });
  assert.equal((await evaluateGate(1, staleMerge.api)).reason, 'unverified-merge');
  assert.equal(staleMerge.calls.some(path => path.startsWith(`commits/${MERGE}/`)), false);
  assert.equal((await evaluateGate(1, fixture({ move: true }).api)).reason, 'heads-changed');
  assert.equal((await evaluateGate(1, () => { throw new Error('secret'); })).reason, 'github-api-error');
});

test('only the failing Sonar check ID is used to fetch sanitized annotations', async () => {
  const { api, calls } = fixture({ prRuns: [{ ...sonar, conclusion: 'failure' }, candidate],
    annotations: [[{ path: 'sample/exporter.mjs', start_line: 6, title: 'javascript:S108' }]] });
  const result = await evaluateGate(1, api);
  assert.equal(result.ok, false);
  assert.deepEqual(result.checks.prSonar.annotations,
    [{ file: 'sample/exporter.mjs', line: 6, endLine: 6, rule: 'javascript:S108' }]);
  assert.deepEqual(calls.filter(path => path.includes('/annotations')),
    [`check-runs/${sonar.id}/annotations?per_page=100`]);
});
