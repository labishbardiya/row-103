import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createOmega } from '@future-agi/omega-core/framework';
import { assessEvidence, historicalSource, makeWorkflow, PROMPT, publicJson, readCandidate,
  repairLaunch, repairMetadata, RETRY_FEEDBACK, runRepairWorkflow, URLS, verifyCandidate } from '../sonar-rehearsal.mjs';

// Synthetic API-shaped fixtures exercise validation only; they are never rehearsal evidence.
function fixtures() {
  const run = (id, head_sha, conclusion, day) => ({ id, head_sha, conclusion,
    name: 'SonarCloud Code Analysis', status: 'completed', app: { id: 12526, slug: 'sonarqubecloud' },
    started_at: `2026-01-0${day}T00:00:00Z`, completed_at: `2026-01-0${day}T00:01:00Z` });
  return [run(157892825717, 'ef35a848d9887aedcfc42294b2359d9963957cec', 'failure', 1),
    run(157895120365, '485dd3e005d93b339b57443c352a8acbd134af13', 'success', 2),
    { issues: [{ key: 'AaKe4nCfm3RfJBFW-ty9', rule: 'javascript:S4036',
      component: 'labishbardiya_row-103:shift-local.mjs', resolution: 'FIXED', status: 'CLOSED', line: 42 }] }, 42];
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'row103-sonar-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('pinned historical evidence is explicitly distinct from reproduction and an API join', () => {
  const result = assessEvidence(...fixtures());
  assert.equal(result.failed.conclusion, 'failure');
  assert.equal(result.historicalPass.conclusion, 'success');
  assert.match(result.correlation, /not an issue-to-check API join/);
});

test('resolved issue falls back to textRange line 42 only for a nullish line', () => {
  for (const line of [null, undefined]) {
    const fixture = fixtures();
    Object.assign(fixture[2].issues[0], { line, textRange: { startLine: 42 } });
    assert.equal(assessEvidence(...fixture).issue.line, 42);
    fixture[2].issues[0].textRange.startLine = 43;
    assert.throws(() => assessEvidence(...fixture), /issue-mismatch/);
    delete fixture[2].issues[0].textRange;
    assert.throws(() => assessEvidence(...fixture), /issue-mismatch/);
  }
  for (const line of [0, 43, '42']) {
    const fixture = fixtures();
    Object.assign(fixture[2].issues[0], { line, textRange: { startLine: 42 } });
    assert.throws(() => assessEvidence(...fixture), /issue-mismatch/);
  }
});

test('evidence fails closed on wrong identity, state, line, ordering and duplicate issues', () => {
  const mutations = [
    f => { f[0].id++; }, f => { f[0].head_sha = 'a'.repeat(40); },
    f => { f[1].head_sha = '485dd3e'; }, f => { f[0].app.id++; },
    f => { f[1].app.slug = 'other'; }, f => { f[0].status = 'in_progress'; },
    f => { f[0].conclusion = 'success'; }, f => { f[1].conclusion = 'failure'; },
    f => { f[0].name = 'untrusted'; }, f => { f[0].started_at = 'invalid'; },
    f => { f[0].completed_at = '2025-01-01'; }, f => { f[1].completed_at = '2025-01-01'; },
    f => { f[0].started_at = f[0].completed_at = '2027-01-01'; },
    f => { f[2].issues[0].key = 'another'; }, f => { f[2].issues[0].rule = 'javascript:S1'; },
    f => { f[2].issues[0].component = 'other:shift-local.mjs'; },
    f => { f[2].issues[0].resolution = 'WONTFIX'; }, f => { f[2].issues[0].status = 'OPEN'; },
    f => { f[2].issues[0].line++; }, f => { f[3] = 0; },
    f => { f[2].issues.push(f[2].issues[0]); }, f => { f[2].issues = null; },
  ];
  for (const mutate of mutations) {
    const fixture = fixtures();
    mutate(fixture);
    assert.throws(() => assessEvidence(...fixture), /mismatch/);
  }
  assert.throws(() => assessEvidence(null, null, null, 42), /check-mismatch/);
});

test('public reader uses only approved unauthenticated bounded GETs and disallows redirects', async () => {
  await assert.rejects(publicJson('https://example.invalid', () => assert.fail('network')), /unapproved-url/);
  const result = await publicJson(URLS.failed, async (url, options) => {
    assert.equal(url, URLS.failed);
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, undefined);
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ fixture: true });
  });
  assert.deepEqual(result, { fixture: true });
  for (const response of [new Response('denied', { status: 403 }), new Response('{}'),
    new Response(null, { headers: { 'content-type': 'application/json' } })]) {
    await assert.rejects(publicJson(URLS.issues, async () => response), /public-evidence-unavailable/);
  }
  await assert.rejects(publicJson(URLS.issues, async () => new Response('x'.repeat(512 * 1024 + 1),
    { headers: { 'content-type': 'application/json' } })), /oversize-response/);
  await assert.rejects(publicJson(URLS.issues, async () => new Response('{',
    { headers: { 'content-type': 'application/json' } })), SyntaxError);
});

