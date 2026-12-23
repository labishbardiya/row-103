import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const broken = [
  "const after = time === 'ASC' ? '>' : '<';",
  "const continuation = cursor === null ? '' : `AND timestamp ${after} ?`;",
  'const params = cursor === null ? [tenant] : [tenant, cursor.timestamp];',
];
const fixed = [
  broken[0],
  "const idAfter = id === 'ASC' ? '>' : '<';",
  "const continuation = cursor === null ? '' : `AND (timestamp ${after} ? OR (timestamp = ? AND id ${idAfter} ?))`;",
  'const params = cursor === null ? [tenant] : [tenant, cursor.timestamp, cursor.timestamp, cursor.id];',
];

const identifier = String.raw`(?:[a-z_][\w$]*|"[a-z_]\w*"|\x60[a-z_]\w*\x60)`;
const qualified = `${identifier}(?:\\.${identifier})?`;
const binding = String.raw`(?:\?\d*|\$\d+|[:@]\w+|%s|%\(\w+\)s|\$\{[\w.]+\})`;
const count = `(?:${binding}|\\d+)`;
const sortKey = `${qualified}(?:\\s+(?:ASC|DESC)\\b)?`;
const order = new RegExp(
  `^(${qualified})(?:\\s+(ASC|DESC)\\b)?((?:\\s*,\\s*${sortKey})*)` +
  `(?:\\s+(LIMIT)\\s+${count}(\\s*,\\s*${count})?)?` +
  `(?:\\s+(OFFSET)\\s+${count}(?:\\s+ROWS?\\b)?(?:\\s+LIMIT\\s+${count})?)?` +
  `(?=\\s*(?:[;"'\x60]|$))`, 'i',
);
const simpleSelect = new RegExp(`^SELECT\\s+\\*\\s+FROM\\s+(${qualified})(?:\\s+WHERE\\s+([\\s\\S]+))?$`, 'i');
const from = /\bFROM\s+\S/i;
const timestamp = /^(?:timestamp|ts|last_seen|(?:created|updated|modified|inserted|deleted|published|occurred|recorded|event|sent|received|started|finished|completed|processed|logged|last_seen)_?(?:at|on|time|timestamp)|(?:creation|update)_?time)$/i;
const partName = part => part.startsWith('"') || part.startsWith('`') ? part.slice(1, -1) : part.toLowerCase();
const name = value => value.split('.').map(partName).join('.');
const column = value => partName(value.split('.').at(-1));
const value = `(?:${binding}|-?\\d+(?:\\.\\d+)?|'(?:[^']|'')*'|NULL\\b|TRUE\\b|FALSE\\b)`;
const comparison = `${qualified}\\s*(?:(?:=|!=|<>|<=|>=|<|>)\\s*${value}|IS\\s+(?:NOT\\s+)?NULL\\b)`;
const simpleFilter = new RegExp(`^${comparison}(?:\\s+(?:AND|OR)\\s+${comparison})*\\s*$`, 'i');
const range = new RegExp(`(${qualified})\\s*(<=|>=|<|>)\\s*(${binding})(?![\\w$])`, 'gi');
const equality = new RegExp(`(${qualified})\\s*=\\s*${binding}(?![\\w$])`, 'gi');
const sqlString = /'(?:[^']|'')*'/g;

function idTables(source) {
  const tables = new Set();
  const declaration = new RegExp(`\\b(CREATE\\s+TABLE(?:\\s+IF\\s+NOT\\s+EXISTS)?|INSERT\\s+INTO)\\s+(${qualified})\\s*\\(`, 'gi');
  const definition = new RegExp(`(?:^|,)\\s*(${identifier})\\s+(?:smallint|integer|int|bigint|serial|bigserial|uuid|text|varchar|numeric|number|uniqueidentifier)\\b`, 'gi');
  const columns = new RegExp(`^\\s*${identifier}(?:\\s*,\\s*${identifier})*\\s*$`, 'i');
  for (const match of source.matchAll(declaration)) {
    const body = source.slice(match.index + match[0].length, match.index + match[0].length + 2048);
    const end = body.indexOf(')');
    if (end < 0) continue;
    const list = body.slice(0, end);
    const hasId = /^create/i.test(match[1])
      ? [...list.matchAll(definition)].some(field => partName(field[1]) === 'id')
      : columns.test(list) && list.split(',').some(field => partName(field.trim()) === 'id');
    if (hasId) tables.add(name(match[2]));
  }
  const projection = new RegExp(`\\bSELECT\\s+id\\s+FROM\\s+(${qualified})(?=\\s*(?:WHERE\\b|[;"'\x60]|$))`, 'gi');
  for (const match of source.matchAll(projection)) tables.add(name(match[1]));
  const lookup = new RegExp(
    `\\bSELECT\\s+\\*\\s+FROM\\s+(${qualified})\\s+WHERE\\s+(${identifier})\\s*=\\s*${binding}` +
    `(?=\\s*(?:AND\\b|OR\\b|[;"'\x60]|$))`, 'gi',
  );
  for (const match of source.matchAll(lookup)) {
    if (partName(match[2]) === 'id') tables.add(name(match[1]));
  }
  return tables;
}

