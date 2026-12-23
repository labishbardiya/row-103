import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const directions = ['asc', 'desc'];
const tenants = ['challenge', 'neighbor', 'absent'];
const MAX_ROWS = 450;
const MAX_BATCH = 24;
const REDUCTION_BUDGET = 24;
const SEED = 0x103429;

export function challengeCases() {
  let seed = SEED;
  const shuffle = rows => {
    for (let i = rows.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [rows[i], rows[j]] = [rows[j], rows[i]];
    }
    return rows;
  };
  const row = (offset, timestamp, tenant = tenants[0]) =>
    ({ id: Number.MAX_SAFE_INTEGER - offset, timestamp, tenant });
  const dense = shuffle([
    ...Array.from({ length: 429 }, (_, i) => row(i * 3, -20)),
    row(1300, -21), row(1301, -19),
    ...Array.from({ length: 12 }, (_, i) => row(i * 3 + 1, -20, tenants[1])),
    row(1302, -21, tenants[1]), row(1303, -19, tenants[1]),
  ]);
  const compact = shuffle(Array.from({ length: 16 }, (_, i) =>
    row(1400 + i, -3 + (i % 3), tenants[Number(i % 4 === 0)])));
  return directions.flatMap(timeDirection => directions.flatMap(idDirection => [
    ['dense', dense, tenants[0], 100], ['step', compact, tenants[0], 1],
    ['crossover', compact, tenants[1], 2], ['empty', compact, tenants[2], 1],
  ].map(([name, records, tenant, pageSize]) => ({ name, records,
    options: { tenant, pageSize, timeDirection, idDirection } }))));
}

export const CHALLENGE_COUNT = 16;
const safe = Number.isSafeInteger;
const key = (a, b, direction) => (a < b ? -1 : a > b ? 1 : 0) * (direction === 'asc' ? 1 : -1);
const tuple = row => [row.id, row.timestamp, row.tenant];
const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

// This oracle runs in the parent, which never imports the candidate. The sandbox
// sends observations, not pass/fail claims or candidate-controlled diagnostics.
function judge({ records, options }, trace) {
  if (!Array.isArray(trace) || trace.length < 1 || trace.length > records.length + 1) {
    throw new Error('invalid-challenge-transcript');
  }
  const expected = records.filter(row => row.tenant === options.tenant).sort((a, b) =>
    key(a.timestamp, b.timestamp, options.timeDirection) || key(a.id, b.id, options.idDirection));
  const seen = new Set(), cursors = new Set(), known = new Set(records.map(row => row.id));
  let index = 0, page = 0;
  const failure = (reason, actualId = null) => ({ reason, page, offset: index,
    previous: expected[index - 1]?.id ?? null, expected: expected[index]?.id ?? null,
    actual: known.has(actualId) ? actualId : null });
  for (const entry of trace) {
    page++;
    if (entry === null && page === trace.length) return failure('candidate-error');
    if (!Array.isArray(entry) || entry.length !== 2) throw new Error('invalid-challenge-transcript');
    const [rows, next] = entry;
    if (!Array.isArray(rows) || rows.length > options.pageSize ||
        !rows.every(row => Array.isArray(row) && row.length === 3 && safe(row[0]) && safe(row[1]) &&
          (row[2] === null || row[2] === options.tenant)) ||
        (next !== null && (!Array.isArray(next) || next.length !== 2 || !next.every(safe)))) {
      throw new Error('invalid-challenge-transcript');
    }
    for (const row of rows) {
      if (seen.has(row[0])) return failure('duplicate-row', row[0]);
      if (row[2] !== options.tenant) return failure('tenant-crossover', row[0]);
      if (!expected[index] || !same(row, tuple(expected[index]))) return failure('wrong-row', row[0]);
      seen.add(row[0]);
      index++;
    }
    if (next === null) {
      if (page !== trace.length) throw new Error('invalid-challenge-transcript');
      return index === expected.length ? null : failure('early-eof');
    }
    const cursor = next.join('/');
    if (cursors.has(cursor)) return failure('cursor-loop', next[1]);
    if (!rows.length || !same(next, rows.at(-1).slice(0, 2).reverse())) return failure('bad-cursor', next[1]);
    cursors.add(cursor);
  }
  // An observation stream that simply stops is not a verified behavioral failure.
  throw new Error('incomplete-challenge-transcript');
}

export function prioritize(cases, priority) {
  const rank = item => Number(item.options.timeDirection + '/' + item.options.idDirection === priority);
  return cases.toSorted((a, b) => rank(b) - rank(a));
}