test('offline pinned historical blobs prove the exact independent scope oracle without executing source', async () => {
  const before = 'ef35a848d9887aedcfc42294b2359d9963957cec';
  const after = '485dd3e005d93b339b57443c352a8acbd134af13';
  const original = `// Synthetic source fixture.
export function head(root) {
  return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
}
`;
  const reference = `// Synthetic source fixture.
export function head(root) {
  return execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
  }).trim();
}
`;
  const load = async (overrides = {}) => {
    const responses = { parent: `${after} ${before}\n`, original, reference, ...overrides };
    const calls = [];
    const source = await historicalSource('/synthetic/no-git', async (root, ...args) => {
      assert.equal(root, '/synthetic/no-git');
      calls.push(args);
      if (args[0] === 'rev-list') return Buffer.from(responses.parent);
      if (args[1] === `${before}:shift-local.mjs`) return Buffer.from(responses.original);
      if (args[1] === `${after}:shift-local.mjs`) return Buffer.from(responses.reference);
      assert.fail('unexpected git read');
    });
    assert.deepEqual(calls, [
      ['rev-list', '--parents', '-n', '1', after],
      ['show', `${before}:shift-local.mjs`], ['show', `${after}:shift-local.mjs`],
    ]);
    return source;
  };
  const source = await load();
  assert.deepEqual(source.original, Buffer.from(original));
  assert.deepEqual(source.reference, Buffer.from(reference));
  assert.equal(verifyCandidate(source.reference, source), 'reproduced-exact-historical-edit');
  assert.equal(verifyCandidate(source.original, source), 'candidate-unchanged');
  assert.equal(verifyCandidate(Buffer.concat([source.reference, Buffer.from('\n')]), source),
    'candidate-differs-from-reference');
  assert.equal(source.line, 3);
  for (const overrides of [
    { original: original.replace("'git'", "'other'") },
    { reference: `${reference}\n` },
    { parent: `${after} ${'a'.repeat(40)}\n` },
    { parent: `${after} ${before} ${'a'.repeat(40)}\n` },
  ]) {
    await assert.rejects(load(overrides), /historical-edit-mismatch/);
  }
  assert.ok(!PROMPT.includes('/usr/bin/git'));
  assert.ok(!PROMPT.includes('485dd3e'));
});

test('candidate files must be unique, bounded, private regular files without links or extras', t => {
  const work = join(scratch(t), 'candidate');
  mkdirSync(work);
  const path = join(work, 'shift-local.mjs');
  writeFileSync(path, 'fixture', { mode: 0o600 });
  assert.equal(readCandidate(work).toString(), 'fixture');
  writeFileSync(join(work, 'extra'), 'unexpected');
  assert.throws(() => readCandidate(work), /unexpected-candidate-contents/);
  rmSync(join(work, 'extra'));
  chmodSync(path, 0o644);
  assert.throws(() => readCandidate(work), /unsafe-candidate-file/);
  chmodSync(path, 0o600);
  writeFileSync(path, Buffer.alloc(32 * 1024 + 1));
  assert.throws(() => readCandidate(work), /unsafe-candidate-file/);
  const other = join(scratch(t), 'other');
  writeFileSync(other, 'fixture', { mode: 0o600 });
  rmSync(path);
  symlinkSync(other, path);
  assert.throws(() => readCandidate(work), /unsafe-candidate-file/);
  rmSync(path);
  linkSync(other, path);
  assert.throws(() => readCandidate(work), /unsafe-candidate-file/);
  const alias = join(scratch(t), 'alias');
  symlinkSync(work, alias);
  assert.throws(() => readCandidate(alias), /unsafe-candidate-directory/);
});

