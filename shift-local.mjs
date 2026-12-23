import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

export const exec = promisify(execFile);
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const safeTask = id => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) && !id.endsWith('\n');
export function stat(path) {
  try { return lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
export function directory(path) {
  if (!stat(path)?.isDirectory()) throw new Error('unsafe-directory');
}
export function bytes(path) {
  const info = stat(path);
  if (!info?.isFile() || info.nlink !== 1) throw new Error('unsafe-file');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd); } finally { closeSync(fd); }
}
export const json = path => JSON.parse(bytes(path));
function syncDir(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function store(path, value, once = false) {
  const temp = `${path}.${process.pid}.tmp`;
  const fd = openSync(temp, 'wx', once ? 0o400 : 0o600);
  try {
    try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    if (once) { linkSync(temp, path); unlinkSync(temp); } else renameSync(temp, path);
    syncDir(dirname(path));
  } finally { if (stat(temp)) unlinkSync(temp); }
}
export function append(path, value) {
  const fd = openSync(path, constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, `${JSON.stringify(value)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}
export function head(root) {
  return execFileSync('/usr/bin/git', ['rev-parse', '--verify', 'HEAD'], {
    cwd: root, encoding: 'utf8', env: { PATH: '/usr/bin:/bin' },
  }).trim();
}

export function candidateHash(cwd) {
  directory(cwd);
  if (readdirSync(cwd).join('\n') !== 'exporter.mjs') throw new Error('unsafe-candidate-contents');
  return sha(bytes(join(cwd, 'exporter.mjs')));
}
export function saveCandidate(cwd, source) {
  mkdirSync(cwd, { mode: 0o700 });
  const fd = openSync(join(cwd, 'exporter.mjs'), 'wx', 0o600);
  try { writeFileSync(fd, source); fsyncSync(fd); } finally { closeSync(fd); }
  syncDir(cwd);
  syncDir(dirname(cwd));
}
export function readReceipt(marker, receipt, cwd, expectedMarker = {}) {
  if (!stat(marker)) {
    if (stat(receipt) || stat(cwd)) throw new Error('repair-receipt-without-marker');
    return null;
  }
  const intent = json(marker);
  if (!intent || typeof intent !== 'object' || Array.isArray(intent) ||
      (stat(marker).mode & 0o077) !== 0 ||
      Object.entries(expectedMarker).some(([key, value]) => intent[key] !== value)) {
    throw new Error('repair-marker-mismatch');
  }
  if (!stat(receipt)) throw new Error('repair-interrupted-no-receipt');
  const repair = json(receipt);
  if (!repair || (stat(receipt).mode & 0o077) !== 0 || repair.hash !== candidateHash(cwd) ||
      (expectedMarker.originalHash !== undefined && repair.originalHash !== expectedMarker.originalHash) ||
      typeof repair.sessionId !== 'string' || !/^[\w-]{1,128}$/.test(repair.sessionId)) {
    throw new Error('repair-receipt-mismatch');
  }
  return repair;
}
export function readRevisionReceipt(dir, task, repair) {
  const original = join(dir, 'candidate-original');
  const revision = readReceipt(join(dir, 'revision-started.json'), join(dir, 'revision-receipt.json'),
    join(dir, 'candidate-revision'), { task, originalHash: repair?.hash });
  if (revision ? !repair || candidateHash(original) !== repair.hash : stat(original)) {
    throw new Error('original-candidate-mismatch');
  }
  return revision;
}
export function parseRepair(stdout) {
  const result = JSON.parse(stdout);
  if (result.outcome?.status !== 'completed' || result.exit_code !== 0 ||
      typeof result.session_id !== 'string' || !/^[\w-]{1,128}$/.test(result.session_id)) {
    throw new Error('tirion-did-not-complete');
  }
  const numeric = value => Object.fromEntries(Object.entries(value ?? {}).filter(([key, n]) =>
    /^(?:[a-z_]*(?:tokens|usd_micros)|model_steps|requests)$/.test(key) && Number.isSafeInteger(n) && n >= 0));
  return { sessionId: result.session_id, ...numeric({ model_steps: result.model_steps }),
    usage: numeric(result.usage?.session) };
}

function sandboxCommand(root, candidate, script, extra = []) {
  const harness = join(root, script);
  const args = ['--permission', ...[harness, candidate, ...extra]
    .map(path => `--allow-fs-read=${path}`), harness, candidate];
  // Node 24's permission model is not a hostile-code network sandbox.
  const [program, ...prefix] = process.platform === 'darwin'
    ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)(deny network*)(deny file-write*)', process.execPath]
    : ['bwrap', '--unshare-net', '--die-with-parent', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', process.execPath];
  return [program, [...prefix, ...args]];
}

export async function probeCandidate(root, candidate) {
  const [program, args] = sandboxCommand(root, candidate, 'replay.mjs', [join(root, 'sample', 'exporter.mjs')]);
  try {
    const { stdout } = await exec(program, args, { cwd: root, env: {},
      timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 });
    return { exit: 0, probe: JSON.parse(stdout) };
  } catch (error) {
    if (error.code === 1 && !error.killed) {
      try { return { exit: 1, probe: JSON.parse(error.stdout) }; } catch { /* sandbox or verifier failed */ }
    }
    throw new Error('candidate-probe-unavailable');
  }
}

export async function observeCandidate(root, candidate, cases, timeout = 5000) {
  const [program, args] = sandboxCommand(root, candidate, 'challenger.mjs');
  try {
    const stdout = await new Promise((resolve, reject) => {
      const child = execFile(program, args, { cwd: root, env: {}, timeout,
        killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 }, (error, out) => error ? reject(error) : resolve(out));
      child.stdin.on('error', reject);
      child.stdin.end(JSON.stringify(cases));
    });
    return JSON.parse(stdout);
  } catch (cause) {
    throw new Error('candidate-challenge-unavailable', { cause });
  }
}

export function lock(dir) {
  const claim = join(dir, `running-${process.pid}`);
  closeSync(openSync(claim, 'wx', 0o600));
  const release = () => unlinkSync(claim);
  try {
    for (const name of readdirSync(dir)) {
      const pid = /^running-([1-9]\d*)$/.exec(name)?.[1];
      if (!pid || +pid === process.pid) continue;
      try { process.kill(+pid, 0); } catch (error) { if (error.code === 'ESRCH') continue; }
      throw new Error('task-already-running');
    }
    return release;
  } catch (error) { release(); throw error; }
}
