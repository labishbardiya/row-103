import assert from 'node:assert/strict';
import test from 'node:test';
import { scan } from '../hosted/lib/scan.mjs';
import { repair } from '../hosted/lib/tirion.mjs';

const source = 'CREATE TABLE sessions (id bigint PRIMARY KEY, created_at timestamptz);\n' +
  'SELECT * FROM sessions WHERE negotiator_conversation_id = $1 OR counter_conversation_id = $1\n' +
  '  ORDER\n  BY created_at desc\n  LIMIT 1;';
const result = scan(source);
const prompt = 'SQL repair only. Return ONLY a replacement ORDER BY clause (no markdown, no LIMIT). ' +
  'Query: SELECT * FROM sessions ORDER BY created_at DESC LIMIT 1. ' +
  'Preserve timestamp direction, break ties by unique id descending in the same direction.';

function setup(t, { output = 'ORDER BY created_at DESC, id DESC', exitCode = 0, snapshot = 'snap_test' } = {}) {
  const previous = process.env.TIRION_SNAPSHOT;
  if (snapshot === null) delete process.env.TIRION_SNAPSHOT;
  else process.env.TIRION_SNAPSHOT = snapshot;
  t.after(() => {
    if (previous === undefined) delete process.env.TIRION_SNAPSHOT;
    else process.env.TIRION_SNAPSHOT = previous;
  });
  const creations = [];
  const calls = [];
  const events = [];
  const factory = async options => {
    creations.push(options);
    return {
      async runCommand(command) {
        calls.push(command);
        if (command.cmd === './tirion') return {
          exitCode,
          async stdout() {
            calls.push('stdout');
            if (output instanceof Error) throw output;
            return output;
          },
        };
        return { exitCode: 0 };
      },
      async stop() { calls.push('stop'); },
    };
  };
  return { creations, calls, events, run: (input = source, scanned = result) => repair(input, scanned, event => events.push(event), factory) };
}

test('verifies the LeverageAI LIMIT fix without sending the source or expected edit', async t => {
  const { run, creations, calls, events } = setup(t, { output: '```sql\norder by CREATED_AT desc, ID desc LIMIT 01\n```' });
  assert.equal(result.proposed, source.replace('created_at desc', 'created_at desc, id DESC'));
  assert.deepEqual(await run(), { status: 'verified', proposed: result.proposed, model: 'Qwen2.5-Coder 1.5B' });
  assert.deepEqual(creations, [{ source: { type: 'snapshot', snapshotId: 'snap_test' }, networkPolicy: 'deny-all', timeout: 205000, persistent: false }]);
  const template = calls[0].args.at(-1);
  assert.ok(template.startsWith('<|im_start|>system\nYou are an offline SQL formatter. Do not call tools.'));
  assert.ok(template.includes("m.role == 'user'"));
  assert.ok(template.includes("m.content|map(attribute='text')|list"));
  assert.ok(template.includes("t.split('SQL repair only.')[-1].split('same direction.')[0]"));
  assert.ok(template.endsWith('<|im_end|>\n<|im_start|>assistant\n'));
  assert.deepEqual(calls, [
    { cmd: './llama-b13642/llama-server', args: ['-m', 'model.gguf', '--alias', 'qwen2.5-coder-1.5b', '--port',
      '9931', '--ctx-size', '16384', '--parallel', '1', '--threads', '2', '--temp', '0', '--jinja',
      '--chat-template', template], detached: true },
    { cmd: 'curl', args: ['--fail', '--silent', '--show-error', '--max-time', '1', 'http://localhost:9931/health'] },
    { cmd: './tirion', env: { TIRION_BUILD_PROVIDER_PROFILE: 'llamacpp' }, args: ['--build-base-model', 'qwen2.5-coder-1.5b',
      '--mode', 'build', '--access', 'manual', '--deny-tool', '*', '--prompt-permission-mode', 'fail-on-ask',
      '--no-subagents', '--no-memory-auto-save', '--max-model-requests', '1', '--timeout', '180', '--format', 'text',
      '--prompt', prompt] },
    'stdout', 'stop',
  ]);
  assert.deepEqual(events, ['Started the Tirion snapshot sandbox.', 'The local model is ready.', 'Received the Tirion response.']);
});

