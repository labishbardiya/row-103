import { isSha, validLocation } from '../hosted/lib/impact.mjs';

const IST_OFFSET = 330 * 60_000;
const DAY = 24 * 60 * 60_000;
const MAX_COMMITS = 5;
const MAX_PATHS = 4;
const MAX_BYTES = 1024 * 1024;

async function read(url, signal) {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    redirect: 'error',
    cache: 'no-store',
    signal,
  });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
    await response.body?.cancel();
    throw new Error('Unavailable response');
  }
  let bytes = 0;
  const parts = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > MAX_BYTES) throw new Error('Response exceeds size limit');
    parts.push(chunk);
  }
  return {
    data: JSON.parse(Buffer.concat(parts).toString('utf8')),
    truncated: response.headers.get('link')?.includes('rel="next"') ?? false,
  };
}

function collect(repo, files, paths, seen) {
  let limited = false;
  for (const { filename, previous_filename: previous, status } of files) {
    if (typeof filename !== 'string' || typeof status !== 'string')
      throw new Error('Incomplete file metadata');
    // Walk newest first. An older change must not revive a deleted or renamed path.
    if (status === 'renamed') {
      if (typeof previous !== 'string') throw new Error('Incomplete rename');
      seen.add(previous);
    }
    if (seen.has(filename)) continue;
    seen.add(filename);
    if (
      paths.length >= MAX_PATHS ||
      !validLocation(repo, filename) ||
      !['added', 'modified', 'renamed', 'copied', 'changed'].includes(status)
    ) {
      limited = true;
      continue;
    }
    paths.push(filename);
  }
  return limited;
}

// GitHub lists the default branch when sha is omitted. This finds authored
// commits, not push events, and never sends account credentials.
export async function changedFiles(repo, login, now = Date.now()) {
  if (
    !validLocation(repo, 'test.js') ||
    typeof login !== 'string' ||
    !validLocation(login + '/test', 'test.js') ||
    !Number.isSafeInteger(now) ||
    now < DAY ||
    now >= Date.UTC(2100, 0, 1)
  ) {
    throw new Error('Invalid daily scan target.');
  }
  const since = Math.floor((now + IST_OFFSET) / DAY) * DAY - IST_OFFSET;
  const endpoint = 'https://api.github.com/repos/' + repo + '/commits';
  const query = new URLSearchParams({
    author: login,
    since: new Date(since).toISOString(),
    until: new Date(now).toISOString(),
    per_page: String(MAX_COMMITS + 1),
  });
  const signal = AbortSignal.timeout(15_000);
  try {
    const { data: commits, truncated } = await read(endpoint + '?' + query, signal);
    if (!Array.isArray(commits)) throw new Error('Incomplete commit list');
    let limited = truncated || commits.length > MAX_COMMITS;
    const paths = [];
    const seen = new Set();
    for (const entry of commits.slice(0, MAX_COMMITS)) {
      if (!isSha(entry.sha) || entry.author?.login?.toLowerCase() !== login.toLowerCase()) {
        throw new Error('Unexpected commit author');
      }
      const authored = Date.parse(entry.commit.author.date);
      if (!Number.isFinite(authored)) throw new Error('Invalid author date');
      if (authored < since || authored > now) {
        limited = true;
        continue;
      }
      const { data, truncated: more } = await read(endpoint + '/' + entry.sha, signal);
      if (data.sha !== entry.sha || !Array.isArray(data.files)) throw new Error('Incomplete commit');
      const skipped = collect(repo, data.files, paths, seen);
      limited = limited || more || skipped;
    }
    return { paths, limited };
  } catch {
    throw new Error('Could not check today’s public GitHub commits.');
  }
}
