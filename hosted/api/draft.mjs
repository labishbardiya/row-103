import { createHash } from 'node:crypto';
import { session, sameOrigin } from './auth.mjs';
import { loadPublic } from './run.mjs';
import { scan } from '../lib/scan.mjs';
import { loadSiblingSchema } from '../lib/impact.mjs';
import { verifyProof } from '../lib/proof.mjs';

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
  return async (path = '', method = 'GET', body, allowMissing = false) => {
    try {
      const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
        method, redirect: 'error', signal: AbortSignal.any([deadline, AbortSignal.timeout(8_000)]),
        headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status === 404 && allowMissing && method === 'GET') return { missing: true };
      if (!response.ok) throw new Error();
      return { data: await response.json(), more: hasNext(response.headers.get('link')) };
    } catch {
      throw new Refusal(502, 'GitHub request failed.');
    }
  };
}

async function branchHead(api, branch, allowMissing = false) {
  const { data, missing } = await api(`/git/ref/heads/${encodePath(branch)}`, 'GET', undefined, allowMissing);
  if (missing) return null;
  requireThat(data?.ref === `refs/heads/${branch}` && data.object?.type === 'commit' &&
    isSha(data.object.sha), 502, 'Could not verify the branch ref.');
  return data.object.sha;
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

async function identicalChange(api, review, sha, expectedMessage) {
  if (!isSha(sha) || sha === review.base) return false;
  const { data: diff, more } = await api(`/compare/${review.base}...${sha}`);
  if (more || diff?.status !== 'ahead' || diff.ahead_by !== 1 || diff.behind_by !== 0 ||
      diff.total_commits !== 1 || diff.base_commit?.sha !== review.base ||
      diff.merge_base_commit?.sha !== review.base || !Array.isArray(diff.commits) ||
      diff.commits.length !== 1 || !soleParent(diff.commits[0], sha, review.base) ||
      !Array.isArray(diff.files) || diff.files.length !== 1) return false;

  const file = diff.files[0];
  if (file?.filename !== review.path || file.status !== 'modified' || !isSha(file.sha)) return false;
  const commit = diff.commits[0].commit;
  if ((expectedMessage !== undefined && commit?.message !== expectedMessage) || !isSha(commit?.tree?.sha) ||
      !await exactTreeChange(api, review, commit.tree.sha, file.sha)) return false;
  const { data: blob } = await api(`/git/blobs/${file.sha}`);
  return blob?.sha === file.sha && blob.encoding === 'base64' &&
    blob.size === review.size && typeof blob.content === 'string' &&
    blob.content.replace(/\r?\n/g, '') === review.content;
}

async function assertHeads(api, review, head, sha) {
  const [base, current] = await Promise.all([branchHead(api, review.branch), branchHead(api, head)]);
  requireThat(base === review.base && current === sha, 409, 'Branch heads changed. Review again.');
}

async function commitTree(api, sha) {
  const { data } = await api(`/git/commits/${sha}`);
  requireThat(data?.sha === sha && isSha(data.tree?.sha), 502, 'Could not verify the commit tree.');
  return data.tree.sha;
}

async function treeEntries(api, sha) {
  const { data } = await api(`/git/trees/${sha}`);
  requireThat(data?.sha === sha && data.truncated === false && Array.isArray(data.tree) &&
    data.tree.every(entry => typeof entry?.path === 'string' && isSha(entry.sha) &&
      typeof entry.mode === 'string' && typeof entry.type === 'string'), 502, 'Could not verify the file tree.');
  const entries = new Map(data.tree.map(entry => [entry.path, entry]));
  requireThat(entries.size === data.tree.length, 502, 'Could not verify the file tree.');
  return entries;
}

async function exactTreeChange(api, review, candidateTree, candidateBlob) {
  let baseTree = await commitTree(api, review.base);
  const parts = review.path.split('/');
  for (const [i, part] of parts.entries()) {
    const [before, after] = await Promise.all([treeEntries(api, baseTree), treeEntries(api, candidateTree)]);
    if (before.size !== after.size) return false;
    for (const [name, old] of before) {
      const next = after.get(name);
      if (!next || next.mode !== old.mode || next.type !== old.type ||
          (name !== part && next.sha !== old.sha)) return false;
    }
    const old = before.get(part);
    const next = after.get(part);
    if (!old || !next) return false;
    if (i === parts.length - 1) {
      return old.type === 'blob' && ['100644', '100755'].includes(old.mode) &&
        old.sha === review.blob && next.sha === candidateBlob;
    }
    if (old.type !== 'tree') return false;
    baseTree = old.sha;
    candidateTree = next.sha;
  }
  return false;
}

const receipt = (review, number, sha) => ({ number, sha, url: `https://github.com/${review.repo}/pull/${number}` });

// Previous versions used randomly named branches. They are eligible for reuse, never for writes.
async function legacyDraft(api, review) {
  for (let page = 1; page <= 10; page++) {
    const query = new URLSearchParams({ state: 'open', base: review.branch, per_page: '100', page: String(page) });
    const { data: list, more } = await api(`/pulls?${query}`);
    requireThat(Array.isArray(list), 502, 'Could not verify existing drafts.');
    for (const pr of list) {
      const number = pr?.number;
      const sha = pr?.head?.sha;
      const head = pr?.head?.ref;
      if (head === review.head || !matchesReview(pr, review, head, sha, number) ||
          !await identicalChange(api, review, sha)) continue;
      const { data: current } = await api(`/pulls/${number}`);
      requireThat(matchesReview(current, review, head, sha, number), 409, 'Draft changed. Review again.');
      await assertHeads(api, review, head, sha);
      return receipt(review, number, sha);
    }
    if (!more) return null;
  }
  throw new Refusal(502, 'Could not verify existing drafts.');
}

async function publicationPull(api, review, sha) {
  // Include closed and retargeted PRs: an old publication is not permission to start another.
  const query = new URLSearchParams({ state: 'all', head: `${review.repo.split('/')[0]}:${review.head}`, per_page: '100' });
  const { data: list, more } = await api(`/pulls?${query}`);
  requireThat(!more && Array.isArray(list) && list.length <= 100, 502, 'Could not verify publication history.');
  if (!list.length) return null;
  requireThat(list.length === 1 && matchesReview(list[0], review, review.head, sha, list[0]?.number),
    409, 'Publication history no longer matches this review.');
  const { number } = list[0];
  const { data: pr } = await api(`/pulls/${number}`);
  requireThat(matchesReview(pr, review, review.head, sha, number), 409, 'Draft changed. Review again.');
  await assertHeads(api, review, review.head, sha);
  return receipt(review, number, sha);
}

async function installBranch(api, review) {
  const { base, branch, path, blob, content, head, message } = review;
  const baseTree = await commitTree(api, base);
  let tree = baseTree;
  let entry;
  const parts = path.split('/');
  for (const [i, part] of parts.entries()) {
    entry = (await treeEntries(api, tree)).get(part);
    requireThat(entry && (i === parts.length - 1 ? entry.type === 'blob' : entry.type === 'tree'),
      409, 'Reviewed file no longer matches its tree.');
    tree = entry.sha;
  }
  requireThat(entry.sha === blob && ['100644', '100755'].includes(entry.mode), 409, 'Could not verify the file mode.');
  const { data: newBlob } = await api('/git/blobs', 'POST', { content, encoding: 'base64' });
  requireThat(isSha(newBlob?.sha), 502, 'Could not verify the new blob.');
  const { data: newTree } = await api('/git/trees', 'POST', {
    base_tree: baseTree, tree: [{ path, mode: entry.mode, type: 'blob', sha: newBlob.sha }],
  });
  requireThat(isSha(newTree?.sha), 502, 'Could not verify the new tree.');
  const { data: commit } = await api('/git/commits', 'POST', { message, tree: newTree.sha, parents: [base] });
  requireThat(isSha(commit?.sha) && soleParent(commit, commit.sha, base) && commit.tree?.sha === newTree.sha &&
    await identicalChange(api, review, commit.sha, message), 409, 'Could not verify the commit contains only the reviewed repair.');
  requireThat(await branchHead(api, branch) === base, 409, 'Base changed. Review again.');
  await publicationPull(api, review, null);

  // A commit is staged without any ref. Compare-and-create is atomic; there is no update-ref
  // or Contents PUT that could overwrite a branch between our read and write.
  try {
    await api('/git/refs', 'POST', { ref: `refs/heads/${head}`, sha: commit.sha });
  } catch (error) {
    // A concurrent create or a lost reply is resolved from GitHub, not by another write.
    if (!(error instanceof Refusal)) throw error;
  }
  const sha = await branchHead(api, head, true);
  requireThat(sha, 502, 'Could not verify the draft branch. Retry to recover.');
  return sha;
}

function reviewCopy(review, sha) {
  const { repo, path, base, evidence, rationale, tie } = review;
  const { schemaStatus, impact, challenge } = evidence;
  const revision = `https://github.com/${repo}/blob/${base}/${encodePath(path)}`;
  const diff = `https://github.com/${repo}/compare/${base}...${sha}`;
  // Evidence can contain repository-derived strings. Render as text, not GitHub Markdown/HTML.
  const text = value => String(value).replace(/[^a-z\d ]/gi, c => `&#${c.charCodeAt(0)};`);
  const titlePath = path.length > 125 ? `…/${path.split('/').at(-1).slice(-120)}` : path;
  return {
    title: `Row 103: make timestamp ties deterministic in ${titlePath}`,
    body: [
      '## Reviewed repair',
      `- File: \`${path}\` · [pinned original revision](${revision}) · [exact one-file diff](${diff})`,
      `- Rationale: ${rationale}`,
      `- Schema status: **${text(schemaStatus)}**. Confirm the tie-break ID is unique and non-null and the tie direction matches policy.`,
      '',
      '## Verification evidence',
      `- Live Tirion: **verified**; server revalidated the published bytes against the pinned original and static repair.`,
      `- Synthetic SQLite challenge: **pass**. Cases: **${challenge.cases}**; failing before: **${challenge.before}**; failing after: **${challenge.after}**.`,
      `- Challenge scope: ${text(challenge.reason)}. Synthetic results do not establish production impact.`,
      `- Impact: checked **${impact.checked}**; affected **${impact.affected}**; oldest match: ${impact.oldestMatch == null ? 'none reported' : text(impact.oldestMatch)}; limited: **${impact.limited ? 'yes' : 'no'}**.`,
      '- Reviewer decision: publish as a draft only. No merge or production sign-off is implied.',
      `- SonarQube Cloud: **pending verification** on exact draft SHA \`${sha}\`; do not substitute a check from another revision.`,
      '',
      '## Reproduce',
      `1. Open the pinned original and exact diff above; verify that the only edit is ${tie}.`,
      '2. Rerun the hosted scan on the pinned source and compare the synthetic SQLite counts above.',
      '3. On a disposable SQLite fixture with repeated timestamps and distinct non-null IDs, run the original and revised queries with the same filters and LIMIT. Check tied rows at the cutoff and confirm the revised IDs follow the intended tie order.',
      '4. Recheck the SonarQube Cloud result on the exact draft SHA before marking this ready.',
    ].join('\n'),
  };
}

async function findOrPublish(api, review, readOnly) {
  const { head, branch, message } = review;
  let sha = await branchHead(api, head, true);
  if (!sha) {
    await publicationPull(api, review, null);
    const legacy = await legacyDraft(api, review);
    if (legacy) return legacy;
    requireThat(!readOnly, 404, 'No matching draft found.');
    sha = await installBranch(api, review);
  }
  requireThat(await identicalChange(api, review, sha, message), 409, 'Draft branch does not match this review.');
  const existing = await publicationPull(api, review, sha);
  if (existing) return existing;
  requireThat(!readOnly, 404, 'No matching draft found.');
  await assertHeads(api, review, head, sha);
  // A second read narrows the race with another publisher (including one that closed its PR).
  const raced = await publicationPull(api, review, sha);
  if (raced) return raced;
  let createdNumber;
  try {
    const { data: pr } = await api('/pulls', 'POST', { ...reviewCopy(review, sha), base: branch, head, draft: true });
    requireThat(matchesReview(pr, review, head, sha, pr?.number), 409, 'Could not verify the created draft.');
    createdNumber = pr.number;
  } catch (error) {
    // A failed response can mean GitHub created the PR, or a parallel request won.
    if (!(error instanceof Refusal) || error.status !== 502) throw error;
  }
  const published = await publicationPull(api, review, sha);
  requireThat(published && (createdNumber === undefined || published.number === createdNumber),
    502, 'Could not verify the draft publication. Retry to recover.');
  return published;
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
  requireThat(scan(source).schemaStatus !== 'unsafe', 400, 'Proposed text does not match the static repair.');
  const sibling = await loadSiblingSchema(repo, path, base, source);
  const scanned = scan(source, sibling ?? undefined);
  requireThat(scanned.schemaStatus !== 'unsafe' && scanned.proposed === proposed,
    400, 'Proposed text does not match the static repair.');
  const bytes = Buffer.from(proposed, 'utf8');
  requireThat(bytes.toString('utf8') === proposed, 400, 'Invalid review text.');
  const evidence = await verifyProof(input.proof, { login, repo, path, base, original, proposed });
  requireThat(typeof input.proof === 'string' && evidence?.repairStatus === 'verified' &&
    typeof evidence.schemaStatus === 'string' && evidence.schemaStatus !== 'unsafe' &&
    evidence.challenge?.ok === true &&
    (evidence.schemaStatus !== 'verified' || scanned.schemaStatus === 'verified'),
    403, 'Verified publishing proof required.');
  const { challenge, impact } = evidence;
  requireThat(positive(challenge.cases) && positive(challenge.before) && challenge.before <= challenge.cases &&
    challenge.after === 0 && typeof challenge.reason === 'string' &&
    Number.isSafeInteger(impact?.checked) && impact.checked >= 0 &&
    Number.isSafeInteger(impact.affected) && impact.affected >= 0 && impact.affected <= impact.checked &&
    (impact.oldestMatch === null || isSha(impact.oldestMatch)) &&
    typeof impact.limited === 'boolean', 403, 'Invalid publishing evidence.');
  let start = 0;
  while (start < original.length && original[start] === proposed[start]) start++;
  let end = 0;
  while (end < original.length - start && end < proposed.length - start &&
    original.at(-1 - end) === proposed.at(-1 - end)) end++;
  const escaped = value => value.replace(/[^a-z\d ]/gi, c => `&#${c.charCodeAt(0)};`);
  const removed = original.slice(start, original.length - end);
  const added = proposed.slice(start, proposed.length - end);
  const tie = `replace text at UTF-16 offset ${start}: “${escaped(removed)}” → “${escaped(added)}”`;
  const identity = createHash('sha256').update(JSON.stringify([login.toLowerCase(), repo, path, base, proposed])).digest('hex');
  const review = { repo, login, path, base, branch, blob, size: bytes.length, content: bytes.toString('base64'),
    evidence, head: `row103-${identity}`, message: `Row 103: deterministic timestamp ties (${identity})`,
    tie, rationale: `The exact static repair is to ${tie}. This makes timestamp ties deterministic; filters and limits remain unchanged. Validate schema and ordering policy before approval.` };
  return { pr: await findOrPublish(api, review, input.action === 'recover') };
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
    if (latest.conclusion === 'failure') return { status: 'blocked', checkUrl, failedRunId: latest.id };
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
  const { failedRunId, ...result } = sonarResult(data, more, sha);
  if (failedRunId) {
    try {
      const { data: annotations } = await api(`/check-runs/${failedRunId}/annotations?per_page=100`);
      result.issues = Array.isArray(annotations) ? annotations.slice(0, 100).flatMap(item => {
        const rule = typeof item?.title === 'string' && /^(?:javascript|typescript|python|java|sql|plsql|tsql):S\d{1,6}$/.test(item.title) ? item.title : null;
        return rule && validPath(item.path) && positive(item.start_line) &&
          ['failure', 'warning'].includes(item.annotation_level)
          ? [{ path: item.path, line: item.start_line, rule }] : [];
      }) : [];
    } catch { result.issues = []; }
  }
  if (await checkSnapshot(api, repo, login, number, sha) !== head) return blocked();
  return result;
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
    requireThat(validRepo(input?.repo) && ['publish', 'recover', 'check'].includes(input.action), 400, 'Invalid request.');
    const repo = input.repo.toLowerCase();
    requireThat(sameName(repo.split('/')[0], auth.login), 403, 'Repository must be yours.');
    const api = github(repo, auth.token);
    const result = input.action !== 'check'
      ? await publish({ ...input, repo }, auth.login, auth.token, api)
      : await check({ ...input, repo }, auth.login, api);
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof Refusal) return res.status(error.status).json({ error: error.message });
    return res.status(502).json({ error: 'Could not verify the request.' });
  }
}
