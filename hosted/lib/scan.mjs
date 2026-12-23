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
const timestamp = /^(?:timestamp|ts|last_seen|evaluation_time|(?:created|updated|modified|inserted|deleted|published|occurred|recorded|event|sent|received|started|finished|completed|processed|logged|last_seen)_?(?:at|on|time|timestamp)|(?:creation|update)_?time)$/i;
const partName = part => part.startsWith('"') || part.startsWith('`') ? part.slice(1, -1) : part.toLowerCase();
const name = value => value.split('.').map(partName).join('.');
const column = value => partName(value.split('.').at(-1));
const value = `(?:${binding}|-?\\d+(?:\\.\\d+)?|'(?:[^']|'')*'|NULL\\b|TRUE\\b|FALSE\\b)`;
const comparison = `${qualified}\\s*(?:(?:=|!=|<>|<=|>=|<|>)\\s*${value}|IS\\s+(?:NOT\\s+)?NULL\\b)`;
const simpleFilter = new RegExp(`^${comparison}(?:\\s+(?:AND|OR)\\s+${comparison})*\\s*$`, 'i');
const sqlcArg = String.raw`sqlc\.(?:n?arg)\(\s*(?:[a-z_]\w*|'[a-z_]\w*')\s*\)`;
const cursorBinding = `(?:${binding}|${sqlcArg})(?![\\w$])`;
const range = new RegExp(`(${qualified})\\s*(<=|>=|<|>)\\s*(${cursorBinding})`, 'gi');
const compoundBody = `(${qualified})\\s*([<>])\\s*(${binding})\\s+OR\\s*\\(\\s*` +
  `(${qualified})\\s*=\\s*(${binding})\\s+AND\\s+(${qualified})\\s*([<>])\\s*${binding}\\s*\\)`;
