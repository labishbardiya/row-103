import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const run = 'runs/night-20261223-0005';
const log = `${run}/night-shift.log`;
const receipt = `${run}/post-run-verification.json`;
const files = ['package.json', 'reproduce.mjs', 'nightwatch.mjs', 'shift-local.mjs', 'gate.mjs',
  'replay.mjs', 'fixtures/original.mjs', 'sample/exporter.mjs', log, receipt];

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reproduce-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), target);
  }
  return dir;
}

function runReproduction(cwd) {
  const result = spawnSync(process.execPath, ['reproduce.mjs'], { cwd, env: {}, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('reproduces historical evidence and SQLite sweeps without credentials or dependencies', t => {
  const { status, stdout, stderr } = runReproduction(sandbox(t));
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Historical run: .*6\.17h wall time/);
  assert.match(stdout, /37 successful cycles with gate and artifact validation, 4 handoffs, 8 checkpoints/);
  assert.match(stdout, /Original: 101 102 \| 104\n  Repaired: 101 102 \| 103 104/);
  assert.match(stdout, /37 cycles matched recorded counts, examples, and seeds/);
  assert.match(stdout, /1356\/3700 original failures; 0\/3700 repaired failures; 0 exceptions/);
});

for (const file of [log, receipt, 'fixtures/original.mjs', 'sample/exporter.mjs']) {
  test(`rejects modified bytes in ${file}`, t => {
    const dir = sandbox(t);
    appendFileSync(join(dir, file), '\n');
    const { status, stdout, stderr } = runReproduction(dir);
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.equal(stderr.trim(), `Reproduction failed: SHA-256 mismatch: ${file}`);
  });
}
