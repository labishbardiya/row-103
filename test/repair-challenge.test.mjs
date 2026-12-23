import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createExporter as original } from '../fixtures/original.mjs';
import { createExporter as repaired } from '../sample/exporter.mjs';
import { FIXTURE, replay, runProbe } from '../replay.mjs';
import { candidateHash, saveCandidate, store, readReceipt } from '../shift-local.mjs';

const settings = { tenant: 'night', pageSize: 2 };

// Controlled mutation: resume on ties only when IDs increase.
// Both exporters order by timestamp and ID. The difference is in the cursor.
function partial(records) {
  const asc = repaired(records);
  const desc = original(records);
  return {
    page: opts => (opts.idDirection === 'desc' ? desc : asc).page(opts),
    close() { asc.close(); desc.close(); },
  };
}

test('Original rejected: sorting by ID alone still skips row 103', () => {
  const result = replay(original, FIXTURE, settings);
  assert.equal(result.ok, false);
  assert.deepEqual(result.missing, [103]);
});

test('Partial fix rejected: ascending passes but descending loses row 101', () => {
  assert.equal(replay(partial, FIXTURE, settings).ok, true);
  const reversed = replay(partial, FIXTURE, { ...settings, idDirection: 'desc' });
  assert.equal(reversed.ok, false);
  assert.deepEqual(reversed.missing, [101]);
  assert.equal(runProbe(partial).ok, false);
});

test('Full fix accepted: all four rows returned and the full SQLite matrix passes', () => {
  assert.deepEqual(replay(repaired, FIXTURE, settings).actual, [101, 102, 103, 104]);
  assert.equal(runProbe(repaired).ok, true);
});

test('Recovery blocked: a changed file no longer matches its repair receipt', t => {
  const dir = mkdtempSync(join(tmpdir(), 'row103-challenge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'candidate');
  const marker = join(dir, 'started.json');
  const receipt = join(dir, 'receipt.json');
  store(marker, { task: 'challenge' }, true);
  saveCandidate(cwd, readFileSync(new URL('../sample/exporter.mjs', import.meta.url)));
  const proof = { hash: candidateHash(cwd), sessionId: 'challenge' };
  store(receipt, proof, true);
  assert.deepEqual(readReceipt(marker, receipt, cwd), proof);
  appendFileSync(join(cwd, 'exporter.mjs'), '\n// changed after verification\n');
  assert.throws(() => readReceipt(marker, receipt, cwd), /repair-receipt-mismatch/);
});
