// Run with Node 24: node sonar-rehearsal.mjs (requires Tirion on PATH and local Ollama).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createOmega, defineWorkflow, toolStep } from '@future-agi/omega-core/framework';

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = 'labishbardiya/row-103';
const PROJECT = 'labishbardiya_row-103';
const FILE = 'shift-local.mjs';
const RULE = 'javascript:S4036';
const ISSUE = 'AaKe4nCfm3RfJBFW-ty9';
const CHECKS = [
  { id: 157892825717, revision: 'ef35a848d9887aedcfc42294b2359d9963957cec', conclusion: 'failure' },
  { id: 157895120365, revision: '485dd3e005d93b339b57443c352a8acbd134af13', conclusion: 'success' },
];
export const URLS = Object.freeze({
  failed: `https://api.github.com/repos/${REPO}/check-runs/${CHECKS[0].id}`,
  passed: `https://api.github.com/repos/${REPO}/check-runs/${CHECKS[1].id}`,
  issues: `https://sonarcloud.io/api/issues/search?componentKeys=${PROJECT}&resolved=true&rules=${RULE}`,
});
const now = () => new Date().toISOString();
const sha = data => createHash('sha256').update(data).digest('hex');
const exec = promisify(execFile);
const FIXED_PATH = '/usr/bin:/bin';
const MAX_SOURCE = 32 * 1024;
const MAX_JSON = 512 * 1024;
const MODEL = 'qwen2.5-coder:7b';
const write = (path, data) => writeFileSync(path, data, { flag: 'wx', mode: 0o600 });
const parentDirs = function* (path) {
  for (let here = path; ; here = dirname(here)) {
    yield here;
    if (dirname(here) === here) break;
  }
};
function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

export async function publicJson(url, request = fetch) {
  if (!Object.values(URLS).includes(url)) throw new Error('unapproved-url');
  const github = url !== URLS.issues;
  const response = await request(url, {
    method: 'GET', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8_000),
    headers: github ? { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }
      : { Accept: 'application/json' },
  });
  if (!response.ok || !response.body || !/^application\/json\b/i.test(response.headers.get('content-type') ?? '')) {
    throw new Error('public-evidence-unavailable');
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, length).toString('utf8'));
      length += value.byteLength;
      if (length > MAX_JSON) throw new Error('oversize-response');
      chunks.push(value);
    }
  } finally { void reader.cancel().catch(() => {}); }
}

const timestamp = value => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
  ? new Date(value).toISOString() : null;
export function assessEvidence(failed, passed, search, line) {
  const [before, after] = [failed, passed].map((run, index) => {
    const pin = CHECKS[index];
    const startedAt = timestamp(run?.started_at);
    const completedAt = timestamp(run?.completed_at);
    if (run?.id !== pin.id || run.head_sha !== pin.revision || run.conclusion !== pin.conclusion ||
        run.status !== 'completed' || run.name !== 'SonarCloud Code Analysis' ||
        run.app?.id !== 12526 || run.app.slug !== 'sonarqubecloud' ||
        !startedAt || !completedAt || startedAt > completedAt) throw new Error('check-mismatch');
    return { ...pin, startedAt, completedAt };
  });
  if (before.completedAt > after.completedAt) throw new Error('check-order-mismatch');
  const matches = Array.isArray(search?.issues) ? search.issues.filter(issue => issue?.key === ISSUE) : [];
  const [issue] = matches;
  if (matches.length !== 1 || issue.rule !== RULE || issue.component !== `${PROJECT}:${FILE}` ||
      issue.resolution !== 'FIXED' || !['CLOSED', 'RESOLVED'].includes(issue.status) ||
      !Number.isSafeInteger(line) || line < 1 || (issue.line ?? issue.textRange?.startLine) !== line) throw new Error('issue-mismatch');
  return { failed: before, historicalPass: after, app: { id: 12526, slug: 'sonarqubecloud' },
    issue: { key: ISSUE, rule: RULE, component: `${PROJECT}:${FILE}`, file: FILE, line, resolution: 'FIXED' },
    correlation: 'Pinned check revisions and Sonar project/rule/source line; not an issue-to-check API join.' };
}

