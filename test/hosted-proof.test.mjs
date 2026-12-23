import assert from 'node:assert/strict';
import test from 'node:test';
import { challengeEdit, issueProof, verifyProof } from '../hosted/lib/proof.mjs';

const sql = 'SELECT * FROM sessions WHERE negotiator_conversation_id = $1 OR counter_conversation_id = $1 ORDER BY created_at DESC LIMIT 1';
const source = `const result = await pool.query(\`${sql}\`, [conversationId]);`;
const repair = text => text.replace(/(ORDER BY [\w.]+)( ASC| DESC)?(?= LIMIT)/, (_, head, direction) => `${head}${direction ?? ''}, id${direction ?? ' ASC'}`);
const proposed = repair(source);
const context = { login: 'Octocat', repo: 'Octocat/Example', path: 'src/query.js', base: 'a'.repeat(40), original: source, proposed };

function secret(t) {
  const previous = process.env.ROW_SECRET;
  // Deterministic test-only key, never a deployed secret.
  process.env.ROW_SECRET = Buffer.alloc(32, 7).toString('base64');
  t.after(() => {
    if (previous === undefined) delete process.env.ROW_SECRET;
    else process.env.ROW_SECRET = previous;
  });
}
const input = () => ({ ...context, repairStatus: 'verified', schemaStatus: 'unknown', challenge: challengeEdit(source, proposed), impact: { changed: 1 } });

test('exact LeverageAI backtick query exercises DESC top-one ties at both endpoints', () => {
  const result = challengeEdit(source, proposed);
  assert.equal(result.ok, true);
  assert.equal(result.cases, 48);
  assert.ok(result.before > 0);
  assert.equal(result.after, 0);
  assert.equal(result.example.limit, 1);
  assert.ok(result.example.before.length <= 4);
  assert.match(result.reason, /Synthetic SQLite only/);
  assert.ok(JSON.stringify(result).length < 1500);
  assert.ok(!JSON.stringify(result).includes(sql));
});

test('ASC, DESC, implicit ASC, filters and bounded top-N survive insertion orders', () => {
  for (const direction of ['', ' ASC', ' DESC']) {
    for (const filter of ['', ' WHERE tenant_id = $1', ' WHERE tenant_id = $1 OR peer_id = $1']) {
      for (const limit of ['1', '2', '5', '20', '32', '$2']) {
        const original = `SELECT * FROM events${filter} ORDER BY created_at${direction} LIMIT ${limit}`;
        const result = challengeEdit(original, repair(original));
        assert.equal(result.ok, true, original);
        assert.ok(result.before > 0, original);
        assert.equal(result.after, 0, original);
        assert.ok(result.cases >= 48);
      }
    }
  }
});

test('rejects mutations, unsupported queries and unsafe or oversized inputs', () => {
  const wrong = [
    proposed.replace('id DESC', 'id ASC'),
    proposed.replace('sessions', 'other'),
    proposed.replace('LIMIT 1', 'LIMIT 2'),
    proposed.replace(', id DESC', ', id DESC, tenant_id'),
    source,
  ];
  for (const value of wrong) assert.equal(challengeEdit(source, value).ok, false);
  for (const original of [
    sql.replace('LIMIT 1', 'LIMIT 33'),
    sql.replace('LIMIT 1', 'LIMIT 0'),
    sql.replace('created_at', 'unknown'),
    sql.replace('SELECT *', 'SELECT id'),
    sql.replace('sessions WHERE', 'sessions JOIN other ON true WHERE'),
    `// ${sql}`,
    `const q = \`${sql} \${untrusted}\`;`,
    sql.replace('LIMIT 1', 'LIMIT 1 OFFSET 1'),
    sql.replace('ORDER BY', 'GROUP BY id ORDER BY'),
  ]) assert.equal(challengeEdit(original, repair(original)).ok, false, original);
  for (const value of [null, '', {}, 'x'.repeat(100000)]) {
    assert.equal(challengeEdit(value, proposed).ok, false);
    assert.equal(challengeEdit(source, value).ok, false);
  }
});

test('proof authenticates exact context and returns only public review metadata', t => {
  secret(t);
  const data = input();
  const proof = issueProof(data);
  assert.equal(typeof proof, 'string');
  const expected = { schemaStatus: data.schemaStatus, challenge: data.challenge, impact: data.impact, repairStatus: data.repairStatus };
  assert.deepEqual(verifyProof(proof, context), expected);
  assert.deepEqual(verifyProof(proof, { ...context, login: 'octocat', repo: 'octocat/example' }), expected);
  const wire = Buffer.from(proof.split('.')[0], 'base64url').toString();
  assert.ok(!wire.includes(sql));
  assert.ok(!wire.includes(context.base));
  for (const field of ['login', 'repo', 'path', 'base', 'original', 'proposed']) {
    assert.equal(verifyProof(proof, { ...context, [field]: `${context[field]}x` }), null, field);
    assert.equal(verifyProof(proof, { ...context, [field]: undefined }), null, field);
  }
  assert.equal(verifyProof(proof, { ...context, login: 'another-user' }), null);
  assert.equal(verifyProof(proof, { ...context, original: `${source}\r\n` }), null);
});

test('rejects corrupt receipts, expiry, future receipts and missing keys', t => {
  secret(t);
  let now = 1700000000000;
  t.mock.method(Date, 'now', () => now);
  const proof = issueProof(input());
  const [payload, mac] = proof.split('.');
  for (const value of [null, {}, '', 'x'.repeat(9000), `${payload}.`, `${payload}.${mac.slice(1)}`, `${payload}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`, `${payload}A.${mac}`]) {
    assert.equal(verifyProof(value, context), null);
  }
  now += 60 * 60 * 1000 - 1;
  assert.ok(verifyProof(proof, context));
  now++;
  assert.equal(verifyProof(proof, context), null);
  now -= 60 * 60 * 1000 + 1;
  assert.equal(verifyProof(proof, context), null);
  delete process.env.ROW_SECRET;
  assert.equal(verifyProof(proof, context), null);
  assert.equal(issueProof(input()), null);
  process.env.ROW_SECRET = 'not-base64';
  assert.equal(issueProof(input()), null);
});

test('only verified safe bounded public metadata can be issued', t => {
  secret(t);
  for (const patch of [
    { repairStatus: 'suggested' }, { schemaStatus: 'unsafe' },
    { challenge: { ok: false } }, { challenge: null },
    { impact: { token: 'do-not-copy' } }, { impact: { source } },
    { impact: { description: source } }, { impact: { x: 'x'.repeat(2000) } },
    { original: 'x'.repeat(100000) }, { login: '' },
  ]) assert.equal(issueProof({ ...input(), ...patch }), null);
  const impact = {};
  Object.defineProperty(impact, 'value', { enumerable: true, get() { throw new Error('must not invoke'); } });
  assert.equal(issueProof({ ...input(), impact }), null);
});
