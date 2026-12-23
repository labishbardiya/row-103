import { session, sameOrigin } from './auth.mjs';
import { isolatedScan } from '../lib/worker.mjs';

const MAX_FILE = 96 * 1024;
const OWNER = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const REPO = /^[a-z\d_.-]{1,100}$/i;
const PART = /^[a-z\d_-][a-z\d_.-]*$/i;
const EXT = /\.(?:js|cjs|mjs|ts|tsx|py|sql)$/;
const SHA = /^[a-f0-9]{40}$/;
const PUBLIC_EXAMPLE = Object.freeze({
  repo: 'labishbardiya/LeverageAI',
  path: 'src/lib/db/postgres.ts',
  base: '15ff1a557015cada58ca7cb39c7aa934013cc187',
});
let nextPublicRepair = 0;
let windowEnds = 0;
let anonymousRuns = 0;
let signedInRuns = 0;
let activeRuns = 0;

class SafeError extends Error {}

function validLocation(repo, path) {
  if (typeof repo !== 'string' || repo.length > 140 || typeof path !== 'string' || path.length > 240) return false;
  const [owner, name, extra] = repo.split('/');
  return extra === undefined && OWNER.test(owner) && name !== undefined && REPO.test(name) && name !== '.' &&
    !name.includes('..') && !path.includes('..') && EXT.test(path) && path.split('/').every(part => PART.test(part));
}

