import assert from 'node:assert/strict';
import test from 'node:test';
import { decide, githubPages, markdown, remoteEvidence, sonarHints } from '../handover.mjs';
import { sha } from '../shift-local.mjs';

const BASE = 'a'.repeat(40), HEAD = 'b'.repeat(40), OTHER = 'c'.repeat(40);
const TASK = 'demo', TARGET = 'sample/exporter.mjs';
const VERIFIED = 'local-verification-passed-sonar-required';
const DECIDED = '2026-01-02T03:04:05.000Z', GENERATED = '2026-01-02T04:00:00.000Z';
const DATA = Buffer.from('// synthetic exporter fixture\n'), HASH = sha(DATA);
const diff = () => ({ total_commits: 1, base_commit: { sha: BASE }, merge_base_commit: { sha: BASE },
  commits: [{ sha: HEAD }], files: [{ filename: TARGET, status: 'modified' }] });
const pass = (sha, checkId) => ({ ok: true, reason: 'passed', conclusion: 'success', expectedSha: sha, sha, checkId });

function fixture() {
  const summary = { ok: true, failures: 0, matrixCases: 92, controlPassed: true, controlCases: 16 };
  const report = { task: TASK, baseHead: BASE, ok: true, decision: VERIFIED, repair: { hash: HASH },
    evidence: { original: { missing: [103] }, cases: 92, failures: 30, noTieControl: { ok: true, cases: 16 } }, summary };
  const events = [{ event: 'repair_started' }, { event: 'repair_completed', repair: { hash: HASH } },
    { event: 'verify_started', hash: HASH }, { event: 'decision', decision: VERIFIED, ok: true, summary: { ...summary } }]
    .map((event, index) => ({ task: TASK, baseHead: BASE,
      timestamp: new Date(Date.parse(DECIDED) - (3 - index) * 1000).toISOString(), ...event }));
  const gate = { ok: true, checks: { mainSonar: pass(BASE, 1), mainHarness: pass(BASE, 2),
    prSonar: pass(HEAD, 3), prCandidate: pass(HEAD, 4) } };
  return { report, events, gate, remote: { base: BASE, head: HEAD, hash: HASH, diff: diff() } };
}

test('matching evidence passes and names only recorded timestamps and snapshot heads', () => {
  const evidence = fixture();
  const reason = decide(TASK, evidence);
  assert.equal(reason, null);
  const output = markdown(1, evidence, reason, [], GENERATED);
  assert.match(output, /Status:\*\* Verified for human review/);
  assert.ok(output.includes(`**Generated (UTC):** ${GENERATED}`));
  assert.ok(output.includes(`**Recorded local verification (UTC):** ${DECIDED}`));
  assert.ok(output.includes(`| Gate snapshot ref | SHA |`));
  assert.match(output, /No merge performed\.$/);
});

test('stale bases, head snapshots and checked SHAs block', () => {
  for (const [update, expected] of [
    [e => { e.gate.checks.mainSonar.expectedSha = OTHER; }, 'Stale task base'],
    [e => { e.remote.head = OTHER; }, 'Missing or stale live evidence'],
    [e => { e.remote.base = OTHER; }, 'Missing or stale live evidence'],
    [e => { e.gate.checks.prSonar.sha = OTHER; }, 'Missing or stale live evidence'],
    [e => { e.gate.checks.mainHarness.expectedSha = HEAD; }, 'Missing or stale live evidence'],
  ]) {
    const e = fixture();
    update(e);
    assert.equal(decide(TASK, e), expected);
  }
});

test('a different hash, extra change, or malformed compare response cannot pass', () => {
  const e = fixture();
  e.remote.hash = 'd'.repeat(64);
  assert.equal(decide(TASK, e), 'PR exporter hash does not match');
  e.remote.hash = HASH;
  for (const change of [
    { files: [...diff().files, { filename: 'other.mjs', status: 'added' }] },
    { files: { 0: diff().files[0], length: 1 } }, { files: [{ filename: TARGET, status: 'renamed' }] },
    { commits: [{ sha: OTHER }] }, { total_commits: 2 }, { merge_base_commit: { sha: OTHER } },
  ]) {
    e.remote.diff = { ...diff(), ...change };
    assert.equal(decide(TASK, e), 'Expected one exporter change in one commit');
  }
});

