import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { challenge, challengeCases, CHALLENGE_COUNT } from '../challenger.mjs';
import { FIXTURE, historicalCase } from '../replay.mjs';
import { candidateHash, readReceipt, readRevisionReceipt, saveCandidate, store } from '../shift-local.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const source = readFileSync(join(root, 'sample/exporter.mjs'), 'utf8');
function candidate(t, text = source) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'row103-challenge-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'exporter.mjs');
  writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  return path;
}
// Only trusted, deterministic fixtures use this worker. Node permissions are not
// a hostile-code sandbox; live candidates still require sandbox-exec or bwrap.
const observer = path => cases => new Promise((resolve, reject) => {
  const harness = join(root, 'challenger.mjs');
  const child = execFile(process.execPath, ['--permission', `--allow-fs-read=${harness}`,
    `--allow-fs-read=${path}`, harness, path], { cwd: root, env: {}, timeout: 5000,
    killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, stdout) => {
    if (error) return reject(error);
    try { resolve(JSON.parse(stdout)); } catch (cause) { reject(cause); }
  });
  child.stdin.on('error', reject);
  child.stdin.end(JSON.stringify(cases));
});

test('generated SQLite cases cover dense ties, negative times, large IDs and every direction', async t => {
  const cases = challengeCases();
  assert.equal(cases.length, CHALLENGE_COUNT);
  assert.equal(cases[0].records.filter(r => r.tenant === 'challenge' && r.timestamp === -20).length, 429);
  assert.equal(cases[0].options.pageSize, 100);
  assert.equal(new Set(cases.map(c => `${c.options.timeDirection}/${c.options.idDirection}`)).size, 4);
  assert.ok(cases.some(c => c.options.pageSize === 1));
  assert.ok(cases.every(c => c.records.every(r => r.timestamp < 0 && Number.isSafeInteger(r.id))));
  const observe = observer(candidate(t));
  const result = await challenge(batch => {
    assert.equal(batch[0].options.timeDirection, 'asc');
    assert.equal(batch[0].options.idDirection, 'desc');
    assert.equal(batch.length, CHALLENGE_COUNT);
    return observe(batch);
  }, 'asc/desc');
  assert.equal(result.ok, true);
  assert.equal(result.executions, CHALLENGE_COUNT);
  assert.equal(result.counterexample, null);
});

test('genuine same-comparison SQLite mutation fails mixed directions and reduces reproducibly', async t => {
  const mutation = source.replace("const idAfter = id === 'ASC' ? '>' : '<';", 'const idAfter = after;');
  assert.notEqual(mutation, source);
  const result = await challenge(observer(candidate(t, mutation)), 'asc/desc');
  assert.equal(result.ok, false);
  assert.equal(result.reproducible, true);
  assert.ok(result.failures > 0);
  assert.ok(result.reductionTrials > 0 && result.reductionTrials <= 24);
  assert.ok(result.executions <= CHALLENGE_COUNT + 26);
  assert.ok(result.counterexample.records.length < result.counterexample.originalRows);
  assert.equal(result.counterexample.options.timeDirection, 'asc');
  assert.equal(result.counterexample.options.idDirection, 'desc');
});

test('SQLite tenant crossover mutation cannot pass independent verification', async t => {
  const mutation = source.replace('WHERE tenant = ? ${continuation}', 'WHERE (? IS NOT NULL) ${continuation}');
  assert.notEqual(mutation, source);
  const result = await challenge(observer(candidate(t, mutation)), 'desc/asc');
  assert.equal(result.ok, false);
  assert.equal(result.reproducible, true);
  assert.ok(['tenant-crossover', 'wrong-row'].includes(result.counterexample.reason));
});

test('duplicate rows, repeated cursors and truncated observation streams fail closed', async () => {
  const cases = challengeCases();
  const sorted = c => c.records.filter(r => r.tenant === c.options.tenant).sort((a, b) =>
    (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0) * (c.options.timeDirection === 'asc' ? 1 : -1) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * (c.options.idDirection === 'asc' ? 1 : -1));
  const duplicate = await challenge(async batch => batch.map(c => {
    const rows = sorted(c).slice(0, c.options.pageSize).map(r => [r.id, r.timestamp, r.tenant]);
    if (!rows.length) return [[[], null]];
    const cursor = [rows.at(-1)[1], rows.at(-1)[0]];
    return [[rows, cursor], [rows, cursor]];
  }), 'asc/desc');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.counterexample.reason, 'duplicate-row');
  await assert.rejects(challenge(async () => cases.map(() => []), 'asc/desc'), /invalid-challenge-transcript/);
});

test('non-reproducible failures never qualify for reduction or revision', async t => {
  const observe = observer(candidate(t));
  let calls = 0;
  const result = await challenge(cases => ++calls === 1 ? cases.map(() => [null]) : observe(cases), 'asc/desc');
  assert.equal(result.ok, false);
  assert.equal(result.reproducible, false);
  assert.equal(result.reductionTrials, 0);
  assert.equal(calls, 2);
});

