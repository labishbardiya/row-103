import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { sha } from '../shift-local.mjs';

test('offline drill kills a worker, resumes once with the same repair and blocks a changed copy', async () => {
  const entry = fileURLToPath(new URL('../recovery-demo.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [entry], { env: {}, timeout: 75000 });
  const messages = stdout.trim().split('\n');
  const summary = JSON.parse(messages.at(-1));
  assert.ok(Number.isSafeInteger(summary.stopped) && Number.isSafeInteger(summary.resumed));
  assert.notEqual(summary.stopped, summary.resumed);
  assert.equal(messages.filter(line => line.includes('Staged bundled repair')).length, 1);
  assert.equal(summary.hash, sha(readFileSync(new URL('../sample/exporter.mjs', import.meta.url))));
  assert.equal(summary.cases, 92);
  assert.equal(summary.tamperBlocked, true);
});
