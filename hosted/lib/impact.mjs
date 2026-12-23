import { isolatedScan } from './worker.mjs';

export const MAX_FILE = 96 * 1024;
const MAX_PRIOR = 6;
const OWNER = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const REPO = /^[a-z\d_.-]{1,100}$/i;
const PART = /^[a-z\d_-][a-z\d_.-]*$/i;
const EXT = /\.(?:js|cjs|mjs|ts|tsx|py|sql)$/;
const SHA = /^[a-f0-9]{40}$/;
export const isSha = value => typeof value === 'string' && value.length === 40 && SHA.test(value);

export function validLocation(repo, path) {
  if (typeof repo !== 'string' || repo.length > 140 || typeof path !== 'string' || path.length > 240 ||
      /\s/.test(repo) || /\s/.test(path)) return false;
  const [owner, name, extra] = repo.split('/');
  return extra === undefined && OWNER.test(owner) && name !== undefined && REPO.test(name) && name !== '.' &&
    !name.includes('..') && !path.includes('..') && EXT.test(path) && path.split('/').every(part => PART.test(part));
}

async function readPublic(response, limit) {
  if (!response.body) return null;
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    return null;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size));
  } catch {
    return null;
  }
}

async function readPinnedRaw(repo, path, sha, signal = AbortSignal.timeout(2_000)) {
  if (!validLocation(repo, path) || !isSha(sha)) return null;
  // The raw host does not spend the anonymous REST API quota. Never forward credentials or follow redirects.
  const response = await fetch(`https://raw.githubusercontent.com/${repo}/${sha}/${path}`, {
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
  });
  const text = await readPublic(response, MAX_FILE);
  if (!response.ok && response.status !== 404 && response.status !== 410) throw new Error('Public file unavailable.');
  return text;
}

export async function loadSiblingSchema(repo, path, sha, source, signal) {
  if (!validLocation(repo, path) || !isSha(sha) || !/\bSELECT\b/i.test(source) || !/\bORDER\s+BY\b/i.test(source)) return null;
  const schemaPath = `${path.slice(0, path.lastIndexOf('/') + 1)}schema.sql`;
  if (schemaPath.toLowerCase() === path.toLowerCase()) return null;
  try {
    return await readPinnedRaw(repo, schemaPath, sha, signal);
  } catch {
    return null;
  }
}

export async function analyzeImpact({ repo, path, base, source, currentMatch }) {
  const impact = { checked: 1, affected: Number(currentMatch === true), oldestMatch: currentMatch === true ? base : null, limited: false };
  if (!validLocation(repo, path) || !isSha(base)) return { checked: 0, affected: 0, oldestMatch: null, limited: true };
  const signal = AbortSignal.timeout(6_000);
  try {
    const query = new URLSearchParams({ path, sha: base, per_page: String(MAX_PRIOR + 1) });
    const response = await fetch(`https://api.github.com/repos/${repo}/commits?${query}`, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      credentials: 'omit', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    const json = await readPublic(response, 256 * 1024);
    const revisions = json === null ? null : JSON.parse(json);
    if (!Array.isArray(revisions)) throw new Error('Public history unavailable.');
    impact.limited = revisions.length > MAX_PRIOR + 1 || /;\s*rel="next"/i.test(response.headers.get('link') ?? '');
    const seen = new Set();
    let fetched = 0;
    // GitHub lists file commits newest first. Do not follow pagination or rename paths.
    for (const [index, revision] of revisions.slice(0, MAX_PRIOR + 1).entries()) {
      const sha = revision?.sha;
      if (!isSha(sha) || seen.has(sha)) {
        impact.limited = true;
        continue;
      }
      seen.add(sha);
      if (sha === base) continue;
      if (fetched === MAX_PRIOR) {
        impact.limited = true;
        break;
      }
      signal.throwIfAborted();
      fetched++;
      const oldSource = await readPinnedRaw(repo, path, sha, AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
      if (oldSource === null) {
        impact.limited = true;
        continue;
      }
      // If the head did not touch this path, its latest file change is already represented by the head snapshot.
      if (index === 0 && oldSource === source) continue;
      try {
        // Count findings, not proposed edits or schema evidence. History uses the same trusted scanner in a local worker.
        const schema = await loadSiblingSchema(repo, path, sha, oldSource,
          AbortSignal.any([signal, AbortSignal.timeout(2_000)]));
        const { scan } = await isolatedScan(oldSource, false, schema ?? undefined, { signal });
        if (!Array.isArray(scan?.findings)) throw new Error('Invalid scan.');
        impact.checked++;
        if (scan.findings.length) {
          impact.affected++;
          impact.oldestMatch = sha;
        }
      } catch {
        impact.limited = true;
      }
    }
  } catch {
    impact.limited = true;
  }
  return impact;
}
