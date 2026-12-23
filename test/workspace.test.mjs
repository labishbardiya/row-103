import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import cycles from '../hosted/public/cycles.js';

test('dashboard metrics and chart series match the pinned overnight log', () => {
  const log = new URL('../runs/night-20261223-0005/night-shift.log', import.meta.url);
  const events = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const starts = new Map(events.filter(e => e.event === 'cycle.start').map(e => [e.cycle, e.elapsedMs]));
  const expected = events.filter(e => e.event === 'cycle.result').map(e => ({
    cycle: e.cycle, at: e.at, durationMs: e.elapsedMs - starts.get(e.cycle),
    cases: e.stress.cases, originalFailures: e.stress.originalFailures,
    newFailures: e.stress.newFailures, passed: e.gate.ok,
  }));
  assert.deepEqual(cycles, expected);
  const total = key => cycles.reduce((sum, row) => sum + row[key], 0);
  assert.deepEqual([cycles.length, total('cases'), total('originalFailures'), total('newFailures'), total('passed')],
    [37, 3700, 1356, 0, 37]);
});
