import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scan } from '../hosted/lib/scan.mjs';

const fixture = new URL('../fixtures/original.mjs', import.meta.url);
const broken = readFileSync(fixture, 'utf8');
const repaired = readFileSync(new URL('../sample/exporter.mjs', import.meta.url), 'utf8');
const sessionsQuery = 'SELECT * FROM sessions WHERE negotiator_conversation_id = $1 OR counter_conversation_id = $1 ORDER BY created_at DESC LIMIT 1';
const scores = ({ before, after, cases }) => [before, after, cases];

test('repairs the exact broken exporter fixture as text and counts synthetic page walks', () => {
  const result = scan(broken);
  assert.equal(result.kind, 'row-103-exporter');
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].line, 36);
  assert.match(result.findings[0].message, /skip unread rows/);
  assert.equal(result.proposed, repaired);
  assert.deepEqual(scores(result), [192, 0, 192]);
  assert.match(result.summary, /No application or database was executed/);
  assert.deepEqual(scores(scan(repaired)), [0, 0, 0]);
  assert.equal(scan(repaired).proposed, null);
  assert.equal(scan(broken.replaceAll('\n', '\r\n')).proposed, repaired.replaceAll('\n', '\r\n'));
  assert.equal(scan(broken.replace('const id = DIRECTIONS.get(idDirection);', 'const id = customOrder;')).proposed, null);
});

test('reports the LeverageAI query without inventing id evidence or proving loss', () => {
  const source = `export const latest = \`\n${sessionsQuery}\n\`;`;
  const result = scan(source);
  assert.equal(result.kind, 'sql-timestamp-ties');
  assert.equal(result.findings[0].line, 2);
  assert.match(result.findings[0].message, /LIMIT 1/);
  assert.match(result.summary, /do not prove production data loss/);
  assert.equal(result.proposed, null);
  assert.deepEqual(scores(result), [52, 52, 96]);
  assert.deepEqual(scan(source), result);
});

test('edits single-table top-N only with evidence for its own id and preserves text and direction', () => {
  const source = `const schema = 'CREATE TABLE sessions (id bigint PRIMARY KEY, created_at timestamptz)';\nconst latest = \`${sessionsQuery}\`;`;
  const result = scan(source);
  assert.equal(result.proposed, source.replace('created_at DESC LIMIT', 'created_at DESC, id DESC LIMIT'));
  assert.match(result.findings[0].message, /Confirm that id is unique.*tie policy/);
  assert.deepEqual(scores(result), [52, 0, 96]);
  assert.equal(scan(result.proposed).kind, 'none');

  const python = 'query = """SELECT * FROM events\nORDER BY timestamp LIMIT %s"""\ninsert = "INSERT INTO events (timestamp, id) VALUES (%s, %s)"';
  assert.equal(scan(python).proposed, python.replace('timestamp LIMIT', 'timestamp, id ASC LIMIT'));
  const raw = 'SELECT id FROM events;\nSELECT * FROM events WHERE tenant = \'a\' ORDER BY updated_at ASC LIMIT 20;';
  assert.equal(scan(raw).proposed, raw.replace('updated_at ASC LIMIT', 'updated_at ASC, id ASC LIMIT'));
  const multiple = `${source}\n${python}`;
  assert.equal(scan(multiple).proposed, multiple.replace('created_at DESC LIMIT', 'created_at DESC, id DESC LIMIT')
    .replace('timestamp LIMIT', 'timestamp, id ASC LIMIT'));
});

test('does not edit OFFSET or timestamp-only cursor queries even with id evidence', () => {
  const schema = 'CREATE TABLE events (id INTEGER PRIMARY KEY, timestamp INTEGER NOT NULL);\n';
  for (const pagination of ['LIMIT 2 OFFSET 1', 'LIMIT 1, 2', 'OFFSET $1 LIMIT $2']) {
    const result = scan(`${schema}SELECT * FROM events ORDER BY timestamp DESC ${pagination};`);
    assert.equal(result.proposed, null);
    assert.match(result.findings[0].message, /OFFSET.*skip or repeat/);
    assert.ok(result.before > 0);
    assert.equal(result.before, result.after);
  }
  for (const [operator, message] of [['<', /skip unread rows/], ['<=', /repeat tied rows/]]) {
    const result = scan(`${schema}SELECT * FROM events WHERE timestamp ${operator} $1 ORDER BY timestamp DESC, id ASC LIMIT $2;`);
    assert.equal(result.proposed, null);
    assert.match(result.findings[0].message, message);
    assert.ok(result.before > 0);
    assert.equal(result.before, result.after);
  }
  const corrected = `${schema}SELECT * FROM events WHERE timestamp < $1 OR (timestamp = $1 AND id > $2) ORDER BY timestamp DESC, id ASC LIMIT $3;`;
  assert.equal(scan(corrected).kind, 'none');
});

test('leaves ambiguous or unrelated text untouched', () => {
  const query = 'SELECT * FROM events ORDER BY created_at DESC LIMIT 1;';
  assert.equal(scan(`CREATE TABLE other (id INTEGER);\n${query}`).proposed, null);
  assert.equal(scan(`CREATE TABLE events ("ID" INTEGER);\n${query}`).proposed, null);
  const schema = 'CREATE TABLE events (id INTEGER);\n';
  for (const variant of [query.replace('*', 'created_at'), query.replace('events', 'events JOIN other USING (id)'),
    `SELECT * FROM other UNION ALL ${query}`, `WITH events AS (SELECT created_at FROM other) ${query}`]) {
    const result = scan(schema + variant);
    assert.equal(result.findings.length, 1);
    assert.equal(result.proposed, null);
  }
  for (const variant of ['ORDER BY priority DESC LIMIT 1', 'ORDER BY created_at DESC, id DESC LIMIT 1',
    'ORDER BY created_at DESC']) {
    assert.equal(scan(`${schema}SELECT * FROM events ${variant};`).kind, 'none');
  }
  assert.deepEqual(scan('throw new Error("must not execute");'), {
    kind: 'none', summary: 'No supported timestamp tie pattern found in the source text.',
    findings: [], proposed: null, before: 0, after: 0, cases: 0,
  });
});

test('direct CLI prints only the same JSON result', t => {
  const module = fileURLToPath(new URL('../hosted/lib/scan.mjs', import.meta.url));
  const cwd = mkdtempSync(join(tmpdir(), 'hosted-scan-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyFileSync(fixture, join(cwd, 'input.txt'));
  const result = spawnSync(process.execPath, [module, 'input.txt'], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, `${JSON.stringify(scan(broken))}\n`);
});