function model(type, changed, inclusive = false) {
  const rows = [{ timestamp: 1, id: 1 }, { timestamp: 1, id: 2 }, { timestamp: 1, id: 3 }, { timestamp: 2, id: 4 }];
  function* permutations(remaining, prefix = []) {
    if (!remaining.length) yield prefix;
    for (const [index, row] of remaining.entries()) {
      yield* permutations(remaining.filter((_, i) => i !== index), [...prefix, row]);
    }
  }
  const counts = { before: 0, after: 0, cases: 0 };
  for (const input of permutations(rows)) {
    for (const time of [1, -1]) {
      for (const id of type === 'exporter' ? [1, -1] : [time]) {
        const compareTime = (a, b) => time * (a.timestamp - b.timestamp);
        const compare = (a, b) => compareTime(a, b) || id * (a.id - b.id);
        const expected = [...rows].sort(compare);
        for (const size of [1, 2]) {
          function run(repaired) {
            const keyset = type === 'keyset' || type === 'exporter';
            const sorter = repaired || keyset ? compare : compareTime;
            const sorted = [...input].sort(sorter);
            const first = sorted.slice(0, size);
            if (type === 'limit') return first;
            if (type === 'offset') {
              const nextOrder = [...input].reverse().sort(sorter);
              return first.concat(nextOrder.slice(size));
            }
            const result = [...first];
            // Bound the walk: an inclusive timestamp cursor can return the same page forever.
            let page = first;
            for (let i = 0; i < rows.length && page.length === size; i++) {
              const last = page.at(-1);
              page = sorted.filter(row => repaired ? compare(row, last) > 0
                : compareTime(row, last) >= (inclusive ? 0 : 1)).slice(0, size);
              result.push(...page);
            }
            return result;
          }
          const wanted = type === 'limit' ? expected.slice(0, size) : expected;
          const fails = actual => actual.length !== wanted.length || actual.some((row, i) => row.id !== wanted[i].id);
          const oldFailure = fails(run(false));
          counts.before += Number(oldFailure);
          counts.after += Number(changed ? fails(run(true)) : oldFailure);
          counts.cases++;
        }
      }
    }
  }
  return counts;
}

function exporterEdit(source) {
  const lines = source.split(/\r?\n/);
  const index = lines.findIndex((line, i) => broken.every((text, j) => lines[i + j]?.trim() === text));
  if (index < 0 || /\b(?:const|let|var)\s+idAfter\b/.test(source) ||
      !lines.some(line => line.trim() === 'const id = DIRECTIONS.get(idDirection);')) return null;
  const nearby = lines.slice(index + broken.length, index + broken.length + 13).join('\n');
  if (!/SELECT id, timestamp, tenant FROM events\s+WHERE tenant = \? \$\{continuation\}\s+ORDER BY timestamp \$\{time\}, id \$\{id\}\s+LIMIT \?/.test(nearby) ||
      !nearby.includes('{ timestamp: last.timestamp, id: last.id }')) return null;
  let start = 0;
  for (let i = 0; i < index; i++) start = source.indexOf('\n', start) + 1;
  const newline = source[start + lines[index].length] === '\r' ? '\r\n' : '\n';
  const original = lines.slice(index, index + broken.length).join(newline);
  if (!source.startsWith(original, start)) return null;
  const end = start + original.length;
  const indent = lines[index].match(/^\s*/)[0];
  return { start, end, text: fixed.map(line => indent + line).join(newline), line: index + 2 };
}

