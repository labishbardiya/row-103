import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createExporter as baseline } from './sample/exporter.mjs';

function record(id, timestamp, tenant = 'night') {
  return Object.freeze({ id, timestamp, tenant });
}

export const FIXTURE = Object.freeze([
  record(103, 0), record(104, 1), record(101, 0), record(102, 0),
]);
const MIXED = [record(201, 0, 'other'), ...FIXTURE, record(202, 2, 'other')];
const CONTROL = [FIXTURE[1], record(105, 2), FIXTURE[2]];
const DIRECTIONS = ['asc', 'desc'];

export function referenceIds(records, { tenant, timeDirection = 'asc', idDirection = 'asc' }) {
  const timeSign = timeDirection === 'asc' ? 1 : -1;
  const idSign = idDirection === 'asc' ? 1 : -1;
  return records.filter(row => row.tenant === tenant).sort((a, b) =>
    timeSign * (a.timestamp - b.timestamp) || idSign * (a.id - b.id),
  ).map(row => row.id);
}

// The factory is synchronous and owns its resources until close().
export function replay(createExporter, records, options) {
  const expected = referenceIds(records, options);
  const exporter = createExporter(records.map(row => ({ ...row })));
  const pages = [];
  const seenCursors = new Set();
  const maxPages = expected.length + 1; // at most one nonempty page per row, plus EOF
  let cursor = null;
  let loop = null;
  let invalidPage = false;
  try {
    for (let i = 0; i < maxPages; i++) {
      const { rows, nextCursor } = exporter.page({ ...options, cursor });
      const last = rows.at(-1);
      if (rows.length > options.pageSize || (nextCursor !== null &&
          (!last || nextCursor.timestamp !== last.timestamp || nextCursor.id !== last.id))) {
        invalidPage = true;
      }
      pages.push(rows.map(row => row.id));
      cursor = nextCursor;
      if (cursor === null) break;
      const key = JSON.stringify([cursor.timestamp, cursor.id]);
      if (seenCursors.has(key)) {
        loop = 'repeated-cursor';
        break;
      }
      seenCursors.add(key);
    }
    if (cursor !== null && loop === null) loop = 'page-limit';
  } finally {
    exporter.close();
  }

  const actual = pages.flat();
  const ranks = new Map(expected.map((id, index) => [id, index]));
  const seen = new Set();
  const duplicates = new Set();
  const unexpected = new Set();
  let highestRank = -1;
  let misordered = false;
  for (const id of actual) {
    if (seen.has(id)) {
      duplicates.add(id);
      continue;
    }
    seen.add(id);
    const rank = ranks.get(id);
    if (rank === undefined) {
      unexpected.add(id);
    } else {
      if (rank < highestRank) misordered = true;
      highestRank = Math.max(highestRank, rank);
    }
  }
  const missing = expected.filter(id => !seen.has(id));
  const ok = !missing.length && !duplicates.size && !unexpected.size && !misordered && !loop && !invalidPage;
  return { ok, expected, actual, pages, missing, duplicates: [...duplicates],
    unexpected: [...unexpected], misordered, loop };
}

function* optionsFor(n, tenant) {
  for (const timeDirection of DIRECTIONS) {
    for (const idDirection of DIRECTIONS) {
      for (let pageSize = 1; pageSize <= n + 1; pageSize++) {
        yield { tenant, timeDirection, idDirection, pageSize };
      }
    }
  }
}

function* subsetsOfSize(records, size, start = 0, prefix = []) {
  if (size === 0) {
    yield prefix;
    return;
  }
  for (let i = start; i <= records.length - size; i++) {
    yield* subsetsOfSize(records, size - 1, i + 1, [...prefix, records[i]]);
  }
}

// Minimize by record count over subsets of the fixed fixture. A witness must
// first diverge on continuation across two reference rows at the same time.
export function findSmallestWitness(createExporter) {
  for (let size = 2; size <= FIXTURE.length; size++) {
    for (const records of subsetsOfSize(FIXTURE, size)) {
      const times = new Map(records.map(row => [row.id, row.timestamp]));
      for (const options of optionsFor(size, 'night')) {
        const result = replay(createExporter, records, options);
        if (result.ok) continue;
        let offset = 0;
        for (let i = 0; i < result.pages.length; i++) {
          const page = result.pages[i];
          if (!page.every((id, index) => id === result.expected[offset + index])) break;
          offset += page.length;
          if (page.length > 0 && offset < result.expected.length &&
              times.get(result.expected[offset - 1]) === times.get(result.expected[offset]) &&
              result.pages[i + 1]?.[0] !== result.expected[offset]) {
            return { records, options, boundary: page.at(-1), ...result };
          }
        }
      }
    }
  }
  return null;
}

export function runProbe(createExporter = baseline) {
  const scenarios = [
    ['shuffled-ties', FIXTURE, 'night'],
    ['filtered-tenant', MIXED, 'night'],
    ['empty', MIXED, 'absent'],
    ['no-tie-control', CONTROL, 'night'],
  ];
  const matrix = scenarios.flatMap(([name, records, tenant]) =>
    Array.from(optionsFor(records.length, tenant), options => ({
      name, options, ...replay(createExporter, records, options),
    })),
  );
  const failures = matrix.filter(result => !result.ok);
  const control = matrix.filter(result => result.name === 'no-tie-control');
  const witness = findSmallestWitness(createExporter);
  return { ok: failures.length === 0 && witness === null, cases: matrix.length,
    failures, witness, noTieControl: { ok: control.every(result => result.ok), cases: control.length } };
}

// Translate only a known historical case into trusted inputs; the candidate's
// replay output contributes no records, cursor values, or free-form text.
export function historicalCase(failure) {
  const scenarios = { 'shuffled-ties': [FIXTURE, 'night'], 'filtered-tenant': [MIXED, 'night'],
    empty: [MIXED, 'absent'], 'no-tie-control': [CONTROL, 'night'] };
  if (!Object.hasOwn(scenarios, failure?.name)) return null;
  const [records, tenant] = scenarios[failure.name];
  const { pageSize, timeDirection, idDirection } = failure.options ?? {};
  if (!DIRECTIONS.includes(timeDirection) || !DIRECTIONS.includes(idDirection) ||
      !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > records.length + 1) return null;
  return { name: failure.name, records, options: { tenant, pageSize, timeDirection, idDirection } };
}

async function main(args) {
  let summary;
  try {
    if (args.length > 1) throw new Error('Usage: npm run probe [-- candidateModulePath]');
    const candidate = args.length ? await import(pathToFileURL(resolve(args[0])).href) : null;
    if (candidate && typeof candidate.createExporter !== 'function') {
      throw new TypeError('Candidate must export createExporter(records)');
    }
    summary = runProbe(candidate?.createExporter);
  } catch (error) {
    summary = { ok: false, error: String(error) };
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
