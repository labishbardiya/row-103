import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const REPO = 'labishbardiya/row-103';
const SONAR = { id: 12526, slug: 'sonarqubecloud', name: 'SonarCloud Code Analysis' };
const ACTIONS = { id: 15368, slug: 'github-actions' };
const SHA = /^[a-f0-9]{40}$/;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const isSha = value => typeof value === 'string' && SHA.test(value);
const exec = promisify(execFile);

function link(value, hosts) {
  if (typeof value !== 'string' || value.length > 1000 || /[^\x21-\x7e]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && hosts.includes(url.host) && !url.username && !url.password) {
      return url.href;
    }
  } catch { /* optional evidence */ }
  return null;
}

function checkReason(run, invalid, sha, mergeSha) {
  if (invalid) return 'invalid-check';
  if (!run) return 'missing';
  if (run.head_sha !== sha && (!mergeSha || run.head_sha !== mergeSha)) return 'stale';
  if (run.status !== 'completed') return 'not-completed';
  if (run.conclusion === 'success') return 'passed';
  if (run.conclusion === 'failure') return 'failed';
  return 'non-success';
}

export function checkEvidence(runs, { kind, sha, mergeSha }) {
  const sonar = kind === 'sonar';
  const app = sonar ? SONAR : ACTIONS;
  const name = sonar ? SONAR.name : kind;
  const trusted = runs.filter(run => run?.app?.id === app.id && run.app.slug === app.slug &&
    run.name === name);
  // Check-run IDs order creations; do not fall back to an older green run.
  const invalid = trusted.some(run => !positiveInt(run.id));
  const run = invalid ? null : trusted.reduce((latest, item) =>
    !latest || item.id > latest.id ? item : latest, null);
  const duplicate = run && trusted.filter(item => item.id === run.id).length > 1;
  const reason = checkReason(run, invalid || duplicate, sha, sonar ? null : mergeSha);
  return {
    ok: reason === 'passed', kind, reason, expectedSha: sha,
    sha: isSha(run?.head_sha) ? run.head_sha : null,
    checkId: run?.id ?? null,
    conclusion: typeof run?.conclusion === 'string' && /^[a-z_]{1,32}$/.test(run.conclusion)
      ? run.conclusion : null,
    checkUrl: link(run?.html_url, ['github.com']),
    analysisUrl: sonar ? link(run?.details_url, ['sonarcloud.io', 'sonarcloud.us']) : null,
  };
}

export function mergeMatches(commit, mergeSha, head, base) {
  return head !== base && commit?.sha === mergeSha && Array.isArray(commit.parents) &&
    commit.parents.length === 2 && commit.parents.some(parent => parent?.sha === head) &&
    commit.parents.some(parent => parent?.sha === base);
}