export async function challenge(observe, priority, historical = null) {
  let executions = 0;
  const evaluate = async cases => {
    if (!cases.length || cases.length > MAX_BATCH) throw new Error('challenge-budget');
    const traces = await observe(cases);
    executions += cases.length;
    if (!Array.isArray(traces) || traces.length !== cases.length) throw new Error('invalid-challenge-transcript');
    return cases.map((item, i) => judge(item, traces[i]));
  };
  const cases = prioritize(challengeCases(), priority);
  if (historical) cases.push(historical);
  const results = await evaluate(cases);
  const failed = results.flatMap((result, i) => result ? [i] : []);
  const summary = { ok: failed.length === 0, cases: cases.length, failures: failed.length, executions,
    reproducible: null, reductionTrials: 0, counterexample: null };
  if (!failed.length) return summary;
  const selected = failed.find(i => `${cases[i].options.timeDirection}/${cases[i].options.idDirection}` === priority) ?? failed[0];
  const original = cases[selected], first = results[selected];
  const [again] = await evaluate([original]);
  const matches = (a, b) => b !== null && Object.keys(a).every(k => a[k] === b[k]);
  summary.reproducible = matches(first, again);
  let current = original, result = first, trials = 0, n = 2;
  while (summary.reproducible && trials < REDUCTION_BUDGET && current.records.length) {
    const size = Math.ceil(current.records.length / n);
    const alternatives = [];
    if (current === original && current.options.pageSize > 1) {
      alternatives.push({ ...current, options: { ...current.options, pageSize: 1 } });
    }
    for (let start = 0; start < current.records.length && alternatives.length < REDUCTION_BUDGET - trials; start += size) {
      alternatives.push({ ...current, records: current.records.filter((_, i) => i < start || i >= start + size) });
    }
    const tested = await evaluate(alternatives);
    trials += alternatives.length;
    const reduced = tested.findIndex(f => f?.reason === first.reason);
    if (reduced !== -1) {
      current = alternatives[reduced];
      result = tested[reduced];
      n = Math.max(2, n - 1);
    } else if (n >= current.records.length) break;
    else n = Math.min(n * 2, current.records.length);
  }
  if (current !== original) {
    const [confirmed] = await evaluate([current]);
    if (!matches(result, confirmed)) {
      current = original;
      result = first;
    }
  }
  return { ...summary, executions, reductionTrials: trials, counterexample: {
    scenario: original.name, seed: SEED, originalRows: original.records.length,
    options: current.options, records: current.records, ...result,
  } };
}

function observeCase(createExporter, { records, options }) {
  const trace = [];
  const cursors = new Set();
  let exporter, cursor = null, observed = 0, closeFailed = false;
  try {
    exporter = createExporter(records.map(row => ({ ...row })));
    for (let i = 0; i <= records.length; i++) {
      const { rows, nextCursor } = exporter.page({ ...options, cursor });
      if (!Array.isArray(rows) || rows.length > options.pageSize) throw new Error();
      const values = rows.map(row => {
        const { id, timestamp, tenant } = row;
        if (!safe(id) || !safe(timestamp) || typeof tenant !== 'string') throw new Error();
        return [id, timestamp, tenant === options.tenant ? options.tenant : null];
      });
      if (nextCursor === null) { trace.push([values, null]); break; }
      if (!nextCursor || !safe(nextCursor.timestamp) || !safe(nextCursor.id)) throw new Error();
      const next = [nextCursor.timestamp, nextCursor.id];
      trace.push([values, next]);
      const k = next.join('/');
      observed += values.length;
      if (observed > records.length || cursors.has(k) || !values.length ||
          !same(next, values.at(-1).slice(0, 2).reverse())) break;
      cursors.add(k);
      cursor = { timestamp: next[0], id: next[1] };
    }
  } catch {
    trace.push(null);
  } finally {
    if (exporter !== undefined) {
      try { exporter.close(); } catch { closeFailed = true; }
    }
  }
  return closeFailed ? [null] : trace;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (!process.permission || process.argv.length !== 3) throw new Error('challenge-worker-requires-sandbox');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('challenge-input-limit');
    chunks.push(chunk);
  }
  const cases = JSON.parse(Buffer.concat(chunks).toString());
  if (!Array.isArray(cases) || !cases.length || cases.length > MAX_BATCH ||
      cases.some(({ records }) => !Array.isArray(records) || records.length > MAX_ROWS)) throw new Error('challenge-input-limit');
  const write = process.stdout.write.bind(process.stdout), encode = JSON.stringify;
  const { createExporter } = await import(pathToFileURL(resolve(process.argv[2])).href);
  if (typeof createExporter !== 'function') throw new Error('invalid-exporter');
  write(encode(cases.map(item => observeCase(createExporter, item))));
}
