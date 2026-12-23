import assert from 'node:assert/strict';
import test from 'node:test';
import { consult } from '../live-specialists.mjs';

const metrics = { cases: 92, failures: 2.4, missing: 1, controls: 16, ignored: 'private source' };

function fakeOllama(t, answer) {
  return t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (answer instanceof Error) throw answer;
    const body = JSON.parse(init.body);
    const response = { message: { role: 'assistant', content: answer }, done: true, done_reason: 'stop' };
    return body.stream ? new Response(`${JSON.stringify(response)}\n`) : Response.json(response);
  });
}

for (const [role, choice, name, guidance] of [
  ['investigate', 'tie-break', 'investigator', 'Check whether continuation omits the ID tie-break at equal timestamps.'],
  ['review', 'desc/asc', 'reviewer', 'Prioritize the descending timestamp, ascending ID regression check.'],
]) {
  test(`${role} makes one local Omega request and emits only trusted guidance`, async t => {
    const fetch = fakeOllama(t, choice);
    const events = [];
    assert.equal(await consult(role, metrics, event => events.push(event)), guidance);
    assert.deepEqual(events, [`${role} (${name}): ${guidance}`]);
    assert.equal(fetch.mock.callCount(), 1);
    const [url, { body }] = fetch.mock.calls[0].arguments;
    assert.equal(new URL(url).hostname, 'localhost');
    const request = JSON.parse(body);
    assert.equal(request.model, 'qwen2.5vl:3b');
    assert.equal(request.tools?.length ?? 0, 0);
    assert.match(body, /failures\\":2/);
    assert.doesNotMatch(body, /private source|ignored/);
  });
}

for (const answer of ['tie-break and private output', 'desc/asc', new Error('private offline error')]) {
  test('invalid or unavailable model answers do not escape the specialist', async t => {
    const fetch = fakeOllama(t, answer);
    const events = [];
    assert.equal(await consult('investigate', metrics, event => events.push(event)), null);
    assert.deepEqual(events, ['investigate (investigator): unavailable; continue without specialist guidance.']);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test('invalid roles and unsafe totals never make a request', async t => {
  const fetch = fakeOllama(t, 'tie-break');
  const events = [];
  const emit = event => events.push(event);
  await assert.rejects(consult('constructor', metrics, emit), /invalid specialist role/);
  for (const failures of ['1', NaN, Infinity, -1, 2 ** 53]) {
    assert.equal(await consult('investigate', { ...metrics, failures }, emit), null);
  }
  assert.equal(events.length, 5);
  assert.ok(events.every(event => event.includes('unavailable')));
  assert.equal(fetch.mock.callCount(), 0);
});

test('only allowlisted counts reach the reviewer and only valid choices reach the scheduler', async t => {
  const fetch = fakeOllama(t, 'asc/desc');
  const choices = [];
  const mixed = { 'asc/desc': 2, 'desc/asc': 0, other: 'private' };
  await consult('review', { ...metrics, mixed }, () => {}, value => choices.push(value));
  assert.deepEqual(choices, ['asc/desc']);
  const body = fetch.mock.calls[0].arguments[1].body;
  assert.match(body, /asc\/desc\\":2/);
  assert.doesNotMatch(body, /private/);
  await consult('review', { ...metrics, mixed: { ...mixed, 'asc/desc': -1 } }, () => {}, value => choices.push(value));
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(choices.length, 1);
});