test('uses the generic table for a qualified name and preserves ascending order', async t => {
  const input = 'CREATE TABLE private.sessions (id bigint PRIMARY KEY, created_at timestamptz);\n' +
    'SELECT * FROM private.sessions ORDER BY created_at ASC LIMIT 2;';
  const scanned = scan(input);
  const { run, calls } = setup(t, { output: 'ORDER BY created_at ASC, id ASC' });
  assert.equal(scanned.proposed, input.replace('ASC LIMIT', 'ASC, id ASC LIMIT'));
  assert.deepEqual(await run(input, scanned), { status: 'verified', proposed: scanned.proposed, model: 'Qwen2.5-Coder 1.5B' });
  assert.equal(calls[2].args.at(-1), prompt
    .replace('sessions ORDER BY created_at DESC LIMIT 1', 'records ORDER BY created_at ASC LIMIT 2')
    .replace('descending', 'ascending'));
});

for (const output of [
  'ORDER BY created_at ASC, id ASC',
  'ORDER BY created_at DESC, id ASC',
  'ORDER BY created_at DESC, id DESC LIMIT 2',
  'ORDER BY created_at DESC, id DESC; SELECT * FROM sessions',
  '```sql\nORDER BY created_at DESC, id DESC\n```\nAnother clause',
]) {
  test(`rejects ${JSON.stringify(output)}`, async t => {
    const { run, calls } = setup(t, { output });
    assert.deepEqual(await run(), { status: 'rejected' });
    assert.equal(calls.at(-1), 'stop');
  });
}

test('accepts identifiers and a LIMIT count at the prompt length caps', async t => {
  const table = 't'.repeat(63);
  const column = 'c'.repeat(63);
  const count = '1234567890';
  const input = source.replaceAll('sessions', table).replaceAll('created_at', column).replace('LIMIT 1', `LIMIT ${count}`);
  // Use the repair seam directly because the scanner only recognizes specific timestamp names.
  const proposed = input.replace(`${column} desc`, `${column} desc, id DESC`);
  const { run, calls } = setup(t, { output: `ORDER BY ${column} DESC, id DESC` });
  assert.equal((await run(input, { ...result, proposed })).status, 'verified');
  assert.ok(calls[2].args.at(-1).includes(`SELECT * FROM ${table} ORDER BY ${column} DESC LIMIT ${count}.`));
});

test('rejects overlong identifiers and LIMIT counts before creating a sandbox', async t => {
  const { run, creations } = setup(t);
  for (const input of [
    source.replaceAll('sessions', 't'.repeat(64)),
    source.replaceAll('created_at', 'c'.repeat(64)),
    source.replace('LIMIT 1', 'LIMIT 12345678901'),
  ]) {
    assert.deepEqual(await run(input, result), { status: 'unsupported' });
  }
  assert.deepEqual(creations, []);
});

test('requires exact equality with the scanner proposal', async t => {
  const { run } = setup(t);
  assert.deepEqual(await run(source, { ...result, proposed: `${result.proposed}\n` }), { status: 'rejected' });
});

test('skips unsupported scans without creating a sandbox', async t => {
  const { run, creations } = setup(t);
  for (const input of [
    source.replace('LIMIT 1', 'LIMIT $2'),
    source.replace('created_at desc', 'created_at'),
    `${source}\n${source}`,
  ]) {
    assert.deepEqual(await run(input, scan(input)), { status: 'unsupported' });
  }
  assert.deepEqual(await run(source, { ...result, after: 1 }), { status: 'unsupported' });
  assert.deepEqual(creations, []);
});

test('stops the sandbox when the Tirion command fails or stdout throws', async t => {
  await t.test('nonzero exit', async sub => {
    const { run, calls } = setup(sub, { exitCode: 1 });
    assert.deepEqual(await run(), { status: 'unavailable' });
    assert.equal(calls.includes('stdout'), false);
    assert.equal(calls.at(-1), 'stop');
  });
  await t.test('stdout failure', async sub => {
    const { run, calls } = setup(sub, { output: new Error('stdout failed') });
    assert.deepEqual(await run(), { status: 'unavailable' });
    assert.deepEqual(calls.slice(-2), ['stdout', 'stop']);
  });
});

test('reports unavailable without a snapshot', async t => {
  const { run, creations, events } = setup(t, { snapshot: null });
  assert.deepEqual(await run(), { status: 'unavailable' });
  assert.deepEqual(creations, []);
  assert.deepEqual(events, []);
});