test('Tirion runtime has hard limits, isolated state, local model, deny capabilities and strict tool allowlist', () => {
  const { args, options } = repairLaunch('/scratch/candidate', '/scratch/home', {});
  const values = flag => args.flatMap((value, index) => value === flag ? [args[index + 1]] : []);
  assert.deepEqual(values('--allow-tool'), ['read_slice', 'apply_patch']);
  assert.deepEqual(values('--shell-sandbox'), ['required']);
  assert.deepEqual(values('--prompt-permission-mode'), ['fail-on-ask']);
  assert.deepEqual(values('--max-model-requests'), ['12']);
  assert.deepEqual(values('--timeout'), ['210']);
  assert.deepEqual(values('--build-provider-profile'), ['ollama']);
  assert.ok(args.includes('--ephemeral') && args.includes('--no-subagents'));
  assert.equal(options.timeout, 220_000);
  assert.equal(options.killSignal, 'SIGKILL');
  assert.equal(options.env.HOME, '/scratch/home');
  assert.equal(options.env.TIRION_HOME, '/scratch/home');
  assert.equal(options.env.TIRION_OFFLINE, '1');
  assert.equal(options.env.PATH, '/usr/bin:/bin');
  for (const capability of ['SHELL', 'GIT', 'COMPILER', 'DESTRUCTIVE', 'NETWORK', 'MCP']) {
    assert.equal(options.env[`TIRION_${capability}_PERMISSION`], 'deny');
  }
  assert.deepEqual(Object.keys(options.env).sort(), ['PATH', 'HOME', 'TIRION_HOME', 'TMPDIR',
    'TIRION_OFFLINE', 'GIT_CEILING_DIRECTORIES', ...['SHELL', 'GIT', 'COMPILER', 'DESTRUCTIVE', 'NETWORK', 'MCP']
      .map(capability => `TIRION_${capability}_PERMISSION`)].sort());
});

test('explicit Codex selection inherits only the environment allowlist and preserves isolation', () => {
  const environment = { ROW103_PROFILE: 'openai-codex', ROW103_MODEL: 'gpt-6.1-sol',
    HOME: '/user', TIRION_HOME: '/tirion', TMPDIR: '/tmp', PATH: '/bin',
    UNRELATED: 'not-forwarded', TIRION_NETWORK_PERMISSION: 'allow' };
  const launch = repairLaunch('/scratch/candidate', '/scratch/home', environment);
  const baseline = repairLaunch('/scratch/candidate', '/scratch/home', {});
  assert.deepEqual(launch.args, baseline.args.map((value, index) =>
    index === 1 ? 'openai-codex' : index === 3 ? 'gpt-6.1-sol' : value));
  const { HOME, TIRION_HOME, TMPDIR, PATH, TIRION_OFFLINE, ...isolation } = baseline.options.env;
  assert.deepEqual(launch.options, { ...baseline.options,
    env: { HOME: '/user', TIRION_HOME: '/tirion', TMPDIR: '/tmp', PATH: '/bin', ...isolation } });
  assert.deepEqual(launch.runtime, { provider: 'openai-codex', model: 'gpt-6.1-sol' });
  assert.deepEqual(repairMetadata(JSON.stringify({ outcome: { status: 'completed' }, exit_code: 0,
    session_id: 'sess_fixture', model_steps: 2 }), launch.runtime),
  { modelSteps: 2, provider: 'openai-codex', model: 'gpt-6.1-sol' });
  for (const selection of [{ ROW103_PROFILE: 'openai-codex' }, { ROW103_MODEL: 'gpt-6.1-sol' },
    { ROW103_PROFILE: 'other', ROW103_MODEL: 'other' }]) {
    assert.throws(() => repairLaunch('/scratch/candidate', '/scratch/home', selection), /unsupported-repair-model/);
  }
});

test('untrusted runtime output is redacted and incomplete or over-budget sessions are rejected', () => {
  const value = { outcome: { status: 'completed' }, exit_code: 0, session_id: 'sess_fixture',
    model_steps: 4, final_text: 'PRIVATE', stderr: 'PRIVATE' };
  assert.deepEqual(repairMetadata(JSON.stringify(value)),
    { modelSteps: 4, provider: 'ollama', model: 'qwen2.5-coder:7b' });
  for (const change of [{ exit_code: 1 }, { model_steps: 13 }, { model_steps: 0 },
    { session_id: 'unsafe/path' }, { outcome: { status: 'incomplete' } }]) {
    assert.throws(() => repairMetadata(JSON.stringify({ ...value, ...change })), /tirion-did-not-complete/);
  }
});