export function annotationFeedback(annotation) {
  const { path, start_line: line, end_line: end, title, message } = annotation ?? {};
  if (typeof path !== 'string' || !/^[\w./-]{1,240}$/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..') || !positiveInt(line)) return null;
  const rule = [title, message].filter(text => typeof text === 'string').map(text =>
    text.slice(0, 2000).match(/\b([a-z][\w-]{0,29})(?::|%3A)(S\d{1,7})\b/i))
    .find(Boolean);
  // Return structured locations and rule IDs, never raw annotation prose.
  return { file: path, line, endLine: positiveInt(end) && end >= line ? end : line,
    rule: rule ? `${rule[1]}:${rule[2]}` : null };
}

class Block extends Error {
  constructor(reason, nextAction) {
    super(reason);
    this.nextAction = nextAction;
  }
}

const blocked = (reason, nextAction) => ({ ok: false, reason, nextAction, checks: {} });
const apiError = () => new Block('github-api-error', 'Check gh authentication and API availability, then rerun.');

export async function ghApi(path, paginate = false) {
  const { stdout } = await exec('gh', [
    'api', '--hostname', 'github.com', '--method', 'GET',
    '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28',
    ...(paginate ? ['--paginate', '--slurp'] : []), `repos/${REPO}/${path}`,
  ], { shell: false, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, env: {
    ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
  } });
  return JSON.parse(stdout);
}

async function snapshot(api, number) {
  const [pr, main] = await Promise.all([api(`pulls/${number}`), api('git/ref/heads/main')]);
  if (pr?.number !== number || pr.state !== 'open' || pr.base?.ref !== 'main' ||
      pr.base.repo?.full_name !== REPO || pr.head?.repo?.full_name !== REPO) {
    throw new Block('ineligible-pr', 'Use an open same-repository PR targeting main.');
  }
  const head = pr.head.sha;
  const base = main?.object?.sha;
  if (main?.ref !== 'refs/heads/main' || main.object?.type !== 'commit' ||
      !isSha(head) || !isSha(base) || head === base || pr.base.sha !== base) {
    throw new Block('uncertain-heads', 'Wait for GitHub to report current PR and main heads, then rerun.');
  }
  const merge = pr.merge_commit_sha;
  if (merge !== null && !isSha(merge)) throw apiError();
  return { head, base, merge: merge === head ? null : merge };
}

function flattenPages(pages, items) {
  if (!Array.isArray(pages) || pages.length === 0 || pages.some(page => !Array.isArray(items(page)))) {
    throw apiError();
  }
  return pages.flatMap(page => items(page));
}

function readRuns(api, sha) {
  return api(`commits/${sha}/check-runs?filter=all&per_page=100`, true)
    .then(pages => flattenPages(pages, page => page?.check_runs));
}

export async function evaluateGate(number, request) {
  const checks = {};
  const api = async (...args) => {
    try { return await request(...args); } catch { throw apiError(); }
  };
  try {
    const { head, base, merge } = await snapshot(api, number);
    const [headRuns, baseRuns] = await Promise.all([readRuns(api, head), readRuns(api, base)]);
    checks.prSonar = checkEvidence(headRuns, { kind: 'sonar', sha: head });
    checks.mainSonar = checkEvidence(baseRuns, { kind: 'sonar', sha: base });
    checks.mainHarness = checkEvidence(baseRuns, { kind: 'Row 103 harness', sha: base });

    for (const check of [checks.prSonar, checks.mainSonar]) {
      if (check.reason !== 'failed') continue;
      try {
        const pages = await api(`check-runs/${check.checkId}/annotations?per_page=100`, true);
        check.annotations = flattenPages(pages, page => page).map(annotationFeedback).filter(Boolean).slice(0, 20);
      } catch {
        check.annotationsUnavailable = true;
      }
    }

    let mergeRuns = [];
    if (merge) {
      const commit = await api(`git/commits/${merge}`);
      if (!mergeMatches(commit, merge, head, base)) {
        throw new Block('unverified-merge', 'Wait for the PR merge commit to match the current heads, then rerun.');
      }
      // GitHub can expose the same check in both queries. Only accept merge checks from the verified merge.
      mergeRuns = (await readRuns(api, merge)).filter(run => run?.head_sha === merge);
    }
    const mergeIds = new Set(mergeRuns.map(run => run.id));
    checks.prCandidate = checkEvidence([
      ...headRuns.filter(run => !mergeIds.has(run?.id)), ...mergeRuns,
    ], { kind: 'Row 103 candidate', sha: head, mergeSha: merge });

    const current = await snapshot(api, number);
    if (current.head !== head || current.base !== base || current.merge !== merge) {
      throw new Block('heads-changed', 'Rerun against the new PR and main heads.');
    }
    const ok = Object.values(checks).every(check => check.ok);
    const sonarFailed = [checks.prSonar, checks.mainSonar].some(check => check.reason === 'failed');
    if (ok) {
      return { ok, checks, reason: 'passed', nextAction: 'Ready for manual review; no changes made.' };
    }
    const nextAction = sonarFailed
      ? 'Return Sonar findings to Tirion for manual correction, then rerun.'
      : 'Inspect non-passing checks and rerun once current checks succeed.';
    return { ok, checks, reason: 'checks-blocked', nextAction };
  } catch (error) {
    return { ...blocked(error instanceof Block ? error.message : 'gate-error',
      error instanceof Block ? error.nextAction : 'Inspect the local gate and rerun.'), checks };
  }
}

export async function runGate(number, request = ghApi) {
  if (!positiveInt(number)) return blocked('invalid-pr-number', 'Use node gate.mjs <PR-number>.');
  try {
    const { createOmega, defineWorkflow, toolStep } = await import('@future-agi/omega-core/framework');
    const workflow = defineWorkflow({ name: 'Row 103 gate', steps: [toolStep('check', {
      name: 'check_row_103', description: 'Read GitHub check evidence without changing repository state.',
      inputSchema: { type: 'object', properties: {} }, annotations: { readOnly: true },
      execute: () => evaluateGate(number, request),
    })] });
    const result = await createOmega({ autoTracing: false, journal: false }).runWorkflow(workflow, {});
    const check = result.steps.find(step => step.nodeId === 'check');
    if (result.status === 'succeeded' && check?.toolResult?.ok === true &&
        typeof result.output?.ok === 'boolean') {
      return result.output;
    }
  } catch { /* An unavailable workflow cannot pass the gate. */ }
  return blocked('omega-workflow-error', 'Inspect the local Omega workflow setup, then rerun.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  const number = process.argv.length === 3 && /^[1-9]\d*$/.test(arg ?? '') ? Number(arg) : Number.NaN;
  const result = await runGate(number);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