async function git(root, ...args) {
  const { stdout } = await exec('/usr/bin/git', ['--no-replace-objects', ...args], {
    cwd: root, env: { PATH: FIXED_PATH, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' },
    encoding: 'buffer', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: MAX_SOURCE,
  });
  return stdout;
}

// Independent scope oracle: the approved blob must itself differ only by this edit.
const OLD = "  return execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();";
const NEW = "  return execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], {\n" +
  "    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },\n  }).trim();";
export async function historicalSource(root = ROOT, readGit = git) {
  const [before, after] = CHECKS.map(check => check.revision);
  const [parent, original, reference] = await Promise.all([
    readGit(root, 'rev-list', '--parents', '-n', '1', after),
    readGit(root, 'show', `${before}:${FILE}`), readGit(root, 'show', `${after}:${FILE}`),
  ]);
  const text = original.toString('utf8');
  const body = `export function head(root) {\n${OLD}\n}`;
  const index = text.indexOf(body);
  if (parent.toString().trim() !== `${after} ${before}` || index < 0 || index !== text.lastIndexOf(body) ||
      !Buffer.from(text).equals(original) || !reference.equals(Buffer.from(text.replace(body, body.replace(OLD, NEW))))) {
    throw new Error('historical-edit-mismatch');
  }
  return { original, reference, line: text.slice(0, index).split('\n').length + 1 };
}

export function readCandidate(work) {
  if (!lstatSync(work).isDirectory()) throw new Error('unsafe-candidate-directory');
  const entries = readdirSync(work);
  if (entries.length !== 1 || entries[0] !== FILE) throw new Error('unexpected-candidate-contents');
  const path = join(work, FILE);
  if (!lstatSync(path).isFile()) throw new Error('unsafe-candidate-file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o600 || info.size > MAX_SOURCE) {
      throw new Error('unsafe-candidate-file');
    }
    const data = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < data.length) {
      const n = readSync(fd, data, length, data.length - length, null);
      if (!n) break;
      length += n;
    }
    if (length !== info.size) throw new Error('candidate-size-changed');
    return data.subarray(0, length);
  } finally { closeSync(fd); }
}

export function verifyCandidate(candidate, { original, reference }) {
  return candidate.equals(original) ? 'candidate-unchanged' : candidate.equals(reference)
    ? 'reproduced-exact-historical-edit' : 'candidate-differs-from-reference';
}

// The model receives the failing source and diagnostic only, never the reference or replacement.
export const PROMPT = `Repair only shift-local.mjs in this directory. Sonar javascript:S4036 flags
head(root): executable lookup must not depend on a caller-controlled search path.
Make the minimal correction only inside head(root), preserving its behavior and all other bytes.
Read and edit this file only. No shell, git, network, tests, installs, code execution, or other writes.
Verification is separate; this is a historical rehearsal, not a new Sonar gate.`;

export const RETRY_FEEDBACK = `The first candidate did not exactly reproduce the historical edit.
Use a trusted system binary by absolute path AND a minimal system-only PATH environment in the child.
Target host policy: resolve the binary under /usr/bin; the exact permitted PATH is /usr/bin:/bin.
Use a multiline options object with 2-space indentation and a trailing comma; leave other options inline.
Keep cwd, encoding and env together, in that order, on one indented line with a trailing comma, preserving the original quote style.
Start again from the original source. Do not look up historical source or a replacement string.
All original scope and tool restrictions still apply.`;

