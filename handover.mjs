import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ghApi, runGate } from './gate.mjs';
import { FIXTURE } from './replay.mjs';
import { bytes, directory, json, safeTask, sha } from './shift-local.mjs';

const REPO = 'labishbardiya/row-103', WEB = `https://github.com/${REPO}`;
const TARGET = 'sample/exporter.mjs', PROJECT = REPO.replace('/', '_');
const VERIFIED = 'local-verification-passed-sonar-required';
const count = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => count(n) && n > 0;
const hex = (s, length) => typeof s === 'string' && s.length === length && /^[a-f0-9]+$/.test(s);
const ids = new Set(FIXTURE.map(row => row.id));
const synthetic = list => Array.isArray(list) && list.length <= ids.size && list.every(id => ids.has(id));
const isoTime = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const summaryKeys = ['ok', 'matrixCases', 'failures', 'controlCases', 'controlPassed'];
const checks = [['mainSonar', 'Main Sonar'], ['mainHarness', 'Main harness'],
  ['prSonar', 'PR Sonar'], ['prCandidate', 'PR candidate']];
const { from } = Buffer;

function load(task) {
  const state = fileURLToPath(new URL('.row103', import.meta.url)), dir = join(state, task);
  directory(state);
  directory(dir);
  return { report: json(join(dir, 'report.json')),
    events: bytes(join(dir, 'events.jsonl')).toString('utf8').replace(/\n$/, '').split('\n').map(line => JSON.parse(line)) };
}

function localReason(task, report, events) {
  const { baseHead, repair, evidence, summary } = report ?? {};
  if (!safeTask(task) || report?.task !== task || !hex(baseHead, 40) ||
      !Array.isArray(events) || !events.every(e => e?.task === task && e.baseHead === baseHead &&
        typeof e.event === 'string' && isoTime(e.timestamp))) return 'Missing local evidence';
  if (report.ok === false || summary?.ok === false) return 'Local probe or shift did not pass';
  if (report.ok !== true || report.decision !== VERIFIED || !hex(repair?.hash, 64) ||
      !synthetic(evidence?.original?.missing) || !positive(evidence.cases) ||
      !positive(evidence.failures) || evidence.failures > evidence.cases ||
      !positive(evidence.noTieControl?.cases) || evidence.noTieControl.cases > evidence.cases ||
      !summary) return 'Missing local evidence';
  if (evidence.noTieControl.ok !== true || summary.ok !== true || summary.failures !== 0 ||
      summary.matrixCases !== evidence.cases || summary.controlPassed !== true ||
      summary.controlCases !== evidence.noTieControl.cases) return 'Local probe or shift did not pass';
  const started = events.findIndex(e => e.event === 'repair_started');
  const completed = events.findIndex(e => e.event === 'repair_completed' && e.repair?.hash === repair.hash);
  const decision = events.findLastIndex(e => e.event === 'decision');
  const verify = events.findLastIndex(e => e.event === 'verify_started');
  if (started < 0 || completed <= started || verify <= completed || decision <= verify ||
      events[verify].hash !== repair.hash || events[decision].ok !== true || events[decision].decision !== VERIFIED ||
      !summaryKeys.every(key => events[decision].summary?.[key] === summary[key]) ||
      events.slice(decision + 1).some(e => ['start', 'resume', 'repair_started'].includes(e.event))) {
    return 'Missing local evidence';
  }
  return null;
}

const heads = gate => [gate?.checks?.mainSonar?.expectedSha, gate?.checks?.prSonar?.expectedSha];
export function decide(task, evidence) {
  const { report, events, gate, remote } = evidence ?? {};
  const local = localReason(task, report, events);
  if (local) return local;
  const [base, head] = heads(gate);
  if (hex(base, 40) && report.baseHead !== base) return 'Stale task base';
  if (gate?.ok !== true) return 'Gate did not pass';
  if (!hex(base, 40) || !hex(head, 40) || base === head || !checks.every(([key]) => {
    const c = gate.checks[key], expected = key.startsWith('main') ? base : head;
    return c?.ok === true && c.reason === 'passed' && c.conclusion === 'success' &&
      c.expectedSha === expected && positive(c.checkId) &&
      (key === 'prCandidate' ? hex(c.sha, 40) : c.sha === expected);
  }) || !remote || remote.base !== base || remote.head !== head) return 'Missing or stale live evidence';
  if (remote.hash !== report.repair.hash) return 'PR exporter hash does not match';
  const diff = remote.diff;
  if (diff?.total_commits !== 1 || diff.base_commit?.sha !== base || diff.merge_base_commit?.sha !== base ||
      !Array.isArray(diff.commits) || diff.commits.length !== 1 || diff.commits[0]?.sha !== head ||
      !Array.isArray(diff.files) || diff.files.length !== 1 ||
      diff.files[0]?.filename !== TARGET || diff.files[0].status !== 'modified') return 'Expected one exporter change in one commit';
  return null;
}

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error',
    credentials: 'omit', cache: 'no-store' });
  if (!response.ok) throw new Error('public lookup failed');
  return response.json();
}
async function github(path, paginate = false) {
  if (!paginate) return ghApi(path);
  return githubPages(path, page => ghApi(`${path}&page=${page}`));
}