test('offline Omega repair is bounded, starts from original, and records first and final verification', async () => {
  const original = Buffer.from('synthetic original');
  const reference = Buffer.from('synthetic reference');
  const different = Buffer.concat([reference, Buffer.from('\n')]);
  const hash = value => createHash('sha256').update(value).digest('hex');
  for (const candidates of [[reference], [different, different], [different, reference],
    [original, reference], [different, original]]) {
    const report = { phases: [], hashes: {} };
    const inputs = [];
    const feedback = [];
    const result = await runRepairWorkflow({
      report,
      read: async () => ({ original, reference }),
      fix: async (...args) => {
        assert.equal(args.length, 2);
        const [input, policy] = args;
        assert.deepEqual(input, original);
        assert.notEqual(input, original);
        if (inputs.length) assert.notEqual(input, inputs[0]);
        inputs.push(input);
        feedback.push(policy);
        input.fill(0); // A repair must not be able to corrupt the retry's starting point.
        return { candidate: candidates[inputs.length - 1], runtime: { modelSteps: 1 } };
      },
    });
    assert.equal(result.status, 'succeeded');
    assert.equal(inputs.length, candidates.length);
    assert.deepEqual(feedback, candidates.length === 1 ? [''] : ['', RETRY_FEEDBACK]);
    const saved = JSON.parse(JSON.stringify(report));
    assert.equal(saved.attempts.length, candidates.length);
    assert.equal(saved.firstAttempt.hash, hash(candidates[0]));
    assert.equal(saved.finalAttempt.hash, hash(candidates.at(-1)));
    assert.equal(saved.firstAttempt.outcome, verifyCandidate(candidates[0], { original, reference }));
    assert.equal(saved.finalAttempt.outcome, verifyCandidate(candidates.at(-1), { original, reference }));
    assert.equal(saved.hashes.candidate, saved.finalAttempt.hash);
    assert.equal(saved.decision, saved.finalAttempt.outcome);
    assert.equal(saved.ok, candidates.at(-1).equals(reference));
    assert.equal(saved.reproduction, saved.ok ? 'exact-source-match-only-not-executed' : 'rejected');
    assert.deepEqual(saved.phases.map(phase => phase.name), candidates.length === 1
      ? ['read', 'fix', 'verify'] : ['read', 'fix', 'verify', 'retry_fix', 'retry_verify']);
  }
});

test('retry prompt supplies policy only and keeps isolated launch restrictions', () => {
  assert.match(RETRY_FEEDBACK, /absolute path AND a minimal system-only PATH/);
  assert.match(RETRY_FEEDBACK, /multiline options object with 2-space indentation and a trailing comma/);
  assert.match(RETRY_FEEDBACK, /leave other options inline/);
  assert.match(RETRY_FEEDBACK, /Do not look up historical source or a replacement string/);
  assert.ok(!RETRY_FEEDBACK.includes('/usr/bin/git'));
  assert.ok(!RETRY_FEEDBACK.includes('execFileSync'));
  const first = repairLaunch('/scratch/first/candidate', '/scratch/first/home', {});
  const retry = repairLaunch('/scratch/retry/candidate', '/scratch/retry/home', {}, RETRY_FEEDBACK);
  assert.equal(first.args.at(-1), PROMPT);
  assert.equal(retry.args.at(-1), `${PROMPT}\n\n${RETRY_FEEDBACK}`);
  assert.deepEqual(retry.args.slice(0, -1), first.args.slice(0, -1));
  assert.equal(retry.options.cwd, '/scratch/retry/candidate');
  assert.equal(retry.options.env.HOME, '/scratch/retry/home');
  assert.equal(retry.options.env.TIRION_HOME, '/scratch/retry/home');
});

test('Omega does not retry evidence or runtime failures or fabricate candidate hashes', async () => {
  for (const failure of ['read', 'first', 'retry']) {
    const report = { phases: [], hashes: {} };
    let calls = 0;
    const result = await runRepairWorkflow({
      report,
      read: async () => {
        if (failure === 'read') throw new Error('evidence-mismatch');
        return { original: Buffer.from('original'), reference: Buffer.from('reference') };
      },
      fix: async () => {
        calls++;
        if (failure === 'first' || calls === 2) throw new Error('runtime-failed');
        return { candidate: Buffer.from('mismatch'), runtime: { modelSteps: 1 } };
      },
    });
    assert.notEqual(result.status, 'succeeded');
    assert.equal(report.ok, false);
    assert.equal(report.decision, 'workflow-blocked');
    assert.equal(calls, failure === 'read' ? 0 : failure === 'first' ? 1 : 2);
    assert.equal(report.hashes.candidate, undefined);
    if (calls) {
      assert.equal(report.finalAttempt.hash, null);
      assert.equal(report.finalAttempt.outcome, 'repair-not-completed');
    }
    if (failure === 'retry') {
      assert.equal(report.firstAttempt.outcome, 'candidate-differs-from-reference');
      assert.equal(typeof report.firstAttempt.hash, 'string');
    }
  }
});

test('real Omega workflow orders read/fix/verify and never fixes rejected evidence', async () => {
  for (const fail of [false, true]) {
    const calls = [];
    const workflow = makeWorkflow({
      read: async () => { calls.push('read'); if (fail) throw new Error('evidence-mismatch'); return { ok: true }; },
      fix: async () => { calls.push('fix'); return { ok: true }; },
      verify: async () => { calls.push('verify'); return { ok: true }; },
    });
    const result = await createOmega({ autoTracing: false, journal: false }).runWorkflow(workflow, {});
    assert.deepEqual(calls, fail ? ['read'] : ['read', 'fix', 'verify']);
    assert.equal(result.status === 'succeeded', !fail);
  }
});
