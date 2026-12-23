import { session, sameOrigin } from './auth.mjs';
import { isolatedScan } from '../lib/worker.mjs';
import { analyzeImpact, isSha, loadSiblingSchema, MAX_FILE, validLocation } from '../lib/impact.mjs';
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
  if (publicExample ? base !== PUBLIC_EXAMPLE.base : !isSha(base)) {
    throw new SafeError(publicExample ? 'Could not read the pinned LeverageAI example.' : 'Could not pin the default branch.');
  }
  // Read the source anonymously even when signed in: a visibility change after
  // the metadata check must not turn the session into a private-source reader.
  const file = await github(`${repo}/contents/${path}?ref=${base}`, undefined, MAX_FILE * 2);
  const blob = file?.sha;
  if (file?.type !== 'file' || file.path !== path || file.target !== undefined || file.submodule_git_url !== undefined ||
      !isSha(blob) || !Number.isInteger(file.size) || file.size < 0 ||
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

export async function runScan(repo, path, account, emit, { chatLogin } = {}) {
  const { createOmega, defineWorkflow, toolStep } = await import('@future-agi/omega-core/framework');
  // Neither the source, token nor the scan output enters Omega state or tool results.
  let target;
  let isolated;
  let failure;
  let repairStatus = 'preview';
  let repairModel = null;
  let schemaStatus = 'unknown';
  let challenge = null;
  let impact = null;
  let proof = null;
  let issueProof;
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
      target = await loadTarget(repo, path, account?.token, { allowExample: !chatLogin, account });
    }),
    step('scan', 'scan_isolated_source', 'Run the trusted static scanner in isolation.', async () => {
      const schemaText = await loadSiblingSchema(repo, path, target.base, target.source);
      if (schemaText !== null) emit('Read the sibling schema at the same pinned commit.');
      else emit('No readable sibling schema was available; scanning with source evidence only.');
      emit('Running the isolated static scan.');
      isolated = await isolatedScan(target.source, Boolean(account), schemaText ?? undefined);
      const { kind, summary, findings, before, after, cases, proposed } = isolated.scan;
      if (typeof kind !== 'string' || typeof summary !== 'string' || !Array.isArray(findings) ||
          !findings.every(item => Number.isSafeInteger(item?.line) && item.line > 0 && typeof item.message === 'string') ||
          ![before, after, cases].every(value => Number.isSafeInteger(value) && value >= 0) ||
          (proposed !== null && typeof proposed !== 'string')) {
        throw new SafeError('Could not complete the static scan.');
      }
      schemaStatus = isolated.scan.schemaStatus ?? 'unknown';
      if (schemaStatus === 'unsafe') emit('The schema indicates the proposed tie-breaker is unsafe; draft publishing is disabled.');
    }),
    step('repair', 'repair', 'Verify the static proposal with Tirion for an authorized owner or the pinned public example.', async () => {
      const { proposed } = isolated.scan;
      const ownerRepair = canRepair(target, account, proposed);
      // Linked chats can request read-only verification of the owner's public file.
      // They have no GitHub token, never enter the publication-proof path.
      const chatRepair = chatLogin && !target.fork && proposed !== null &&
        target.owner.toLowerCase() === chatLogin.toLowerCase();
      if (!ownerRepair && !chatRepair) {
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

      const message = {
        verified: 'Tirion verified the static proposal.',
        rejected: 'Tirion rejected verification of the static proposal; showing a static preview only.',
        unavailable: 'Tirion verification is unavailable; showing a static preview only.',
        unsupported: 'Tirion verification is unsupported; showing a static preview only.',
      };
      emit(message[repairStatus]);
    }),
    step('challenge', 'challenge_edit', 'Check the proposed edit against trusted synthetic SQLite cases.', async () => {
      const { proposed } = isolated.scan;
      if (proposed === null) return;
      emit('Challenging the proposed edit with synthetic SQLite cases, not repository code or production data.');
      try {
        // The optional proof module is loaded only in a hosted workflow, not when other endpoints import loadPublic.
        const proofModule = await import('../lib/proof.mjs');
        issueProof = proofModule.issueProof;
        challenge = await proofModule.challengeEdit(target.source, proposed);
      } catch {
        challenge = { ok: false, cases: 0, before: 0, after: 0, example: null, reason: 'The synthetic challenge was unavailable.' };
      }
      emit(challenge?.ok === true
        ? 'The proposed edit passed the synthetic SQLite challenge.'
        : 'The proposed edit could not pass the synthetic SQLite challenge; draft publishing is disabled.');
    }),
    step('impact', 'sample_file_history', 'Sample public file revisions for historical exposure to supported tie patterns.', async () => {
      if (!isAuthorizedOwner(target, account)) return;
      const { findings, proposed } = isolated.scan;
      emit('Sampling the pinned public file history for the timestamp tie pattern.');
      impact = await analyzeImpact({ repo, path, base: target.base, source: target.source, currentMatch: findings.length > 0 });
      emit(`Matched ${impact.affected} of ${impact.checked} sampled file revisions, including the current revision in the sample. ` +
        `${impact.limited ? 'History coverage was limited. ' : ''}These matches do not establish that any rows were lost.`);
      if (!canRepair(target, account, proposed) || repairStatus !== 'verified' || schemaStatus === 'unsafe' || challenge?.ok !== true) return;
      try {
        const token = await issueProof({ login: account.login, repo, path, base: target.base, original: target.source,
          proposed, repairStatus, schemaStatus, challenge, impact });
        if (typeof token === 'string' && token.length > 0) proof = token;
      } catch {
        // A proof failure must not hide the scan or its static preview.
      }
      if (proof === null) emit('Could not issue a publishing proof; showing a static preview only.');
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
    canPublish: proof !== null, repairStatus, repairModel, proof, challenge, schemaStatus, impact,
    ...(target.publicExample ? { publicExample: true } : {}),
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