function sqlFindings(source) {
  const tables = idTables(source);
  const results = [];
  let select = -1;
  // Recognize a bounded subset of SQL in source text; never parse or execute the host language.
  for (const marker of source.matchAll(/\b(?:SELECT\b|ORDER\s+BY\s+)/gi)) {
    if (/^select$/i.test(marker[0])) {
      select = marker.index;
      continue;
    }
    if (select < 0 || marker.index - select > 4096) continue;
    const queryStart = select;
    const head = source.slice(queryStart, marker.index).trimEnd();
    select = -1;
    if (!from.test(head) || head.includes(';')) continue;
    const start = marker.index + marker[0].length;
    const tail = source.slice(start, start + 4096) + (source.length > start + 4096 ? '\0' : '');
    const clause = tail.match(order);
    if (!clause || !timestamp.test(column(clause[1]))) continue;
    const [, key, direction = 'ASC', otherKeys, limit, commaOffset, offset] = clause;
    const whereStart = head.search(/\bWHERE\b/i);
    const filter = whereStart < 0 ? '' : head.slice(whereStart + 5).replace(sqlString, "''");
    const ranges = [...filter.matchAll(range)];
    const boundary = ranges.find(match => column(match[1]) === column(key));
    const composite = boundary && /\bOR\b/i.test(filter) &&
      [...filter.matchAll(equality)].some(match => column(match[1]) === column(key)) &&
      ranges.some(match => column(match[1]) !== column(key));
    if (composite) continue;
    if (boundary) {
      const inclusive = boundary[2].length === 2;
      results.push({ at: marker.index, type: 'keyset', inclusive, message:
        `A timestamp-only cursor boundary can ${inclusive ? 'repeat tied rows or stall' : 'skip unread rows tied with the last row of a page'}. ` +
        'Review the sort keys, cursor values, comparison directions, and continuation predicate together; no automatic edit.' });
      continue;
    }
    if (otherKeys || (!limit && !offset)) continue;
    if (offset || commaOffset) {
      results.push({ at: marker.index, type: 'offset', message:
        'OFFSET with timestamp-only ordering can skip or repeat rows across page requests if ties are returned in different orders, even with unchanged data. No automatic edit.' });
      continue;
    }
    const simple = head.match(simpleSelect);
    const preceding = source.slice(Math.max(0, queryStart - 4096), queryStart).split(';').at(-1);
    const safe = simple && tables.has(name(simple[1])) &&
      (!simple[2] || (simpleFilter.test(simple[2]) && !/\bcursor\b/i.test(filter))) &&
      (!key.includes('.') || name(key.slice(0, key.lastIndexOf('.'))) === column(simple[1])) &&
      !/\b(?:UNION|INTERSECT|EXCEPT)(?:\s+(?:ALL|DISTINCT))?\s*$/i.test(preceding) &&
      !/\bWITH\s+(?:RECURSIVE\s+)?[\w"`]+(?:\s*\([^()]*\))?\s+AS\s*\(/i.test(preceding);
    const at = start + key.length + (clause[2] ? tail.slice(key.length).match(/^\s+(?:ASC|DESC)\b/i)[0].length : 0);
    const edit = safe ? { start: at, end: at, text: `, id ${direction.toUpperCase()}` } : null;
    results.push({ at: marker.index, type: 'limit', edit, message:
      'Timestamp-only LIMIT can choose a different tied row (including for LIMIT 1) or change which rows appear at the cutoff. ' +
      (edit ? 'Confirm that id is unique and non-null for this table and that the proposed tie policy is desired before applying.'
        : 'No automatic edit: a simple single-table SELECT * and same-file evidence of its id column are required.') });
  }
  return results;
}

export function scan(source) {
  const exporter = exporterEdit(source);
  const matches = sqlFindings(source);
  const findings = [];
  const edits = [];
  const totals = { before: 0, after: 0, cases: 0 };
  const models = new Map();
  function count(type, edited, inclusive) {
    const scenario = `${type}:${edited}:${Boolean(inclusive)}`;
    if (!models.has(scenario)) models.set(scenario, model(type, edited, inclusive));
    const counts = models.get(scenario);
    for (const key of Object.keys(totals)) totals[key] += counts[key];
  }
  if (exporter) {
    findings.push({ line: exporter.line, message: 'The exporter sorts by timestamp and id but resumes using timestamp alone. A page boundary within a tie can skip unread rows. Use both cursor fields and respect the independent sort directions.' });
    edits.push(exporter);
    count('exporter', true);
  }
  let line = 1;
  let newline = source.indexOf('\n');
  for (const match of matches) {
    while (newline !== -1 && newline < match.at) {
      line++;
      newline = source.indexOf('\n', newline + 1);
    }
    findings.push({ line, message: match.message });
    if (match.edit) edits.push(match.edit);
    count(match.type, Boolean(match.edit), match.inclusive);
  }
  findings.sort((a, b) => a.line - b.line);
  edits.sort((a, b) => a.start - b.start);
  let proposed = null;
  if (edits.length) {
    const pieces = [];
    let start = 0;
    for (const edit of edits) {
      pieces.push(source.slice(start, edit.start), edit.text);
      start = edit.end;
    }
    proposed = pieces.join('') + source.slice(start);
  }
  const kind = exporter ? 'row-103-exporter' : matches.length ? 'sql-timestamp-ties' : 'none';
  const summary = totals.cases
    ? `Synthetic tie model only (input permutations, page sizes 1 and 2): ${totals.before}/${totals.cases} failing cases before, ` +
      `${totals.after}/${totals.cases} after; cases without a proposed edit are unchanged. ` +
      'No application or database was executed; these findings do not prove production data loss.'
    : 'No supported timestamp tie pattern found in the source text.';
  return { kind, summary, findings, proposed, ...totals };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== 'input.txt') throw new Error('Usage: node scan.mjs input.txt');
    process.stdout.write(`${JSON.stringify(scan(readFileSync('input.txt', 'utf8')))}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
