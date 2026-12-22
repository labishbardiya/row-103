import assert from 'node:assert/strict';
import test from 'node:test';
import { createExporter } from '../sample/exporter.mjs';
import { FIXTURE, referenceIds, replay, runProbe } from '../replay.mjs';

const options = { tenant: 'night', pageSize: 2 };

test('SQLite first page sorts ties and retains the complete cursor', () => {
  const exporter = createExporter(FIXTURE);
  try {
    const { rows, nextCursor } = exporter.page(options);
    assert.deepEqual(rows.map(row => row.id), [101, 102]);
    assert.deepEqual(nextCursor, { timestamp: 0, id: 102 });
    const reverseIds = exporter.page({ ...options, idDirection: 'desc' });
    assert.deepEqual(reverseIds.rows.map(row => row.id), [103, 102]);
    const empty = exporter.page({ ...options, tenant: "night' OR 1=1 --" });
    assert.deepEqual(empty, { rows: [], nextCursor: null });
    assert.throws(() => exporter.page({ ...options, timeDirection: 'ASC' }), RangeError);
    assert.throws(() => exporter.page({ ...options, pageSize: 0 }), RangeError);
  } finally {
    exporter.close();
  }
});

test('reference sorts independently and filters tenant', () => {
  const records = [...FIXTURE, { id: 99, timestamp: 1, tenant: 'other' }];
  assert.deepEqual(referenceIds(records, { ...options, timeDirection: 'desc' }), [104, 101, 102, 103]);
  assert.deepEqual(referenceIds(records, { ...options, idDirection: 'desc' }), [103, 102, 101, 104]);
  assert.deepEqual(referenceIds(records, { tenant: 'other' }), [99]);
});

test('replay agrees with real SQLite on a paged, filtered no-tie control', () => {
  const records = [FIXTURE[1], FIXTURE[2], { id: 99, timestamp: 2, tenant: 'other' }];
  const result = replay(createExporter, records, { ...options, pageSize: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.actual, [101, 104]);
  assert.equal(result.loop, null);
});

test('replay detects repeats and stops a candidate that keeps fetching its first page', () => {
  let closed = false;
  const repeatsFirstPage = records => {
    const exporter = createExporter(records);
    return {
      page: paging => exporter.page({ ...paging, cursor: null }),
      close() { exporter.close(); closed = true; },
    };
  };
  const result = replay(repeatsFirstPage, FIXTURE, options);
  assert.equal(result.ok, false);
  assert.deepEqual(result.duplicates, [101, 102]);
  assert.deepEqual(result.missing, [103, 104]);
  assert.equal(result.loop, 'repeated-cursor');
  assert.equal(result.pages.length, 2);
  assert.equal(closed, true);
});

test('replay flags misordering even when no IDs are missing', () => {
  const flipsIdOrder = records => {
    const exporter = createExporter(records);
    return { ...exporter, page: paging => exporter.page({ ...paging, idDirection: 'desc' }) };
  };
  const result = replay(flipsIdOrder, FIXTURE, { ...options, pageSize: FIXTURE.length + 1 });
  assert.equal(result.ok, false);
  assert.equal(result.misordered, true);
  assert.deepEqual(result.missing, []);
});

test('replay rejects oversized pages and incorrect cursors even with all IDs in order', () => {
  const sortRows = records => records.sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
  const oversizedPage = records => ({
    page: () => ({ rows: sortRows(records), nextCursor: null }),
    close() {},
  });
  const incorrectCursor = records => {
    const sorted = sortRows(records);
    let offset = 0;
    return {
      page({ pageSize }) {
        const rows = sorted.slice(offset, offset + pageSize);
        offset += rows.length;
        return { rows, nextCursor: offset < sorted.length ? { timestamp: 0, id: 103 } : null };
      },
      close() {},
    };
  };
  for (const [candidate, pages] of [
    [oversizedPage, [[101, 102, 103, 104]]],
    [incorrectCursor, [[101, 102], [103, 104]]],
  ]) {
    const result = replay(candidate, FIXTURE, options);
    assert.deepEqual(result.pages, pages);
    assert.deepEqual(result.actual, result.expected);
    assert.equal(result.loop, null);
    assert.equal(result.ok, false);
  }
});

test('probe includes the full size/direction matrix and a passing no-tie control', () => {
  const summary = runProbe();
  assert.equal(summary.cases, 4 * (5 + 7 + 7 + 4));
  assert.deepEqual(summary.noTieControl, { ok: true, cases: 16 });
  assert.equal(summary.ok, summary.failures.length === 0 && summary.witness === null);
  if (summary.witness) {
    assert.equal(summary.witness.ok, false);
    assert.equal(summary.witness.records.length, 2);
    assert.equal(summary.witness.records[0].timestamp, summary.witness.records[1].timestamp);
  }
});
