import { randomUUID } from 'node:crypto';
import { session, sameOrigin } from './auth.mjs';
import { loadPublic } from './run.mjs';
import { scan } from '../lib/scan.mjs';

const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const sameName = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  a.toLowerCase() === b.toLowerCase();
const validRepo = value => typeof value === 'string' &&
  /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/i.test(value) && !/\/\.{1,2}$/.test(value);
const validPath = value => typeof value === 'string' && value.length <= 1024 &&
  value.split('/').every(part => /^[a-z\d_-][a-z\d_.-]*$/i.test(part));
const validBranch = value => typeof value === 'string' && value.length > 0 && value.length <= 255 &&
  value !== '@' && !value.endsWith('.') && !value.includes('..') && !value.includes('@{') &&
  !/[\s\x00-\x1f\x7f~^:?*\[\\]/.test(value) &&
  value.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
const encodePath = value => value.split('/').map(encodeURIComponent).join('/');
const hasNext = link => /;\s*rel="next"/i.test(link ?? '');

class Refusal extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, status, message) {
  if (!condition) throw new Refusal(status, message);
}

function github(repo, token) {
  const deadline = AbortSignal.timeout(25_000);
  return async (path = '', method = 'GET', body) => {
    try {
      const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
        method, redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(8_000)]),
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error();
      return { data: await response.json(), more: hasNext(response.headers.get('link')) };
    } catch {
      throw new Refusal(502, 'GitHub request failed.');
    }
  };
}

async function branchHead(api, branch) {
  const { data } = await api(`/git/ref/heads/${encodePath(branch)}`);
  return data?.ref === `refs/heads/${branch}` && data.object?.type === 'commit' &&
    isSha(data.object.sha) ? data.object.sha : null;
}

function ownedDraft(pr, repo, login, number, sha) {
  return positive(number) && pr?.number === number && pr.state === 'open' && pr.draft === true &&
    sameName(pr.user?.login, login) && sameName(pr.base?.repo?.full_name, repo) &&
    sameName(pr.head?.repo?.full_name, repo) && validBranch(pr.head.ref) &&
    isSha(sha) && pr.head.sha === sha;
}

function matchesReview(pr, review, head, sha, number) {
  return ownedDraft(pr, review.repo, review.login, number, sha) && pr.head.ref === head &&
    pr.base.ref === review.branch && pr.base.sha === review.base;
}

function soleParent(commit, sha, base) {
  return commit?.sha === sha && commit.parents?.length === 1 && commit.parents[0]?.sha === base;
}

async function identicalChange(api, review, sha, expectedBlob) {
  if (!isSha(sha) || sha === review.base) return false;
  const { data: diff, more } = await api(`/compare/${review.base}...${sha}`);
  if (more || diff?.status !== 'ahead' || diff.ahead_by !== 1 || diff.behind_by !== 0 ||
      diff.total_commits !== 1 || diff.base_commit?.sha !== review.base ||
      diff.merge_base_commit?.sha !== review.base || !Array.isArray(diff.commits) ||
      diff.commits.length !== 1 || !soleParent(diff.commits[0], sha, review.base) ||
      !Array.isArray(diff.files) || diff.files.length !== 1) return false;

  const file = diff.files[0];
  if (file?.filename !== review.path || file.status !== 'modified' || !isSha(file.sha) ||
      (expectedBlob !== undefined && file.sha !== expectedBlob)) return false;
  const { data: blob } = await api(`/git/blobs/${file.sha}`);
  return blob?.sha === file.sha && blob.encoding === 'base64' &&
    blob.size === review.size && typeof blob.content === 'string' &&
    blob.content.replace(/\r?\n/g, '') === review.content;
}

async function assertHeads(api, review, head, sha) {
  const [base, current] = await Promise.all([branchHead(api, review.branch), branchHead(api, head)]);
  requireThat(base === review.base && current === sha, 409, 'Branch heads changed. Review again.');
}

async function existingDraft(api, review) {
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({ state: 'open', base: review.branch, per_page: '100', page: String(page) });
    const { data: list, more } = await api(`/pulls?${query}`);
    requireThat(Array.isArray(list), 502, 'Could not verify existing drafts.');
    for (const pr of list) {
      const number = pr?.number;
      const sha = pr?.head?.sha;
      const head = pr?.head?.ref;
      if (!matchesReview(pr, review, head, sha, number) || !await identicalChange(api, review, sha)) continue;
      const { data: current } = await api(`/pulls/${number}`);
      requireThat(matchesReview(current, review, head, sha, number), 409, 'Draft changed. Review again.');
      await assertHeads(api, review, head, sha);
      return { number, sha, url: `https://github.com/${review.repo}/pull/${number}` };
    }
    if (!more) return null;
  }
  throw new Refusal(502, 'Could not verify existing drafts.');
}

