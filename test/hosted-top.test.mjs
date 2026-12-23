import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../hosted/lib/scan.mjs';

const latest = [
  'const { rows } = await pool.query(`',
  '  SELECT * FROM sessions',
  '  WHERE negotiator_conversation_id = $1 OR counter_conversation_id = $1',
  '  ORDER BY created_at DESC LIMIT 1',
  '`, [conversationId]);',
].join('\n');
const withLookup = sql => `const { rows } = await pool.query(\`${sql}\`, [id]);\n${latest}`;

test('a direct sessions ID lookup supports a deterministic latest-session query', () => {
  for (const lookup of [
    'SELECT * FROM sessions WHERE id = $1',
    'SELECT * FROM sessions WHERE id = $1 AND active = TRUE',
  ]) {
    const source = withLookup(lookup);
    const result = scan(source);
    assert.equal(result.findings.length, 1);
    assert.equal(result.proposed, source.replace('ORDER BY created_at DESC LIMIT 1', 'ORDER BY created_at DESC, id DESC LIMIT 1'));
    assert.ok(result.before > 0);
    assert.equal(result.after, 0);
  }
});

test('only a direct same-table lookup with a first bound ID predicate counts', () => {
  for (const lookup of [
    'SELECT * FROM accounts WHERE id = $1',
    'SELECT * FROM sessions JOIN accounts ON accounts.session_id = sessions.id WHERE id = $1',
    'SELECT * FROM sessions AS s WHERE id = $1',
    'SELECT * FROM sessions WHERE active = TRUE AND id = $1',
    'SELECT * FROM sessions WHERE id = 1',
    'SELECT * FROM sessions WHERE id = $1 + 1',
    'SELECT * FROM sessions WHERE id = $1::integer',
  ]) {
    const result = scan(withLookup(lookup));
    assert.equal(result.findings.length, 1, lookup);
    assert.equal(result.proposed, null, lookup);
    assert.ok(result.before > 0, lookup);
    assert.equal(result.after, result.before, lookup);
  }
});