export function repairLaunch(work, home, environment = process.env, feedback = '') {
  const provider = environment.ROW103_PROFILE || 'ollama';
  const model = environment.ROW103_MODEL || MODEL;
  if (!(provider === 'ollama' && model === MODEL) &&
      !(provider === 'openai-codex' && model === 'gpt-6.1-sol')) {
    throw new Error('unsupported-repair-model');
  }
  const env = provider === 'ollama'
    ? { PATH: FIXED_PATH, HOME: home, TIRION_HOME: home, TMPDIR: home, TIRION_OFFLINE: '1' }
    : Object.fromEntries(['HOME', 'TIRION_HOME', 'TMPDIR', 'PATH']
      .filter(key => environment[key] !== undefined).map(key => [key, environment[key]]));
  return {
    runtime: { provider, model },
    args: ['--build-provider-profile', provider, '--build-base-model', model,
      '--mode', 'build', '--access', 'workspace', '--shell-sandbox', 'required',
      '--prompt-permission-mode', 'fail-on-ask', '--no-subagents', '--no-memory-auto-save',
      '--allow-tool', 'read_slice', '--allow-tool', 'apply_patch',
      '--reasoning-effort', 'medium', '--max-model-requests', '12', '--timeout', '210',
      '--max-output-tokens', '4096', '--ephemeral', '--format', 'result-json', '--prompt',
      feedback ? `${PROMPT}\n\n${feedback}` : PROMPT],
    options: { cwd: work, env: { ...env, GIT_CEILING_DIRECTORIES: dirname(work),
      TIRION_SHELL_PERMISSION: 'deny', TIRION_GIT_PERMISSION: 'deny',
      TIRION_COMPILER_PERMISSION: 'deny', TIRION_DESTRUCTIVE_PERMISSION: 'deny',
      TIRION_NETWORK_PERMISSION: 'deny', TIRION_MCP_PERMISSION: 'deny' },
    timeout: 220_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
  };
}

function tirionPath() {
  for (const dir of (process.env.PATH ?? '').split(':').filter(isAbsolute)) {
    const path = join(dir, 'tirion');
    try {
      accessSync(path, constants.X_OK);
      const actual = realpathSync(path);
      if (lstatSync(actual).isFile()) return actual;
    } catch { /* try the next installed executable */ }
  }
  throw new Error('tirion-unavailable');
}

export function repairMetadata(stdout, { provider = 'ollama', model = MODEL } = {}) {
  const value = JSON.parse(stdout);
  if (value?.outcome?.status !== 'completed' || value.exit_code !== 0 ||
      typeof value.session_id !== 'string' || !/^[\w-]{1,128}$/.test(value.session_id) ||
      !Number.isSafeInteger(value.model_steps) || value.model_steps < 1 || value.model_steps > 12) {
    throw new Error('tirion-did-not-complete');
  }
  // No final text, tool output, paths, token metadata, or arbitrary error messages escape.
  return { modelSteps: value.model_steps, provider, model };
}

async function repair(original, feedback) {
  const program = tirionPath();
  const temp = realpathSync(tmpdir());
  const fromRoot = relative(realpathSync(ROOT), temp);
  if (fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`)) throw new Error('unsafe-temp');
  for (const dir of parentDirs(temp)) {
    if (exists(join(dir, '.git')) || exists(join(dir, 'tirion-settings.toml'))) throw new Error('unsafe-temp');
  }
  const scratch = mkdtempSync(join(temp, 'row103-sonar-'));
  try {
    const work = join(scratch, 'candidate');
    const home = join(scratch, 'home');
    mkdirSync(work, { mode: 0o700 });
    mkdirSync(home, { mode: 0o700 });
    write(join(work, FILE), original);
    const { args, options, runtime } = repairLaunch(work, home, process.env, feedback);
    const { stdout } = await exec(program, args, options);
    return { candidate: readCandidate(work), runtime: repairMetadata(stdout, runtime) };
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

export function makeWorkflow({ read, fix, verify, retryFix, retryVerify }) {
  const step = (id, execute) => toolStep(id, { name: `sonar_${id}`,
    description: `Historical Sonar rehearsal: ${id}`, inputSchema: { type: 'object', properties: {} },
    execute });
  return defineWorkflow({ name: 'historical-sonar-rehearsal', steps: [
    step('read', read), step('fix', fix), step('verify', verify),
    ...(retryFix && retryVerify ? [step('retry_fix', retryFix), step('retry_verify', retryVerify)] : []),
  ] });
}

// Only the verifier sees the oracle; each repair receives a fresh copy of the original.
export async function runRepairWorkflow({ read, fix = repair, report }) {
  let source, repaired, attempt;
  report.attempts = [];
  const phase = (name, action) => async () => {
    const timing = { name, startedAt: now() };
    report.phases.push(timing);
    try { await action(); return { ok: true }; } finally { timing.completedAt = now(); }
  };
  const repairOnce = async feedback => {
    attempt = { outcome: 'repair-not-completed', hash: null };
    report.attempts.push(attempt);
    report.firstAttempt = report.attempts[0];
    report.finalAttempt = attempt;
    report.ok = false;
    report.reproduction = 'not-verified';
    delete report.hashes.candidate;
    repaired = await fix(Buffer.from(source.original), feedback);
    attempt.runtime = repaired.runtime;
    report.runtime = repaired.runtime;
  };
  const verify = () => {
    attempt.hash = sha(repaired.candidate);
    attempt.outcome = verifyCandidate(repaired.candidate, source);
    report.hashes.candidate = attempt.hash;
    report.decision = attempt.outcome;
    report.ok = attempt.outcome === 'reproduced-exact-historical-edit';
    report.reproduction = report.ok ? 'exact-source-match-only-not-executed' : 'rejected';
  };
  const mismatch = () => ['candidate-unchanged', 'candidate-differs-from-reference']
    .includes(report.firstAttempt?.outcome);
  const workflow = makeWorkflow({
    read: phase('read', async () => { source = await read(); }),
    fix: phase('fix', () => repairOnce('')),
    verify: phase('verify', verify),
    retryFix: async () => mismatch() ? phase('retry_fix', () => repairOnce(RETRY_FEEDBACK))() : { ok: true },
    retryVerify: async () => mismatch() ? phase('retry_verify', verify)() : { ok: true },
  });
  const result = await createOmega({ autoTracing: false, journal: false }).runWorkflow(workflow, {});
  if (result.status !== 'succeeded') { report.ok = false; report.decision = 'workflow-blocked'; }
  return result;
}

export async function rehearse() {
  const report = { ok: false, decision: 'blocked', startedAt: now(), evidenceLinks: URLS,
    historicalOnly: true, newSonarGate: false, reproduction: 'not-run', phases: [] };
  let destination;
  try {
    if (Number(process.versions.node.split('.')[0]) !== 24) throw new Error('node-24-required');
    const state = join(ROOT, '.row103');
    // Refuse redirected state and require the repository's existing ignore rule.
    if (!exists(state)) mkdirSync(state, { mode: 0o700 });
    if (!lstatSync(state).isDirectory() || realpathSync(state) !== state ||
        !(await git(ROOT, 'check-ignore', '--', '.row103/sonar-rehearsal-report.json')).length) {
      throw new Error('unsafe-report-directory');
    }
    destination = join(mkdtempSync(join(state, 'sonar-rehearsal-')), 'report.json');
    await runRepairWorkflow({
      report,
      read: async () => {
        const source = await historicalSource();
        const [failed, passed, issues] = await Promise.all(Object.values(URLS).map(url => publicJson(url)));
        report.evidence = assessEvidence(failed, passed, issues, source.line);
        report.hashes = { original: sha(source.original), reference: sha(source.reference),
          evidenceJson: { failed: sha(JSON.stringify(failed)), passed: sha(JSON.stringify(passed)),
            issues: sha(JSON.stringify(issues)) } };
        return source;
      },
    });
  } catch {
    report.ok = false;
    report.decision = 'rehearsal-blocked';
  }
  report.completedAt = now();
  report.elapsedMs = Date.parse(report.completedAt) - Date.parse(report.startedAt);
  report.nextAction = 'No promotion or new gate claim. A new PR requires its own Sonar check.';
  if (destination) {
    report.reportPath = relative(ROOT, destination);
    try { write(destination, `${JSON.stringify(report, null, 2)}\n`); }
    catch { report.ok = false; report.decision = 'report-write-blocked'; delete report.reportPath; }
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = process.argv.length === 2 ? await rehearse() :
    { ok: false, decision: 'invalid-invocation', newSonarGate: false };
  process.stdout.write(`${JSON.stringify(report)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
