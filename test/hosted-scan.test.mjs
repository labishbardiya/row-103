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
    findings: [], proposed: null, schemaStatus: 'unverified', before: 0, after: 0, cases: 0,
  });
});

test('comments supply neither findings nor schema evidence and edits preserve their bytes and line offsets', () => {
  const ignored = [
    `// ${sessionsQuery}`,
    `# ${sessionsQuery}`,
    `-- ${sessionsQuery}`,
    `/* 🚧\n${sessionsQuery}\n*/`,
    `const disabled = \`-- ${sessionsQuery}\n/* ${sessionsQuery} */\`;`,
    '/* CREATE TABLE sessions (id bigint PRIMARY KEY); */',
    'const unused = `-- SELECT id FROM sessions\n`;',
  ].join('\r\n');
  assert.equal(scan(ignored).kind, 'none');
  assert.equal(scan(`/*\n${broken}\n*/`).kind, 'none');
  const query = 'const query = `SELECT * FROM sessions -- ORDER BY priority LIMIT 1\r\n' +
    'ORDER /* 🧪 ignored */ BY created_at DESC /* retain me */ LIMIT 1`;';
  const source = `${ignored}\r\n${query}`;
  const result = scan(source);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].line, source.split('\n').length);
  assert.equal(result.proposed, null);
  assert.equal(scan(source, 'CREATE TABLE sessions (id bigint PRIMARY KEY);').proposed,
    source.replace('DESC /* retain', 'DESC, id DESC /* retain'));
  assert.equal(scan(`const q = \`\${/* ${sessionsQuery} */ ''}\`;`).kind, 'none');
  assert.equal(scan(`SELECT '${sessionsQuery}';`).kind, 'none');
});

test('trusted DDL proves single-column unique and non-null timestamps without hiding unsafe shapes', () => {
  const query = 'SELECT * FROM app.events ORDER BY created_at DESC LIMIT 1;';
  for (const ddl of [
    'CREATE TABLE app.events (created_at timestamptz PRIMARY KEY, id bigint);',
    'CREATE TABLE app.events (id bigint, created_at timestamp(6) NOT NULL UNIQUE);',
    'CREATE TABLE app.events (created_at timestamp(6) NOT NULL, CONSTRAINT time_key UNIQUE (created_at));',
    'CREATE TABLE app.events (created_at timestamptz, PRIMARY KEY (created_at));',
  ]) {
    assert.equal(scan(query, ddl).kind, 'none', ddl);
    assert.equal(scan(`${ddl}\n${query}`).kind, 'none', ddl);
    assert.equal(scan('SELECT e.created_at FROM app.events AS e ORDER BY e.created_at LIMIT 10 OFFSET 2;', ddl).kind, 'none');
    assert.equal(scan('SELECT * FROM app.events WHERE created_at < $1 ORDER BY created_at DESC LIMIT 10;', ddl).kind, 'none');
    assert.equal(scan('SELECT * FROM app.events WHERE created_at <= $1 ORDER BY created_at DESC LIMIT 10;', ddl).findings.length, 1);
    assert.equal(scan('SELECT * FROM app.events e JOIN tenant t ON t.id = e.id ORDER BY e.created_at LIMIT 1;', ddl).findings.length, 1);
  }
  for (const ddl of [
    'CREATE TABLE app.events (id bigint, created_at timestamptz UNIQUE);',
    'CREATE TABLE app.events (created_at timestamptz NOT NULL, tenant bigint, PRIMARY KEY (tenant, created_at));',
    'CREATE TABLE app.events (created_at text NOT NULL DEFAULT \'UNIQUE\', CHECK (created_at <> \'\'));',
    'CREATE TABLE other.events (created_at timestamptz PRIMARY KEY);',
    '-- CREATE TABLE app.events (created_at timestamptz PRIMARY KEY);',
  ]) assert.equal(scan(query, ddl).findings.length, 1, ddl);
});