test('historical-only SQLite failure is independently confirmed and reduced', async t => {
  const mutation = source.replace('const idAfter =', "if (tenant === 'night' && cursor !== null) return { rows: [], nextCursor: null };\n      const idAfter =");
  assert.notEqual(mutation, source);
  const historical = historicalCase({ name: 'shuffled-ties',
    options: { timeDirection: 'asc', idDirection: 'desc', pageSize: 1 } });
  const result = await challenge(observer(candidate(t, mutation)), 'asc/desc', historical);
  assert.equal(result.cases, CHALLENGE_COUNT + 1);
  assert.equal(result.failures, 1);
  assert.equal(result.ok, false);
  assert.equal(result.reproducible, true);
  assert.equal(result.counterexample.scenario, 'shuffled-ties');
  assert.equal(result.counterexample.reason, 'early-eof');
});

test('interrupted revision intent cannot be reused or overwrite preserved original', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'row103-revision-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = join(dir, 'started.json'), receipt = join(dir, 'receipt.json');
  store(marker, { originalHash: 'original' }, true);
  const original = join(dir, 'original');
  saveCandidate(original, Buffer.from(source));
  assert.throws(() => saveCandidate(original, Buffer.from('overwritten')), { code: 'EEXIST' });
  assert.equal(readFileSync(join(original, 'exporter.mjs'), 'utf8'), source);
  assert.throws(() => readReceipt(marker, receipt, join(dir, 'revision')), /repair-interrupted-no-receipt/);
});

test('completed revision resumes only with matching intent, receipt and preserved original', t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'row103-resume-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repair = { hash: 'unused' };
  assert.equal(readRevisionReceipt(dir, 'task', repair), null);
  const original = join(dir, 'candidate-original');
  saveCandidate(original, Buffer.from(source));
  repair.hash = candidateHash(original);
  assert.throws(() => readRevisionReceipt(dir, 'task', repair), /original-candidate-mismatch/);
  const marker = join(dir, 'revision-started.json');
  store(marker, { task: 'task', originalHash: repair.hash }, true);
  assert.equal(statSync(marker).mode & 0o777, 0o400);
  assert.throws(() => readRevisionReceipt(dir, 'task', repair), /repair-interrupted-no-receipt/);
  const revised = join(dir, 'candidate-revision');
  saveCandidate(revised, Buffer.from(`${source}\n// revised\n`));
  const saved = { hash: candidateHash(revised), sessionId: 'sess_revision', originalHash: repair.hash };
  const receipt = join(dir, 'revision-receipt.json');
  store(receipt, saved, true);
  assert.deepEqual(readRevisionReceipt(dir, 'task', repair), saved);
  assert.deepEqual(readRevisionReceipt(dir, 'task', repair), saved);
  assert.throws(() => readRevisionReceipt(dir, 'other-task', repair), /repair-marker-mismatch/);
  store(receipt, { ...saved, originalHash: 'wrong' });
  assert.throws(() => readRevisionReceipt(dir, 'task', repair), /repair-receipt-mismatch/);
  store(receipt, saved);
  writeFileSync(join(original, 'exporter.mjs'), '// altered');
  assert.throws(() => readRevisionReceipt(dir, 'task', repair), /original-candidate-mismatch/);
  writeFileSync(join(original, 'exporter.mjs'), source);
  writeFileSync(join(revised, 'exporter.mjs'), '// altered revision');
  assert.throws(() => readRevisionReceipt(dir, 'task', repair), /repair-receipt-mismatch/);
});

test('unsafe, malformed or overly permissive intent markers fail closed', t => {
  const path = candidate(t);
  const dir = dirname(path), marker = join(dir, 'started.json'), receipt = join(dir, 'receipt.json');
  store(receipt, { hash: candidateHash(dir), sessionId: 'sess_fixture' }, true);
  // Keep receipt and marker outside the single-file candidate directory.
  const cwd = join(dir, 'candidate');
  saveCandidate(cwd, Buffer.from(source));
  for (const value of [null, [], 'text']) {
    store(marker, value);
    assert.throws(() => readReceipt(marker, receipt, cwd), /repair-marker-mismatch/);
  }
  store(marker, {});
  chmodSync(marker, 0o644);
  assert.throws(() => readReceipt(marker, receipt, cwd), /repair-marker-mismatch/);
  chmodSync(marker, 0o600);
  writeFileSync(marker, '{');
  assert.throws(() => readReceipt(marker, receipt, cwd), SyntaxError);
  rmSync(marker);
  symlinkSync(receipt, marker);
  assert.throws(() => readReceipt(marker, receipt, cwd), /unsafe-file/);
  rmSync(marker);
  linkSync(receipt, marker);
  assert.throws(() => readReceipt(marker, receipt, cwd), /unsafe-file/);
});

test('historical failures supply only known records and validated options', () => {
  const failure = { name: 'shuffled-ties', records: [{ id: 'untrusted' }],
    options: { tenant: 'untrusted', timeDirection: 'desc', idDirection: 'asc', pageSize: 1 } };
  const translated = historicalCase(failure);
  assert.equal(translated.records, FIXTURE);
  assert.equal(translated.options.tenant, 'night');
  for (const pageSize of [0, -1, 1.5, 6, NaN, Infinity, '1']) {
    assert.equal(historicalCase({ ...failure, options: { ...failure.options, pageSize } }), null);
  }
  for (const name of ['unknown', '__proto__', 'toString']) assert.equal(historicalCase({ ...failure, name }), null);
  assert.equal(historicalCase({ ...failure, options: { ...failure.options, idDirection: 'invalid' } }), null);
  assert.equal(historicalCase(null), null);
});
