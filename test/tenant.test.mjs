import assert from 'node:assert/strict';
import test from 'node:test';
import { createExporter } from '../sample/exporter.mjs';

const records = [0, 1, 1, 1, 1, 2].flatMap((timestamp, index) => [
  { timestamp, id: 2 * index + 1, tenant: 'alpha' },
  { timestamp, id: 2 * index + 2, tenant: 'beta' },
]);
const directions = ['asc', 'desc'];

test('SQLite pages stay scoped to the requested tenant across timestamp ties', t => {
  const exporter = createExporter(records);
  t.after(() => exporter.close());

  for (const tenant of ['alpha', 'beta', 'empty']) {
    const ids = records.filter(row => row.tenant === tenant).map(row => row.id);
    const allowed = new Set(ids);
    for (const timeDirection of directions) {
      for (const idDirection of directions) {
        for (const pageSize of [1, 2, 3, records.length + 1]) {
          const options = { tenant, timeDirection, idDirection, pageSize };
          const context = `${tenant}, time ${timeDirection}, ID ${idDirection}, size ${pageSize}`;
          const seenCursors = new Set();
          let cursor = null;
          do {
            const { rows, nextCursor } = exporter.page({ ...options, cursor });
            assert.ok(rows.length <= pageSize, context);
            for (const row of rows) {
              assert.equal(row.tenant, tenant, context);
              assert.ok(allowed.has(row.id), `${context}: unexpected ID ${row.id}`);
            }
            // Completeness on small pages is checked separately by npm run probe.
            if (pageSize > records.length) {
              assert.deepEqual(rows.map(row => row.id).sort((a, b) => a - b), ids, context);
              assert.equal(nextCursor, null, context);
            }
            if (nextCursor !== null) {
              const last = rows.at(-1);
              assert.ok(last, context);
              assert.deepEqual(nextCursor, { timestamp: last.timestamp, id: last.id }, context);
              assert.ok(!seenCursors.has(last.id), `${context}: repeated cursor`);
              seenCursors.add(last.id);
            }
            cursor = nextCursor;
          } while (cursor !== null);
        }
      }
    }
  }
});
