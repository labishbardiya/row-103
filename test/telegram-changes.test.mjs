import assert from 'node:assert/strict';
import test from 'node:test';
import { changedFiles } from '../telegram/changes.mjs';

const now = Date.parse('2026-12-22T19:15:00Z'); // 00:45 on 23 December IST.
const scan = () => changedFiles('acme/Example', 'Alice', now);
const commit = n => ({
  sha: String(n).padStart(40, '0'),
  author: { login: 'alice' },
  commit: { author: { date: '2026-12-22T18:30:00Z' } },
});
const file = (filename, status = 'modified') => ({ filename, status });
function github(t, responses) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: new URL(url), options });
    const body = responses.shift();
    assert.ok(body, 'unexpected GitHub request');
    return body instanceof Response ? body : Response.json(body);
  });
  return calls;
}

test('daily scope starts at midnight in India and lists anonymous default branch commits', async t => {
  const calls = github(t, [[commit(1)], { ...commit(1), files: [file('db.ts'), file('ops/sub.sql')] }]);
  assert.deepEqual(await scan(), { paths: ['db.ts', 'ops/sub.sql'], limited: false });
  const { url } = calls[0];
  assert.equal(url.pathname, '/repos/acme/Example/commits');
  assert.equal(url.searchParams.get('author'), 'Alice');
  assert.equal(url.searchParams.has('sha'), false);
  assert.equal(Date.parse(url.searchParams.get('since')), Date.parse('2026-12-22T18:30:00Z'));
  assert.equal(Date.parse(url.searchParams.get('until')), now);
  assert.equal(calls.length, 2);
  for (const { url, options } of calls) {
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(new Headers(options.headers).has('Authorization'), false);
    assert.ok(options.signal);
    assert.equal(options.redirect, 'error');
  }
});

test('caps discovery at five commits and four source paths without hiding omissions', async t => {
  const commits = Array.from({ length: 6 }, (_, n) => commit(n + 1));
  const calls = github(t, [commits, ...commits.map((c, i) => ({ ...c, files: [file(i + '.js')] }))]);
  assert.deepEqual(await scan(), { paths: ['0.js', '1.js', '2.js', '3.js'], limited: true });
  assert.ok(calls.length <= 6);
});

test('deduplicates files, respects removals and renames, and skips unsafe or unsupported paths', async t => {
  github(t, [[commit(2), commit(1)],
    { ...commit(2), files: [file('gone.ts', 'removed'), file('readme.md'), file('../unsafe.js'),
      { ...file('new.ts', 'renamed'), previous_filename: 'old.ts' }] },
    { ...commit(1), files: [file('old.ts'), file('new.ts'), file('gone.ts'), file('other.py')] },
  ]);
  assert.deepEqual(await scan(), { paths: ['new.ts', 'other.py'], limited: true });
});

test('flags pages withheld by GitHub and returns empty results without inventing targets', async t => {
  github(t, [[commit(1)], Response.json({ ...commit(1), files: [file('src.ts')] },
    { headers: { Link: '<https://example.com>; rel="next"' } }), []]);
  assert.deepEqual(await scan(), { paths: ['src.ts'], limited: true });
  assert.deepEqual(await scan(), { paths: [], limited: false });
});

test('invalid targets, mismatched commits, and oversized or failed responses fail closed', async t => {
  const calls = github(t, [
    [{ ...commit(1), author: { login: 'bob' } }],
    [commit(1)], { ...commit(2), files: [] },
    new Response('private information', { status: 403 }),
    new Response('x'.repeat(2_000_000)),
  ]);
  await assert.rejects(changedFiles('acme/../x', 'Alice', now));
  await assert.rejects(changedFiles('acme/app', 'Alice&other=bob', now));
  await assert.rejects(changedFiles('acme/app', 'Alice', NaN));
  assert.equal(calls.length, 0);
  for (let i = 0; i < 4; i++) await assert.rejects(scan(), /public GitHub/);
});

test('older authored changes and future commits do not enter the requested IST window', async t => {
  const before = commit(1);
  before.commit.author.date = '2026-12-22T18:29:59Z';
  const after = commit(2);
  after.commit.author.date = '2026-12-22T19:15:01Z';
  const calls = github(t, [[before, after]]);
  assert.deepEqual(await scan(), { paths: [], limited: true });
  assert.equal(calls.length, 1);
});
