import test from 'node:test';
import assert from 'node:assert/strict';
import { measureCursor } from '../hosted/public/data-lab.js';
import { createExporter as original } from '../fixtures/original.mjs';
import { createExporter as repaired } from '../sample/exporter.mjs';
import { replay } from '../replay.mjs';

for (const idOrder of ['asc', 'desc']) {
  test('browser model matches SQLite in ' + idOrder + ' order', () => {
    for (const [records, ties, pageSize] of [[1,1,1], [17,1,3], [17,5,3], [23,3,6], [429,429,100], [51,4,7]]) {
      const rows = Array.from({length: records}, (_, i) => ({
        id: i + 1, tenant: 'night', timestamp: Math.floor(i / ties),
      }));
      const partial = idOrder === 'asc' ? repaired : original;
      for (const [mode, exporter] of Object.entries({ original, partial, repaired })) {
        const result = replay(exporter, rows, {tenant: 'night', pageSize, idDirection: idOrder});
        assert.deepEqual(measureCursor({records, ties, pageSize, idOrder}, mode), {
          returned: records - result.missing.length, missing: result.missing.length,
          firstMissing: result.missing[0] ?? null, pass: result.ok,
        });
      }
    }
  });
}

test('partial fix loses 30,000 rows only in descending order on the default dataset', () => {
  const options = { records: 50000, ties: 250, pageSize: 100, idOrder: 'desc' };
  assert.equal(measureCursor(options, 'partial').missing, 30000);
  assert.equal(measureCursor(options, 'repaired').missing, 0);
  assert.equal(measureCursor({...options, idOrder: 'asc'}, 'partial').missing, 0);
  for (const records of [0, 1.5, 50001, NaN]) {
    assert.throws(() => measureCursor({...options, records}, 'original'), RangeError);
  }
});