test('failed scans, local failures and missing or contradictory checks block', () => {
  for (const [update, expected] of [
    [e => { e.gate.ok = false; e.gate.checks.mainSonar = { ...pass(BASE, 1), ok: false, reason: 'failed' }; }, 'Gate did not pass'],
    [e => { e.gate.checks.prSonar.conclusion = 'failure'; }, 'Missing or stale live evidence'],
    [e => { delete e.gate.checks.prCandidate; }, 'Missing or stale live evidence'],
    [e => { delete e.gate; }, 'Gate did not pass'],
    [e => { delete e.remote; }, 'Missing or stale live evidence'],
    [e => { e.report.ok = false; }, 'Local probe or shift did not pass'],
    [e => { e.report.evidence.noTieControl.ok = false; }, 'Local probe or shift did not pass'],
    [e => { e.report.summary.failures = 1; }, 'Local probe or shift did not pass'],
    [e => { e.events.at(-1).summary.failures = 1; }, 'Missing local evidence'],
    [e => { e.events.at(-1).timestamp = '2026-02-30T00:00:00.000Z'; }, 'Missing local evidence'],
    [e => { e.events.push({ ...e.events.at(-1), event: 'resume' }); }, 'Missing local evidence'],
    [e => { e.events.splice(2, 1); }, 'Missing local evidence'],
  ]) {
    const e = fixture();
    update(e);
    assert.equal(decide(TASK, e), expected);
  }
  for (const e of [undefined, null, {}, { events: [null] }]) {
    assert.equal(decide(TASK, e), 'Missing local evidence');
  }
  const blocked = markdown(NaN, {}, undefined, [], 'untrusted timestamp');
  assert.match(blocked, /Blocked — Missing evidence/);
  assert.match(blocked, /Generated \(UTC\):\*\* —/);
  assert.match(blocked, /Recorded local verification \(UTC\):\*\* —/);
});

test('GitHub check-run envelopes and annotation arrays must be complete', async () => {
  const path = `commits/${HEAD}/check-runs?filter=all&per_page=100`;
  const first = { total_count: 101, check_runs: Array.from({ length: 100 }, (_, id) => ({ id })) };
  const last = { total_count: 101, check_runs: [{ id: 100 }] };
  assert.deepEqual(await githubPages(path, page => [first, last][page - 1]), [first, last]);
  for (const response of [[], { check_runs: [] }, { total_count: 2, check_runs: [{}] }]) {
    await assert.rejects(githubPages(path, () => response), /incomplete public check evidence/);
  }
  await assert.rejects(githubPages(path, page => page === 1 ? first : { ...last, total_count: 102 }),
    /incomplete public check evidence/);
  assert.deepEqual(await githubPages('check-runs/1/annotations?per_page=100', () => []), [[]]);
});

test('remote evidence accepts a regular exporter blob and rechecks current PR and main', async () => {
  const TREE = 'd'.repeat(40), BLOB = 'e'.repeat(40), repo = { full_name: 'labishbardiya/row-103' };
  const entry = { path: TARGET, sha: BLOB, type: 'blob', mode: '100644', size: DATA.length };
  const tree = { sha: TREE, truncated: false, tree: [entry] };
  const blob = { sha: BLOB, encoding: 'base64', size: DATA.length, content: `${DATA.toString('base64')}\n` };
  const pr = { number: 1, state: 'open', base: { ref: 'main', sha: BASE, repo }, head: { sha: HEAD, repo }, merge_commit_sha: OTHER };
  const main = { ref: 'refs/heads/main', object: { type: 'commit', sha: BASE } };
  const responses = { [`git/commits/${HEAD}`]: { sha: HEAD, tree: { sha: TREE } },
    [`compare/${BASE}...${HEAD}`]: diff(), [`git/trees/${TREE}?recursive=1`]: tree,
    [`git/blobs/${BLOB}`]: blob, 'pulls/1': pr, 'git/ref/heads/main': main };
  const read = (overrides = {}) => path => {
    assert.ok(Object.hasOwn(responses, path), path);
    return { ...responses, ...overrides }[path];
  };
  assert.deepEqual(await remoteEvidence(1, [BASE, HEAD], OTHER, read()), fixture().remote);
  for (const overrides of [
    { [`git/trees/${TREE}?recursive=1`]: { ...tree, truncated: true } },
    { [`git/trees/${TREE}?recursive=1`]: { ...tree, tree: [{ ...entry, mode: '120000' }] } },
    { [`git/blobs/${BLOB}`]: { ...blob, content: `${blob.content}!` } },
    { [`git/blobs/${BLOB}`]: { ...blob, size: blob.size + 1 } },
    { 'pulls/1': { ...pr, head: { ...pr.head, sha: OTHER } } },
    { 'pulls/1': { ...pr, merge_commit_sha: null } },
    { 'git/ref/heads/main': { ...main, object: { ...main.object, sha: OTHER } } },
  ]) assert.equal(await remoteEvidence(1, [BASE, HEAD], OTHER, read(overrides)), undefined);
  await assert.rejects(remoteEvidence(1, [BASE, HEAD], HEAD, async () => { throw new Error('unavailable'); }), /unavailable/);
});

test('Sonar hints ignore malformed and unrelated issue rows', () => {
  const issue = { rule: 'javascript:S108', component: 'labishbardiya_row-103:sample/exporter.mjs', line: 2, severity: 'MAJOR' };
  assert.deepEqual(sonarHints({ issues: [null, { ...issue, component: 'other:sample/exporter.mjs' },
    { ...issue, line: 0 }, issue] }), [{ rule: 'javascript:S108', file: TARGET, line: 2, severity: 'MAJOR' }]);
  assert.deepEqual(sonarHints({ issues: {} }), []);
});