async function createDraft(api, review) {
  const { base, branch, path, blob, content, repo } = review;
  requireThat(await branchHead(api, branch) === base, 409, 'Base changed. Review again.');
  const head = `row103-${randomUUID()}`;
  requireThat(head !== branch, 409, 'Could not allocate a draft branch.');
  const { data: ref } = await api('/git/refs', 'POST', { ref: `refs/heads/${head}`, sha: base });
  requireThat(ref?.ref === `refs/heads/${head}` && ref.object?.type === 'commit' &&
    ref.object.sha === base, 502, 'Could not verify the new branch.');

  const { data: write } = await api(`/contents/${encodePath(path)}`, 'PUT', {
    message: 'Apply reviewed Row 103 repair', branch: head, sha: blob, content,
  });
  const sha = write?.commit?.sha;
  requireThat(isSha(sha) && soleParent(write.commit, sha, base) && write.content?.path === path &&
    isSha(write.content.sha) && await identicalChange(api, review, sha, write.content.sha),
  409, 'Could not verify the branch contains only the reviewed repair.');
  await assertHeads(api, review, head, sha);

  const { data: pr } = await api('/pulls', 'POST', {
    title: 'Row 103: reviewed repair', base: branch, head, draft: true,
  });
  requireThat(matchesReview(pr, review, head, sha, pr?.number), 409, 'Could not verify the created draft.');
  await assertHeads(api, review, head, sha);
  return { number: pr.number, sha, url: `https://github.com/${repo}/pull/${pr.number}` };
}

async function publish(input, login, token, api) {
  const { repo, path, base, original, proposed } = input;
  requireThat(validPath(path) && isSha(base) && typeof original === 'string' &&
    typeof proposed === 'string' && proposed !== original, 400, 'Invalid review.');
  const loaded = await loadPublic(repo, path, token);
  requireThat(loaded?.fork === false && sameName(loaded.owner, login), 403,
    'Publishing requires a public, non-fork repository you own.');
  const { source, branch, blob } = loaded;
  requireThat(validBranch(branch) && isSha(blob) && loaded.base === base && source === original &&
    await branchHead(api, branch) === base, 409, 'Source or base changed. Review again.');
  requireThat(scan(source)?.proposed === proposed, 400, 'Proposed text does not match the static repair.');
  const bytes = Buffer.from(proposed, 'utf8');
  requireThat(bytes.toString('utf8') === proposed, 400, 'Invalid review text.');
  const review = { repo, login, path, base, branch, blob, size: bytes.length, content: bytes.toString('base64') };
  return { pr: await existingDraft(api, review) ?? await createDraft(api, review) };
}

function githubLink(value) {
  if (typeof value !== 'string' || !/^https:\/\/github\.com\//.test(value) || /[^\x21-\x7e]|\\/.test(value)) return null;
  return new URL(value).href;
}

const blocked = () => ({ status: 'blocked', checkUrl: null });

function sonarResult(data, more, sha) {
  const runs = data?.check_runs;
  if (more || !Array.isArray(runs) || runs.length > 100 || data.total_count !== runs.length ||
      runs.some(run => !positive(run?.id) || typeof run.name !== 'string' || !isSha(run.head_sha)) ||
      new Set(runs.map(run => run.id)).size !== runs.length) return blocked();
  const trusted = runs.filter(run => run.name === 'SonarCloud Code Analysis' &&
    run.app?.id === 12526 && run.app.slug === 'sonarqubecloud');
  // Check-run IDs order creations; a stale or unfinished rerun must not fall back to green.
  const latest = trusted.reduce((a, b) => !a || a.id < b.id ? b : a, null);
  if (!latest) return { status: 'pending', checkUrl: null };
  if (latest.head_sha !== sha) return blocked();
  const checkUrl = githubLink(latest.html_url);
  if (latest.status === 'completed') {
    return { status: latest.conclusion === 'success' ? 'pass' : 'blocked', checkUrl };
  }
  const pending = ['queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(latest.status) &&
    latest.conclusion == null;
  return { status: pending ? 'pending' : 'blocked', checkUrl };
}

async function checkSnapshot(api, repo, login, number, sha) {
  const [{ data: repository }, { data: pr }] = await Promise.all([api(), api(`/pulls/${number}`)]);
  if (repository?.private !== false || (repository.visibility ?? 'public') !== 'public' ||
      !sameName(repository.full_name, repo) || !sameName(repository.owner?.login, login) ||
      !ownedDraft(pr, repo, login, number, sha) || await branchHead(api, pr.head.ref) !== sha) return null;
  return pr.head.ref;
}

async function check({ repo, number, sha }, login, api) {
  requireThat(positive(number) && isSha(sha), 400, 'Invalid check request.');
  const head = await checkSnapshot(api, repo, login, number, sha);
  if (!head) return blocked();
  const { data, more } = await api(`/commits/${sha}/check-runs?filter=all&per_page=100`);
  if (await checkSnapshot(api, repo, login, number, sha) !== head) return blocked();
  return sonarResult(data, more, sha);
}

function readInput(body) {
  try {
    return typeof body === 'string' || Buffer.isBuffer(body) ? JSON.parse(body.toString()) : body;
  } catch {
    throw new Refusal(400, 'Invalid JSON.');
  }
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'POST required.' });
  }
  try {
    requireThat(await sameOrigin(req), 403, 'Same-origin request required.');
    const auth = await session(req);
    requireThat(typeof auth?.login === 'string' && auth.login && typeof auth.token === 'string' &&
      auth.token, 401, 'Sign in with GitHub.');
    const input = readInput(req.body);
    requireThat(validRepo(input?.repo) && ['publish', 'check'].includes(input.action), 400, 'Invalid request.');
    const repo = input.repo.toLowerCase();
    requireThat(sameName(repo.split('/')[0], auth.login), 403, 'Repository must be yours.');
    const api = github(repo, auth.token);
    const result = input.action === 'publish'
      ? await publish({ ...input, repo }, auth.login, auth.token, api)
      : await check({ ...input, repo }, auth.login, api);
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof Refusal) return res.status(error.status).json({ error: error.message });
    return res.status(502).json({ error: 'Could not verify the request.' });
  }
}