export async function githubPages(path, read) {
  const runs = path.includes('/check-runs?');
  const pages = [];
  let total, seen = 0;
  for (let page = 1; page <= 10; page++) {
    const result = await read(page), items = runs ? result?.check_runs : result;
    if (!Array.isArray(items) || items.length > 100) break;
    if (runs) {
      if (page === 1) total = result.total_count;
      if (!count(total) || total !== result.total_count) break;
      seen += items.length;
      if (seen > total) break;
    }
    pages.push(result);
    if (items.length < 100) {
      if (!runs || seen === total) return pages;
      break;
    }
  }
  throw new Error('incomplete public check evidence');
}

export async function remoteEvidence(number, [base, head], candidateSha, api = github) {
  // Contents can dereference symlinks. Resolve a regular file in the immutable PR tree instead.
  const [commit, diff] = await Promise.all([api(`git/commits/${head}`), api(`compare/${base}...${head}`)]);
  const treeSha = commit?.tree?.sha;
  if (commit?.sha !== head || !hex(treeSha, 40)) return;
  const tree = await api(`git/trees/${treeSha}?recursive=1`);
  if (tree?.sha !== treeSha || tree.truncated !== false || !Array.isArray(tree.tree)) return;
  const entries = tree.tree.filter(entry => entry?.path === TARGET);
  const [entry] = entries;
  if (entries.length !== 1 || entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) ||
      !hex(entry.sha, 40) || !count(entry.size)) return;
  const blob = await api(`git/blobs/${entry.sha}`);
  if (blob?.sha !== entry.sha || blob.size !== entry.size || blob.encoding !== 'base64' || typeof blob.content !== 'string') return;
  const encoded = blob.content.replaceAll('\n', ''), data = from(encoded, 'base64');
  if (data.length !== blob.size || data.toString('base64') !== encoded) return;
  const [pr, main] = await Promise.all([api(`pulls/${number}`), api('git/ref/heads/main')]);
  if (pr?.number === number && pr.state === 'open' && pr.base?.ref === 'main' && pr.base.sha === base &&
      pr.base.repo?.full_name === REPO && pr.head?.repo?.full_name === REPO && pr.head.sha === head &&
      (candidateSha === head || pr.merge_commit_sha === candidateSha) &&
      main?.ref === 'refs/heads/main' && main.object?.type === 'commit' && main.object.sha === base) {
    return { base, head, hash: sha(data), diff };
  }
}

const severities = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];
const files = new Set([TARGET, 'gate.mjs', 'handover.mjs', 'replay.mjs', 'shift.mjs', 'shift-local.mjs',
  ...['gate', 'handover', 'replay', 'shift'].map(name => `test/${name}.test.mjs`)]);
export function sonarHints(data) {
  if (!Array.isArray(data?.issues)) return [];
  return data.issues.flatMap(issue => {
    const { rule, component, line, severity } = issue ?? {};
    const prefix = `${PROJECT}:`, file = typeof component === 'string' && component.startsWith(prefix) && component.slice(prefix.length);
    return files.has(file) && typeof rule === 'string' && /^javascript:S[1-9]\d{2,5}$/.test(rule) &&
      positive(line) && severities.includes(severity) ? [{ rule, file, line, severity }] : [];
  }).sort((a, b) => severities.indexOf(a.severity) - severities.indexOf(b.severity)).slice(0, 5);
}