function validBranch(branch) {
  return typeof branch === 'string' && branch.length > 0 && branch.length <= 255 && branch !== '@' &&
    !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{') &&
    !/[\s\x00-\x1f\x7f~^:?*\[\\]/.test(branch) &&
    branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

function admit(signedIn) {
  const now = Date.now();
  if (now >= windowEnds) {
    windowEnds = now + 60_000;
    anonymousRuns = signedInRuns = 0;
  }
  if (activeRuns >= 4 || (signedIn ? signedInRuns >= 8 : anonymousRuns >= 4)) return false;
  if (signedIn) signedInRuns++;
  else anonymousRuns++;
  activeRuns++;
  return true;
}

async function github(endpoint, token, limit) {
  try {
    const response = await fetch(`https://api.github.com/repos/${endpoint}`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body.getReader();
    let size = 0;
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error();
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new SafeError('Could not read the public GitHub repository or file.');
  }
}

function isAuthorizedOwner(target, account) {
  return !target.fork && Boolean(account?.token && account.login.toLowerCase() === target.owner.toLowerCase());
}

export function loadPublic(repo, path, token) {
  return loadTarget(repo, path, token);
}

async function loadTarget(repo, path, token, { allowExample = false, account } = {}) {
  if (!validLocation(repo, path)) throw new SafeError('Use a valid GitHub repository and supported relative file path.');
  const metadata = await github(repo, undefined, 64 * 1024);
  const branch = metadata?.default_branch;
  const owner = metadata?.owner?.login;
  const fork = metadata?.fork;
  if (metadata?.private !== false || metadata.archived !== false ||
      (metadata.visibility !== undefined && metadata.visibility !== 'public') ||
      typeof metadata.full_name !== 'string' || metadata.full_name.toLowerCase() !== repo.toLowerCase() ||
      typeof owner !== 'string' || owner.toLowerCase() !== repo.split('/')[0].toLowerCase() ||
      typeof fork !== 'boolean' || !validBranch(branch)) {
    throw new SafeError('Select a public, nonarchived GitHub repository.');
  }

  const publicExample = allowExample && repo === PUBLIC_EXAMPLE.repo && path === PUBLIC_EXAMPLE.path &&
    !isAuthorizedOwner({ fork, owner }, account);
  const commitRef = publicExample ? PUBLIC_EXAMPLE.base : encodeURIComponent(`heads/${branch}`);
  const commit = await github(`${repo}/commits/${commitRef}?per_page=1`, publicExample ? undefined : token, 1024 * 1024);
  const base = commit?.sha;
  if (publicExample ? base !== PUBLIC_EXAMPLE.base : typeof base !== 'string' || !SHA.test(base)) {
    throw new SafeError(publicExample ? 'Could not read the pinned LeverageAI example.' : 'Could not pin the default branch.');
  }
  // Read the source anonymously even when signed in: a visibility change after
  // the metadata check must not turn the session into a private-source reader.
  const file = await github(`${repo}/contents/${path}?ref=${base}`, undefined, MAX_FILE * 2);
  const blob = file?.sha;
  if (file?.type !== 'file' || file.path !== path || file.target !== undefined || file.submodule_git_url !== undefined ||
      typeof blob !== 'string' || !SHA.test(blob) || !Number.isInteger(file.size) || file.size < 0 ||
      file.size > MAX_FILE || file.encoding !== 'base64' || typeof file.content !== 'string') {
    throw new SafeError('Select a readable source file of at most 96 KiB.');
  }
  const encoded = file.content.replace(/[\r\n]/g, '');
  if (encoded.length !== 4 * Math.ceil(file.size / 3)) throw new SafeError('Invalid GitHub file content.');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== file.size || bytes.toString('base64') !== encoded) throw new SafeError('Invalid GitHub file content.');
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SafeError('Select a UTF-8 source file.');
  }
  return { source, base, branch, blob, fork, owner, ...(publicExample ? { publicExample } : {}) };
}

function canRepair(target, account, proposed) {
  return typeof proposed === 'string' && isAuthorizedOwner(target, account);
}

async function runScan(repo, path, account, emit) {
  const { createOmega, defineWorkflow, toolStep } = await import('@future-agi/omega-core/framework');
  // Neither the source, token nor the scan output enters Omega state or tool results.
  let target;
  let isolated;
  let failure;
  let repairStatus = 'preview';
  let repairModel = null;
  let canPublish = false;
  const step = (id, name, description, execute) => toolStep(id, {
    name, description, inputSchema: { type: 'object', properties: {} },
    execute: async () => {
      if (failure) return { completed: false };
      try {
        await execute();
        return { completed: true };
      } catch (error) {
        failure = error instanceof SafeError ? error : new SafeError('Could not complete the static scan.');
        return { completed: false };
      }
    },
  }, { arguments: {} });
  const workflow = defineWorkflow({ name: 'Hosted source scan', steps: [
    step('fetch', 'fetch_public_source', 'Pin and read a public GitHub source file.', async () => {
      target = await loadTarget(repo, path, account?.token, { allowExample: true, account });
    }),
    step('scan', 'scan_isolated_source', 'Run the trusted static scanner in isolation.', async () => {
      emit('Running the isolated static scan.');
      isolated = await isolatedScan(target.source, Boolean(account));
      const { kind, summary, findings, before, after, cases, proposed } = isolated.scan;
      if (typeof kind !== 'string' || typeof summary !== 'string' || !Array.isArray(findings) ||
          !findings.every(item => Number.isSafeInteger(item?.line) && item.line > 0 && typeof item.message === 'string') ||
          ![before, after, cases].every(value => Number.isSafeInteger(value) && value >= 0) ||
          (proposed !== null && typeof proposed !== 'string')) {
        throw new SafeError('Could not complete the static scan.');
      }
    }),
    step('repair', 'repair', 'Verify the static proposal with Tirion for an authorized owner or the pinned public example.', async () => {
      const { kind, findings, proposed } = isolated.scan;
      const ownerRepair = canRepair(target, account, proposed);
      if (!ownerRepair) {
        if (!target.publicExample || proposed === null) {
          if (proposed !== null) emit('Static preview only; Tirion verification was not run.');
          return;
        }
        const now = Date.now();
        if (now < nextPublicRepair) {
          repairStatus = 'rate-limited';
          emit('Static preview only; the public LeverageAI example allows one live repair per minute per function instance.');
          return;
        }
        // Reserve the slot before any asynchronous work so overlapping requests cannot reuse it.
        nextPublicRepair = now + 60_000;
        emit('Running the read-only LeverageAI example with Tirion. Draft publishing is disabled.');
      }

      try {
        // Load the optional verifier inside the step so a load failure cannot hide the scan.
        const { repair } = await import('../lib/tirion.mjs');
        const result = await repair(target.source, isolated.scan, emit);
        if (['verified', 'rejected', 'unsupported', 'unavailable'].includes(result?.status)) {
          repairStatus = result.status === 'verified' && result.proposed !== proposed ? 'rejected' : result.status;
          repairModel = typeof result.model === 'string' ? result.model : null;
        } else {
          repairStatus = 'unavailable';
        }
      } catch {
        repairStatus = 'unavailable';
      }

      // The legacy exporter exception does not cover mixed exporter and SQL scans.
      const staticExporter = ownerRepair && repairStatus === 'unsupported' && kind === 'row-103-exporter' && findings.length === 1;
      canPublish = ownerRepair && (repairStatus === 'verified' || staticExporter);
      const message = {
        verified: 'Tirion verified the static proposal.',
        rejected: 'Tirion rejected verification of the static proposal; showing a static preview only.',
        unavailable: 'Tirion verification is unavailable; showing a static preview only.',
        unsupported: staticExporter
          ? 'Tirion verification is unsupported; draft uses the original static-only exporter route.'
          : 'Tirion verification is unsupported; showing a static preview only.',
      };
      emit(message[repairStatus]);
    }),
  ] });
  const run = await createOmega({ autoTracing: false, journal: false }).runWorkflow(workflow, {});
  if (failure) throw failure;
  if (run.status !== 'succeeded' || !run.output?.completed || !target || !isolated) {
    throw new SafeError('Could not complete the static scan.');
  }
  const { kind, summary, findings, before, after, cases, proposed } = isolated.scan;
  const { base, branch, source } = target;
  return {
    repo, path, base, branch, kind, summary, findings: findings.map(({ line, message }) => ({ line, message })),
    before, after, cases, ...(proposed !== null ? { original: source } : {}), proposed,
    canPublish, repairStatus, repairModel, ...(target.publicExample ? { publicExample: true } : {}),
    worker: isolated.worker,
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  const line = event => `${JSON.stringify(event)}\n`;
  const reject = (status, error) => {
    res.statusCode = status;
    res.end(line({ error }));
  };
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return reject(405, 'Use POST.');
  }
  if (!sameOrigin(req)) return reject(403, 'Same-origin requests only.');
  const contentType = req.headers?.['content-type'];
  if (typeof contentType !== 'string' || contentType.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    return reject(415, 'Send a JSON request.');
  }
  let input;
  try {
    input = req.body;
  } catch {
    return reject(400, 'Send a valid JSON request.');
  }
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.keys(input).length !== 2 ||
      !Object.hasOwn(input, 'repo') || !Object.hasOwn(input, 'path') || !validLocation(input.repo, input.path)) {
    return reject(400, 'Use a valid GitHub repository and supported relative file path.');
  }
  let admitted = false;
  try {
    const account = await session(req);
    admitted = admit(Boolean(account));
    if (!admitted) {
      res.setHeader('Retry-After', '60');
      return reject(429, 'Scan limit reached. Try again shortly.');
    }
    res.statusCode = 200;
    const emit = message => res.write(line({ message }));
    emit('Reading the pinned public GitHub source.');
    const result = await runScan(input.repo, input.path, account, emit);
    res.end(line({ result }));
  } catch (error) {
    const message = error instanceof SafeError ? error.message : 'Could not complete the static scan.';
    if (!res.headersSent) return reject(500, message);
    res.end(line({ error: message }));
  } finally {
    if (admitted) activeRuns--;
  }
}