const compound = new RegExp(`^\\s*${compoundBody}\\s*$`, 'i');
const guardedCompound = new RegExp(`^\\s*(?:${comparison}\\s+AND\\s+)*\\(\\s*${compoundBody}\\s*\\)\\s*$`, 'i');
const secondKey = new RegExp(`^\\s*,\\s*(${qualified})(?:\\s+(ASC|DESC)\\b)?\\s*$`, 'i');
const sqlString = /'(?:[^']|'')*'/g;
const sqlStart = /\b(?:SELECT\s+(?=[\w*'"`($])|CREATE\s+TABLE\b|INSERT\s+INTO\b|ALTER\s+TABLE\b|WITH\s+(?=\w+\s+AS\b))/iy;
const plainSelect = new RegExp(`^SELECT\\s+(?:(?:${identifier}\\.)?\\*|${qualified}(?:\\s*,\\s*${qualified})*)\\s+FROM\\s+(${qualified})` +
  `(?:\\s+(?:AS\\s+)?((?!WHERE\\b)${identifier}))?(?:\\s+WHERE\\s+[\\s\\S]+)?$`, 'i');
const dynamicCase = `CASE\\s+WHEN\\s+[^;]{1,256}?\\s+THEN\\s+(${qualified})(?:\\s+ELSE\\s+NULL)?\\s+END(?:\\s+(?:ASC|DESC))?`;
const dynamicOrder = new RegExp(`^${dynamicCase}(?:\\s*,\\s*${dynamicCase})?\\s+LIMIT\\s+` +
  String.raw`sqlc\.arg\(\s*(?:size|'size')\s*\)\s*::\s*bigint\b(?=\s*(?:[;"'\x60]|$))`, 'i');

// Keep UTF-16 offsets and newlines. Scan text, not a host-language AST; quoted SQL
// remains visible, and template interpolations are lexed as host code again.
function withoutComments(source) {
  const pieces = [];
  let start = 0;
  const stack = [{ sql: false }];
  const mask = (from, to) => {
    pieces.push(source.slice(start, from), source.slice(from, to).replace(/[^\r\n]/g, ' '));
    start = to;
  };
  for (let i = 0; i < source.length;) {
    const frame = stack.at(-1);
    const ch = source[i];
    const pair = source.slice(i, i + 2);
    if (frame.quote && ch === '\\') { i += 2; continue; }
    if (frame.quote === '`' && pair === '${') {
      stack.push({ braces: 1, sql: false });
      i += 2;
      continue;
    }
    if (frame.literal) {
      if (ch === frame.literal) {
        if (source[i + 1] === ch) { i += 2; continue; }
        const literal = source.slice(frame.literalStart, i);
        // Retain simple quoted identifiers and sqlc's named arguments, but not
        // keywords embedded in SQL data values or complex quoted identifiers.
        if (!(ch === "'" ? /^(?!select$)[a-z_]\w*$/i : /^[a-z_]\w*$/i).test(literal)) mask(frame.literalStart, i);
        frame.literal = null;
      }
      i++;
      continue;
    }
    if (frame.quote && source.startsWith(frame.quote, i)) {
      stack.pop();
      i += frame.quote.length;
      continue;
    }
    if (!frame.quote && frame.braces && ch === '}') {
      if (!--frame.braces) stack.pop();
    } else if (!frame.quote && frame.braces && ch === '{') frame.braces++;
    const linePrefix = () => {
      let j = i;
      while (j > (frame.quoteStart ?? 0) && /[^\S\r\n]/.test(source[j - 1])) j--;
      return j === (frame.quoteStart ?? 0) || /[\r\n]/.test(source[j - 1]);
    };
    if (pair === '/*' && (!frame.quote || frame.sql || linePrefix())) {
      let depth = 1;
      let end = i + 2;
      while (end < source.length && depth) {
        const token = source.slice(end, end + 2);
        if (frame.sql && token === '/*') { depth++; end += 2; }
        else if (token === '*/') { depth--; end += 2; }
        else if (frame.quote && source.startsWith(frame.quote, end)) break;
        else end++;
      }
      mask(i, end);
      i = end;
      continue;
    }
    if ((!frame.quote && (pair === '//' || (ch === '#' && linePrefix()))) ||
        (pair === '--' && (frame.sql || linePrefix() || (!frame.quote && /[;\s]/.test(source[i - 1] ?? ''))))) {
      let end = i + 2;
      while (end < source.length && !/[\r\n]/.test(source[end]) &&
        !(frame.quote && source.startsWith(frame.quote, end))) end++;
      mask(i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      if (frame.sql) {
        frame.literal = ch;
        frame.literalStart = i + 1;
      }
      else if (!frame.quote) {
        const triple = ch !== '`' && source.slice(i, i + 3) === ch.repeat(3);
        const quote = triple ? ch.repeat(3) : ch;
        stack.push({ quote, quoteStart: i + quote.length, sql: false });
        i += quote.length;
        continue;
      }
    }
    if (ch === ';' && !frame.quote) frame.sql = false;
    if (!frame.sql && /[sciaduwo]/i.test(ch)) {
      sqlStart.lastIndex = i;
      if (sqlStart.test(source)) frame.sql = true;
    }
    i++;
  }
  pieces.push(source.slice(start));
  return pieces.join('');
}

const tableStart = new RegExp(`\\bCREATE\\s+TABLE(?:\\s+IF\\s+NOT\\s+EXISTS)?\\s+(${qualified})\\s*\\(`, 'gi');
const schemaMutation = new RegExp(`\\b(?:ALTER\\s+TABLE|DROP\\s+TABLE)(?:\\s+IF\\s+EXISTS)?(?:\\s+ONLY)?\\s+(${qualified})`, 'gi');
const nullableColumnAdd = new RegExp(
  `^\\s+ADD\\s+COLUMN(?:\\s+IF\\s+NOT\\s+EXISTS)?\\s+(${identifier})\\s+(?:text|timestamptz)(?:\\s+NULL)?\\s*;$`, 'i',
);
const fieldStart = new RegExp(`^(${identifier})\\s+`, 'i');
const tableKey = new RegExp(
  `^(?:CONSTRAINT\\s+${identifier}\\s+)?(PRIMARY\\s+KEY|UNIQUE)\\s*\\(\\s*(${identifier})\\s*\\)$`, 'i',
);
// Skip nested expressions and literals when splitting DDL or inspecting column constraints.
const ddlToken = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|[(),;'"`]|[^(),;'"`]+/y;
function ddlFields(source, start) {
  const fields = [];
  let depth = 0;
  let field = start;
  ddlToken.lastIndex = start;
  for (let token; (token = ddlToken.exec(source));) {
    if (token[0] === ';' || /^["'`]$/.test(token[0])) break;
    if (token[0] === '(') depth++;
    if (token[0] === ')' && depth-- === 0) return [...fields, source.slice(field, token.index).trim()];
    if (token[0] === ',' && depth === 0) {
      fields.push(source.slice(field, token.index).trim());
      field = ddlToken.lastIndex;
    }
  }
  return null;
}

function balancedSql(head) {
  let depth = 0;
  ddlToken.lastIndex = 0;
  for (let token; (token = ddlToken.exec(head));) {
    if (token[0] === '(') depth++;
    if (token[0] === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function columnConstraints(field, start) {
  let depth = 0;
  const parts = [];
  ddlToken.lastIndex = start;
  for (let token; (token = ddlToken.exec(field));) {
    if (token[0] === '(') { depth++; parts.push(' ! '); }
    else if (token[0] === ')') depth--;
    else if (!depth) parts.push(/^["'`]/.test(token[0]) ? ' ! ' : token[0]);
  }
  // Don't mistake a constraint name or a referential action for a declaration.
  return parts.join('').replace(/\bCONSTRAINT\s+(?:\w+|!)\s+/gi, ' ! ').split(/\bREFERENCES\b/i)[0];
}

function readSchema(...sources) {
  const tables = new Map();
  for (const source of sources) {
    for (const match of source.matchAll(tableStart)) {
      const start = match.index + match[0].length;
      const fields = ddlFields(source.slice(start, start + 32768), 0) ?? [];
      const table = name(match[1]);
      const keys = new Map();
      const columns = new Map();
      for (const field of fields) {
        const key = field.match(tableKey);
        if (key) {
          const col = partName(key[2]);
          keys.set(col, /^PRIMARY/i.test(key[1]) || keys.get(col) || false);
          continue;
        }
        const def = field.match(fieldStart);
        if (!def || /^(?:CHECK|CONSTRAINT|EXCLUDE|FOREIGN|PRIMARY|UNIQUE|LIKE)$/i.test(def[1])) continue;
        const constraints = columnConstraints(field, def[0].length);
        const primary = /\bPRIMARY\s+KEY\b/i.test(constraints);
        columns.set(partName(def[1]), { primary,
          nonnull: /\bNOT\s+NULL\b/i.test(constraints), unique: /\bUNIQUE\b/i.test(constraints) });
      }
      const proven = new Set();
      for (const [col, { primary, nonnull, unique }] of columns) {
        if (primary || keys.get(col) || (nonnull && (unique || keys.has(col)))) proven.add(col);
      }
      // Multiple definitions are not a license to pick the most favorable one.
      const previous = tables.get(table);
      tables.set(table, previous ? new Set([...previous].filter(col => proven.has(col))) : proven);
    }
  }
  // Do not replay migrations. Only standalone, unrelated nullable additions
  // leave an already-proven id intact; all other mutations invalidate evidence.
  for (const source of sources) {
    for (const match of source.matchAll(schemaMutation)) {
      const table = name(match[1]);
      const proven = tables.get(table);
      const start = match.index + match[0].length;
      const end = source.indexOf(';', start);
      const added = /^ALTER\b/i.test(match[0]) && end !== -1 &&
        source.slice(start, end + 1).match(nullableColumnAdd);
      if (proven?.has('id') && added && !proven.has(partName(added[1]))) continue;
      tables.set(table, new Set());
    }
  }
  return tables;
}

function inferredIdTables(source) {
  const tables = new Set();
  const insert = new RegExp(`\\bINSERT\\s+INTO\\s+(${qualified})\\s*\\(\\s*(${identifier}(?:\\s*,\\s*${identifier})*)\\s*\\)`, 'gi');
  for (const match of source.matchAll(insert)) {
    if (match[2].split(',').some(field => partName(field.trim()) === 'id')) tables.add(name(match[1]));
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

function exporterEdit(source, originalSource) {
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
  if (!originalSource.startsWith(original, start)) return null;
  const end = start + original.length;
  const indent = lines[index].match(/^\s*/)[0];
  return { start, end, text: fixed.map(line => indent + line).join(newline), line: index + 2 };
}

function idStatus(schema, table) {
  return !schema.has(table) ? 'unverified' : schema.get(table).has('id') ? 'verified' : 'unsafe';
}

function sqlFindings(source, schema) {
  const inferred = inferredIdTables(source);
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
    const dynamic = !clause && tail.match(dynamicOrder);
    if (dynamic && (column(dynamic[1]) !== 'evaluation_time' || (dynamic[2] && name(dynamic[2]) !== name(dynamic[1])))) continue;
    if (!dynamic && (!clause || !timestamp.test(column(clause[1])))) continue;
    const [, key, direction = 'ASC', otherKeys, limit, commaOffset, offset] = clause || dynamic;
    const preceding = source.slice(Math.max(0, queryStart - 4096), queryStart).split(';').at(-1);
    const isolated = !/\b(?:UNION|INTERSECT|EXCEPT)(?:\s+(?:ALL|DISTINCT))?\s*\(*$/i.test(preceding.trimEnd()) &&
      !/\bWITH\s+(?:RECURSIVE\s+)?[\w"`]+(?:\s*\([^()]*\))?\s+AS\s*(?:(?:NOT\s+)?MATERIALIZED\s+)?\(/i.test(preceding) &&
      !/\b(?:UNION|INTERSECT|EXCEPT|GROUP\s+BY|HAVING|WINDOW)\b/i.test(head);
    const relation = isolated && head.match(plainSelect);
    const qualifier = key.includes('.') ? name(key.slice(0, key.lastIndexOf('.'))) : null;
    const whereStart = head.search(/\bWHERE\b/i);
    const rawFilter = whereStart < 0 ? '' : head.slice(whereStart + 5);
    const filter = rawFilter.replace(sqlString, "''");
    const boundary = [...rawFilter.matchAll(range)].find(match => column(match[1]) === column(key) &&
      (!qualifier || !match[1].includes('.') || name(match[1]) === name(key)));
    if (boundary?.[2].length !== 2 && relation &&
        (!qualifier || qualifier === (relation[2] ? partName(relation[2]) : column(relation[1]))) &&
        schema.get(name(relation[1]))?.has(column(key)) && balancedSql(head)) continue;
    const nextKey = !dynamic && otherKeys && otherKeys.match(secondKey);
    const cursor = nextKey && (rawFilter.match(compound) || rawFilter.match(guardedCompound));
    const step = dir => dir.toUpperCase() === 'DESC' ? '<' : '>';
    if (cursor && name(cursor[1]) === name(key) && name(cursor[4]) === name(key) &&
        name(cursor[6]) === name(nextKey[1]) && name(key) !== name(nextKey[1]) &&
        cursor[3] === cursor[5] && cursor[3] !== '?' && cursor[3] !== '%s' &&
        cursor[2] === step(direction) && cursor[7] === step(nextKey[2] || 'ASC')) continue;
    if (boundary) {
      const inclusive = boundary[2].length === 2;
      results.push({ at: marker.index, type: 'keyset', inclusive, message:
        `A timestamp-only cursor boundary can ${inclusive ? 'repeat tied rows or stall' : 'skip unread rows tied with the last row of a page'}. ` +
        'Review the sort keys, cursor values, comparison directions, and continuation predicate together; no automatic edit.' });
      continue;
    }
    if (dynamic || otherKeys || (!limit && !offset)) continue;
    if (offset || commaOffset) {
      results.push({ at: marker.index, type: 'offset', message:
        'OFFSET with timestamp-only ordering can skip or repeat rows across page requests if ties are returned in different orders, even with unchanged data. No automatic edit.' });
      continue;
    }
    const simple = isolated && head.match(simpleSelect);
    const eligible = simple && (!simple[2] || (simpleFilter.test(simple[2]) && !/\bcursor\b/i.test(filter))) &&
      (!qualifier || qualifier === column(simple[1]));
    const table = eligible ? name(simple[1]) : null;
    const schemaStatus = table ? idStatus(schema, table) : undefined;
    const safe = schemaStatus === 'verified' || (schemaStatus === 'unverified' && inferred.has(table));
    const at = start + key.length + (clause[2] ? tail.slice(key.length).match(/^\s+(?:ASC|DESC)\b/i)[0].length : 0);
    const edit = safe ? { start: at, end: at, text: `, id ${direction.toUpperCase()}` } : null;
    results.push({ at: marker.index, type: 'limit', edit, schemaStatus, message:
      'Timestamp-only LIMIT can choose a different tied row (including for LIMIT 1) or change which rows appear at the cutoff. ' +
      (edit ? 'Confirm that id is unique and non-null for this table and that the proposed tie policy is desired before applying.'
        : schemaStatus === 'unsafe' ? 'No automatic edit: the declared schema does not establish a unique, non-null id for this table.'
          : 'No automatic edit: a simple single-table SELECT * and evidence of its id column are required.') });
  }
  return results;
}

export function scan(source, schemaText = '') {
  const visible = withoutComments(source);
  const schema = readSchema(visible, withoutComments(schemaText));
  const exporter = schema.get('events')?.has('timestamp') ? null : exporterEdit(visible, source);
  const exporterStatus = exporter ? idStatus(schema, 'events') : undefined;
  const matches = sqlFindings(visible, schema);
  // Report the least certain eligible id across a scan, not the most favorable one.
  const statuses = [exporterStatus, ...matches.map(match => match.schemaStatus)].filter(Boolean);
  const schemaStatus = statuses.includes('unsafe') ? 'unsafe'
    : statuses.length && statuses.every(status => status === 'verified') ? 'verified' : 'unverified';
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
    const message = 'The exporter sorts by timestamp and id but resumes using timestamp alone. A page boundary within a tie can skip unread rows. Use both cursor fields and respect the independent sort directions.';
    findings.push({ line: exporter.line, message: message + (exporterStatus === 'unsafe'
      ? ' No automatic edit: the declared schema does not establish a unique, non-null id.'
      : exporterStatus === 'unverified' ? ' Confirm that id is unique and non-null before applying.' : '') });
    if (exporterStatus !== 'unsafe') edits.push(exporter);
    count('exporter', exporterStatus !== 'unsafe');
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
  return { kind, summary, findings, proposed, schemaStatus, ...totals };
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