test('id status distinguishes trusted DDL, inference requiring review, and unsafe declarations', () => {
  const inferred = `SELECT id FROM sessions;\n${sessionsQuery};`;
  const proposed = inferred.replace('created_at DESC LIMIT', 'created_at DESC, id DESC LIMIT');
  assert.equal(scan(inferred).schemaStatus, 'unverified');
  assert.equal(scan(inferred).proposed, proposed);
  assert.match(scan(inferred).findings[0].message, /Confirm that id is unique and non-null/);
  assert.equal(scan(inferred, 'SELECT id FROM sessions;').schemaStatus, 'unverified');
  assert.equal(scan(sessionsQuery, 'SELECT id FROM sessions;').proposed, null);
  for (const schema of ['id bigint PRIMARY KEY', 'id bigint NOT NULL UNIQUE',
    'id bigint, PRIMARY KEY (id)', 'id bigint NOT NULL, CONSTRAINT unique_id UNIQUE (id)']) {
    const ddl = `CREATE TABLE sessions (${schema});`;
    assert.equal(scan(inferred, ddl).proposed, proposed);
    assert.equal(scan(inferred, ddl).schemaStatus, 'verified');
    assert.equal(scan(sessionsQuery, ddl).schemaStatus, 'verified');
    assert.equal(scan(`${ddl}\n${inferred}`).schemaStatus, 'verified');
  }
  for (const schema of ['id bigint', 'id bigint NOT NULL', 'id bigint UNIQUE',
    'id bigint NOT NULL, tenant bigint, UNIQUE (tenant, id)', 'id text DEFAULT \'PRIMARY KEY\'',
    'created_at timestamptz', 'id bigint /* PRIMARY KEY */']) {
    const ddl = `CREATE TABLE sessions (${schema});`;
    for (const result of [scan(inferred, ddl), scan(`${ddl}\n${inferred}`)]) {
      assert.equal(result.schemaStatus, 'unsafe', schema);
      assert.equal(result.proposed, null, schema);
      assert.equal(result.before, result.after);
    }
  }
  const migrated = scan(inferred, 'CREATE TABLE sessions (id bigint NOT NULL UNIQUE);\n' +
    'ALTER TABLE sessions ALTER COLUMN id DROP NOT NULL;');
  assert.equal(migrated.schemaStatus, 'unsafe');
  assert.equal(migrated.proposed, null);
  assert.equal(scan(broken).schemaStatus, 'verified');
  const unsafeExporter = scan(broken.replace('id INTEGER PRIMARY KEY', 'id INTEGER'));
  assert.equal(unsafeExporter.kind, 'row-103-exporter');
  assert.equal(unsafeExporter.schemaStatus, 'unsafe');
  assert.equal(unsafeExporter.proposed, null);
  assert.equal(unsafeExporter.after, unsafeExporter.before);
});

test('preserves verified sessions id across standalone unrelated nullable column additions', () => {
  const create = 'CREATE TABLE IF NOT EXISTS sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),created_at timestamptz NOT NULL);';
  const additions = [
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_event_at timestamptz NULL;',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS negotiator_conversation_id text;',
    'ALTER TABLE sessions ADD COLUMN counter_conversation_id text NULL;',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS audio_url text NULL;',
  ];
  const query = `${sessionsQuery};`;
  for (const alters of [...additions, additions.join('\n')]) {
    const ddl = `${create}\n${alters}`;
    for (const [source, sibling] of [[query, ddl], [`${ddl}\n${query}`, '']]) {
      const result = scan(source, sibling);
      assert.equal(result.schemaStatus, 'verified', alters);
      assert.equal(result.proposed, source.replace('created_at DESC LIMIT', 'created_at DESC, id DESC LIMIT'));
      assert.deepEqual(scores(result), [52, 0, 96]);
      assert.equal(scan(result.proposed, sibling).kind, 'none');
    }
  }
});