const show = n => count(n) ? n : '—';
const control = (ok, n) => `${ok === true ? 'pass' : ok === false ? 'fail' : 'unknown'} (${show(n)} cases)`;
export function markdown(number, { report, events, gate } = {}, reason, hints = [], generatedAt) {
  const [base, head] = heads(gate), { evidence: e, summary: s } = report ?? {};
  const task = report?.task;
  const decisionTime = localReason(task, report, events) === null
    ? events.findLast(event => event.event === 'decision').timestamp : '—';
  const tally = name => show(Array.isArray(events) ? events.filter(event => event?.event === name).length : undefined);
  const shaCell = value => hex(value, 40) ? `\`${value}\`` : '—';
  const missing = e?.original?.missing;
  return ['# Row 103 morning review', '', `**Status:** ${reason === null ? 'Verified for human review' : `Blocked — ${reason || 'Missing evidence'}`}`,
    `**Generated (UTC):** ${isoTime(generatedAt) ? generatedAt : '—'}`,
    `**Recorded local verification (UTC):** ${decisionTime}`, '',
    '| Gate snapshot ref | SHA |', '| --- | --- |', `| [main](${WEB}/tree/main) | ${shaCell(base)} |`,
    `| ${positive(number) ? `[PR #${number}](${WEB}/pull/${number})` : 'PR'} | ${shaCell(head)} |`, '',
    '| Check | Result | Checked SHA |', '| --- | --- | --- |', ...checks.map(([key, label]) => {
      const c = gate?.checks?.[key], link = hex(c?.sha, 40) && positive(c.checkId) && `${WEB}/commit/${c.sha}/checks?check_run_id=${c.checkId}`;
      return `| ${link ? `[${label}](${link})` : label} | ${c?.ok === true ? 'pass' : c?.ok === false ? 'not passing' : 'unknown'} | ${shaCell(c?.sha)} |`;
    }), '', `- Missing synthetic IDs before repair: ${synthetic(missing) ? missing.join(', ') || 'none' : 'unknown'}.`,
    `- Matrix before → after: ${show(e?.cases)} → ${show(s?.matrixCases)} cases; ${show(e?.failures)} → ${show(s?.failures)} failures.`,
    `- No-tie control before → after: ${control(e?.noTieControl?.ok, e?.noTieControl?.cases)} → ${control(s?.controlPassed, s?.controlCases)}.`,
    `- Repair starts / completions / reuses: ${tally('repair_started')} / ${tally('repair_completed')} / ${tally('repair_reused')}; verify attempts: ${tally('verify_started')}; resumes: ${tally('resume')}.`,
    ...hints.flatMap(({ scope, rows }) => ['', `### Tirion handoff — ${scope} Sonar`,
      'Current open issues are triage hints, not evidence for the checked revision.',
      ...(rows.length ? ['| Severity | Rule | File | Line |', '| --- | --- | --- | --- |',
        ...rows.map(r => `| ${r.severity} | ${r.rule} | ${r.file} | ${r.line} |`)] : ['No safe issue details available.'])]),
    '', `**Pending:** ${hints.length ? 'Triage Sonar findings and rerun.' : reason ? 'Resolve the blocker and rerun.' : 'Review the change and decide manually.'} No merge performed.`].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [task, arg] = process.argv.slice(2), number = /^[1-9]\d*$/.test(arg ?? '') ? Number(arg) : Number.NaN;
  let evidence = {}, reason = 'Use node handover.mjs <task-id> <PR-number>', hints = [];
  if (process.argv.length === 4 && safeTask(task) && positive(number)) {
    try { evidence = load(task); } catch { /* local evidence is unavailable */ }
    try {
      evidence.gate = await runGate(number, github);
      const [base, head] = heads(evidence.gate);
      if (evidence.gate.ok === true && hex(base, 40) && hex(head, 40) && evidence.report?.baseHead === base) {
        evidence.remote = await remoteEvidence(number, [base, head], evidence.gate.checks.prCandidate?.sha);
      }
    } catch { /* unavailable evidence cannot pass */ }
    reason = decide(task, evidence);
    hints = await Promise.all(['main', 'pr'].filter(ref => evidence.gate?.checks?.[`${ref}Sonar`]?.reason === 'failed')
      .map(async ref => ({ scope: ref === 'main' ? 'Main' : 'PR', rows: await get(
        `https://sonarcloud.io/api/issues/search?componentKeys=${PROJECT}&resolved=false&ps=100${ref === 'pr' ? `&pullRequest=${number}` : ''}`
      ).then(sonarHints).catch(() => []) })));
  }
  console.log(markdown(number, evidence, reason, hints, new Date().toISOString()));
  process.exitCode = reason === null ? 0 : 1;
}