test('keeps ambiguous additions, key mutations and drops unsafe despite harmless sibling additions', () => {
  const create = 'CREATE TABLE IF NOT EXISTS sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(),created_at timestamptz NOT NULL);';
  const harmless = 'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS audio_url text NULL;';
  for (const mutation of [
    'ALTER TABLE sessions ADD COLUMN last_event_at timestamptz NULL, ALTER COLUMN id DROP NOT NULL;',
    'ALTER TABLE sessions ADD COLUMN audio_url text, ADD COLUMN negotiator_conversation_id text;',
    'ALTER TABLE sessions ADD COLUMN audio_url text UNIQUE;',
    'ALTER TABLE sessions ADD COLUMN audio_url text NOT NULL;',
    'ALTER TABLE sessions ADD COLUMN id text NULL;',
    'ALTER TABLE sessions ADD COLUMN IF NOT EXISTS id text NULL;',
    'ALTER TABLE sessions ALTER COLUMN id DROP NOT NULL;',
    'ALTER TABLE sessions DROP CONSTRAINT sessions_pkey;',
    'ALTER TABLE sessions ADD UNIQUE (audio_url);',
    'ALTER TABLE sessions DROP COLUMN id;',
    'DROP TABLE sessions;',
  ]) {
    for (const ddl of [`${create}\n${harmless}\n${mutation}`, `${create}\n${mutation}\n${harmless}`]) {
      const inferred = `SELECT id FROM sessions;\n${sessionsQuery};`;
      for (const result of [scan(inferred, ddl), scan(`${ddl}\n${inferred}`)]) {
        assert.equal(result.schemaStatus, 'unsafe', mutation);
        assert.equal(result.proposed, null, mutation);
        assert.equal(result.before, result.after);
      }
    }
  }
});

test('detects Minder-style next and previous cursor cases without editing SQLC or ORM input', () => {
  const query = `-- name: ListEvaluations :many
SELECT e.* FROM evaluations e JOIN tenants t ON t.id = e.tenant_id
WHERE t.id = sqlc.arg(tenant) AND (
  (sqlc.arg(direction) = 'next' AND e.evaluation_time < sqlc.narg('cursor')::timestamptz) OR
  (sqlc.arg(direction) = 'prev' AND e.evaluation_time > sqlc.narg('cursor')::timestamptz)
)
ORDER BY CASE WHEN sqlc.arg(direction) = 'next' THEN e.evaluation_time END DESC,
         CASE WHEN sqlc.arg(direction) = 'prev' THEN e.evaluation_time END ASC
LIMIT sqlc.arg(size)::bigint;`;
  for (const direction of ['next', 'prev']) {
    const input = query.split('\n').filter(line => !line.includes('AND e.evaluation_time') || line.includes(`'${direction}'`))
      .join('\n').replace('::timestamptz) OR', '::timestamptz)');
    const result = scan(input);
    assert.equal(result.findings.length, 1);
    assert.match(result.findings[0].message, /skip unread rows/);
    assert.equal(result.proposed, null);
    assert.equal(result.before, result.after);
  }
  assert.equal(scan(query).findings.length, 1);
  assert.equal(scan(query.replace(/e\.evaluation_time [<>] /g, 'e.evaluation_time = ')).kind, 'none');
  assert.equal(scan('orm.evaluations.findMany({ orderBy: { evaluation_time: "desc" }, take: size });').kind, 'none');
  const cast = scan('SELECT * FROM events WHERE tenant = $1::uuid ORDER BY created_at LIMIT $2;',
    'CREATE TABLE events (id bigint PRIMARY KEY);');
  assert.equal(cast.findings.length, 1);
  assert.equal(cast.proposed, null);
});

test('requires a matching compound cursor and preserves deterministic results on large mixed inputs', () => {
  const cursor = 'SELECT * FROM events WHERE tenant = $1 AND (timestamp < $2 OR (timestamp = $2 AND id > $3)) ORDER BY timestamp DESC, id ASC LIMIT $4;';
  assert.equal(scan(cursor).kind, 'none');
  for (const input of [cursor.replace('id >', 'id <'), cursor.replace('timestamp = $2', 'timestamp = $3'),
    cursor.replaceAll('$2', '?'), cursor.replace('tenant = $1 AND', 'tenant = $1 OR')]) {
    const result = scan(input);
    assert.equal(result.findings.length, 1);
    assert.equal(result.proposed, null);
  }
  const source = `/* ${`${sessionsQuery}\n`.repeat(8000)}*/\n${sessionsQuery};\n` +
    'SELECT * FROM sessions ORDER BY created_at ASC LIMIT :size;';
  const schema = 'CREATE TABLE sessions (id bigint PRIMARY KEY, created_at timestamp);';
  const result = scan(source, schema);
  assert.deepEqual(result.findings.map(finding => finding.line), [8002, 8003]);
  assert.equal(result.proposed, source.replace('DESC LIMIT 1;\n', 'DESC, id DESC LIMIT 1;\n')
    .replace('ASC LIMIT :size', 'ASC, id ASC LIMIT :size'));
  assert.deepEqual(scan(source, schema), result);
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
