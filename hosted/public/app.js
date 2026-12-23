import {consumeScan} from './scan-stream.js';
const $ = id => document.getElementById(id);
const presets = {
  leverage: ['labishbardiya/LeverageAI', 'src/lib/db/postgres.ts'],
  sample: ['labishbardiya/row-103', 'sample/exporter.mjs'],
};
const pollInterval = 12_000;
const pollLimit = 5 * 60_000;
const repairLabels = {
  verified: 'Verified live Tirion repair · Tirion authored the ORDER BY edit and an independent static rule reproduced it. This is not a SonarCloud check.',
  rejected: 'Deterministic preview · The live Tirion edit did not pass independent verification.',
  unavailable: 'Deterministic preview · Live Tirion repair was unavailable.',
  unsupported: 'Deterministic preview · This source is not eligible for live Tirion repair.',
  'rate-limited': 'Deterministic preview · The public LeverageAI example allows one live repair per minute per function instance.',
  preview: 'Deterministic preview · No verified live Tirion repair was used.',
};
const repairGuidance = 'The pinned LeverageAI example is read-only and allows one live Tirion repair per minute per function instance. Other targets require a signed-in repository owner. Live repair requires eligible simple SQL that orders only by a timestamp and needs a single ORDER BY tie-breaker edit.';
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
let snapshot = null;
let draft = null;
let scanning = false;
let publishing = false;
let signingOut = false;
let signedOut = false;
let login = '';
let recovering = false;
let recoveryIntent = null;
let recoveryTimer = null;
const intentKey = 'row103.publish-intent.v1';
const intentTTL = 30 * 60_000;

function clearIntent() {
  clearTimeout(recoveryTimer);
  recoveryTimer = null;
  recoveryIntent = null;
  try { sessionStorage.removeItem(intentKey); } catch { /* Storage may be unavailable. */ }
  $('recovery').hidden = true;
}

function offerRecovery() {
  if (!login) return;
  try {
    const saved = JSON.parse(sessionStorage.getItem(intentKey));
    if (!saved) return;
    const body = saved.body;
    if (saved.login !== login.toLowerCase() || !Number.isFinite(saved.expires) ||
        saved.expires <= Date.now() || saved.expires > Date.now() + intentTTL ||
        !body || !['repo', 'path', 'base', 'original', 'proposed', 'proof'].every(key => typeof body[key] === 'string') ||
        !isSha(body.base) || !body.proof.trim()) { clearIntent(); return; }
    recoveryIntent = saved;
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(clearIntent, saved.expires - Date.now());
    show('recovery-note', `An approved publish attempt for ${body.repo} · ${body.path} can be checked for an existing draft.`);
    $('recovery').hidden = false;
  } catch { clearIntent(); }
}

function publishEligible(result) {
  return result?.canPublish === true && typeof result.proof === 'string' && Boolean(result.proof.trim()) &&
    result.repairStatus === 'verified' && result.challenge?.ok === true && result.schemaStatus !== 'unsafe';
}

function show(id, value, visible = true) {
  const node = $(id);
  node.textContent = value;
  node.hidden = !visible;
}

function githubURL(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.origin === 'https://github.com' && !url.username && !url.password) return url.href;
  } catch {
    return null;
  }
  return null;
}

function setLink(id, href, label) {
  const node = $(id);
  if (href) node.href = href;
  else node.removeAttribute('href');
  if (label !== undefined) node.textContent = label;
  return Boolean(href);
}

function post(body, signal) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal };
}

async function json(response, fallback) {
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.error) {
    const error = new Error(typeof data?.error === 'string' ? data.error : fallback);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function loadAuth() {
  try {
    const auth = await json(await fetch('/api/auth?action=me', { cache: 'no-store' }), 'Could not check sign-in.');
    const configured = auth.configured === true;
    login = configured && typeof auth.login === 'string' ? auth.login : '';
    signedOut = !login;
    if (login) offerRecovery();
    else clearIntent();
    show('auth-state', !configured ? 'Public preview · sign-in unavailable' : login ? `Signed in as @${login}` : 'Public scans available');
    $('sign-in').hidden = !configured || Boolean(login);
    $('sign-out').hidden = !login;
    $('install').hidden = !setLink('install', githubURL(auth.installUrl));
  } catch {
    login = '';
    signedOut = true;
    show('auth-state', 'Sign-in status unavailable · public scans still open');
    $('sign-in').hidden = true;
    $('sign-out').hidden = true;
    $('install').hidden = true;
  }
  syncControls();
}

$('sign-out').addEventListener('click', async () => {
  if (publishing || recovering || signingOut) return;
  signingOut = true;
  clearIntent();
  if (draft) { clearTimeout(draft.timer); draft.auto = false; }
  syncControls();
  try {
    const response = await fetch('/api/auth?action=logout', { method: 'POST' });
    if (!response.ok) throw new Error('Could not sign out.');
    signedOut = true;
    $('confirmed').checked = false;
    await loadAuth();
  } catch {
    show('auth-state', 'Could not sign out. Try again.');
  } finally {
    signingOut = false;
    syncControls();
  }
});

function syncPresets() {
  const params = new URLSearchParams({repo:$('repo').value, path:$('path').value});
  $('telegram-link').href = '/telegram.html?' + params;
  $('review-source').hidden = true;
  for (const [id, [repo, path]] of Object.entries(presets)) {
    $(id).setAttribute('aria-pressed', String($('repo').value === repo && $('path').value === path));
  }
}

function syncControls() {
  const pinned = Boolean(snapshot);
  const eligible = publishEligible(snapshot) && Boolean(login) && !signedOut && !draft;
  const compactTarget = scanning || recovering || pinned;
  $('target-fields').disabled = compactTarget;
  $('target-fields').hidden = compactTarget;
  $('active-target').hidden = !compactTarget;
  $('scan-submit').disabled = compactTarget;
  $('scan-submit').hidden = compactTarget;
  $('change-target').hidden = !pinned;
  $('change-target').disabled = publishing || recovering;
  $('recover').disabled = recovering || publishing || signingOut;
  $('recheck').disabled = !draft || draft.checking || signingOut || signedOut;
  $('target-note').hidden = !pinned;
  $('sign-out').disabled = publishing || recovering || signingOut;
  $('publish-form').hidden = !eligible;
  $('publish-unavailable').hidden = eligible || Boolean(draft);
  $('check-existing-draft').disabled = !eligible || publishing || recovering || signingOut;
  $('check-existing-draft').textContent = recovering ? 'Checking for existing draft…' : 'Check for existing draft';
  $('confirmed').disabled = publishing || recovering || signingOut;
  $('publish').disabled = !eligible || publishing || recovering || signingOut || !$('confirmed').checked;
  $('publish').textContent = publishing ? 'Creating draft…' : 'Create GitHub draft PR';
}

for (const [id, [repo, path]] of Object.entries(presets)) {
  $(id).addEventListener('click', () => {
    clearIntent();
    $('repo').value = repo;
    $('path').value = path;
    $('path').setCustomValidity('');
    syncPresets();
  });
}
$('scan-form').addEventListener('input', () => {
  clearIntent();
  $('path').setCustomValidity('');
  syncPresets();
});
$('confirmed').addEventListener('change', syncControls);

function setScanState(label, state) {
  show('scan-state', label);
  $('scan-state').dataset.state = state;
}

function addEvent(message) {
  const trail = $('events');
  const follow = trail.hidden || trail.scrollHeight - trail.scrollTop - trail.clientHeight < 12;
  const item = document.createElement('li');
  item.textContent = message;
  trail.hidden = false;
  trail.append(item);
  if (follow) trail.scrollTop = trail.scrollHeight;
}

function diffRange(label, side, lines, start, end) {
  const range = document.createElement('div');
  range.className = `diff-range ${side}`;
  const heading = document.createElement('h4');
  const location = end === start ? 'no lines in range'
    : end === start + 1 ? `line ${end}` : `lines ${start + 1}–${end}`;
  heading.textContent = `${label} · ${location}`;
  range.append(heading);
  for (let index = start; index < end; index++) {
    const line = lines[index];
    const row = document.createElement('div');
    row.className = 'diff-line';
    const number = document.createElement('span');
    number.textContent = String(index + 1);
    const code = document.createElement('code');
    code.textContent = line.replace(/\r?\n$/, '');
    row.append(number, code);
    if (!line.endsWith('\n') || line.endsWith('\r\n')) {
      const ending = document.createElement('span');
      ending.className = 'diff-ending';
      ending.textContent = line.endsWith('\n') ? 'CRLF' : 'No newline at end of file';
      row.append(ending);
    }
    range.append(row);
  }
  return range;
}

function splitLines(source) {
  // Keep line endings for comparison; a final newline is not an extra blank line.
  const lines = [];
  let offset = 0;
  let newline = source.indexOf('\n', offset);
  while (newline !== -1) {
    lines.push(source.slice(offset, newline + 1));
    offset = newline + 1;
    newline = source.indexOf('\n', offset);
  }
  if (offset < source.length) lines.push(source.slice(offset));
  return lines;
}

function renderDiff(original, proposed) {
  const diff = $('source-diff');
  if (original === proposed) {
    diff.textContent = 'Original and proposed source are identical.';
    return;
  }

  const before = splitLines(original);
  const after = splitLines(proposed);
  let start = 0;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (start < beforeEnd && start < afterEnd && before[start] === after[start]) start++;
  while (beforeEnd > start && afterEnd > start && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  diff.replaceChildren(
    diffRange('− Original', 'diff-original', before, start, beforeEnd),
    diffRange('+ Proposed', 'diff-proposed', after, start, afterEnd),
  );
}

function renderResult(result) {
  $('scan-details').hidden = false;
  const file = result.path.split('/').map(encodeURIComponent).join('/');
  const repo = `https://github.com/${result.repo.split('/').map(encodeURIComponent).join('/')}`;
  const permalink = `${repo}/blob/${result.base}/${file}`;
  setLink('repo-link', repo, result.repo);
  setLink('file-link', permalink, result.path);
  setLink('commit-link', `${repo}/commit/${result.base}`);
  show('base', result.base);
  show('branch', result.publicExample === true ? 'Pinned example (independent of branch head)' : result.branch || 'Not reported');
  show('kind', result.kind, Boolean(result.kind));
  const reportedFindings = Array.isArray(result.findings) ? result.findings : [];
  const first = reportedFindings[0];
  const location = Number.isSafeInteger(first?.line) && first.line > 0 ? `Line ${first.line} · ` : '';
  const description = typeof first?.message === 'string' ? first.message.split(/(?<=[.!?])\s|\n/)[0] : 'Review the reported pattern below.';
  show('summary', first
    ? `${reportedFindings.length} detected finding${reportedFindings.length === 1 ? '' : 's'}. ${location}${description}`
    : result.summary);
  show('static-summary', result.summary ?? 'No static estimate reported.');
  $('scan-details').open = false;
  show('worker', result.worker ?? '');
  $('worker-row').hidden = !result.worker;
  const hasProposal = typeof result.original === 'string' && typeof result.proposed === 'string';
  const challenge = result.challenge;
  const counts = challenge || result;
  const modeled = Number.isSafeInteger(counts.cases) && counts.cases > 0 &&
    [counts.before, counts.after].every(n => Number.isSafeInteger(n) && n >= 0 && n <= counts.cases);
  show('schema-status', result.schemaStatus === 'verified'
    ? 'Tie-break ID: verified unique and non-null in the inspected schema.'
    : result.schemaStatus === 'unsafe' ? 'Tie-break ID: unsafe according to the inspected schema. Publishing blocked.'
      : 'Tie-break ID: inferred, not schema-verified. Human confirmation of uniqueness and non-nullability is required.',
    hasProposal || ['verified', 'unsafe'].includes(result.schemaStatus));
  show('challenge-status', challenge?.ok === true ? 'Synthetic SQLite challenge passed (not the target app).'
    : `Synthetic SQLite challenge not passed. ${typeof challenge?.reason === 'string' ? challenge.reason : 'No passing evidence reported.'}`, hasProposal || challenge != null);
  const example = challenge?.example;
  const ids = value => Array.isArray(value) ? value.join(', ') : 'not reported';
  show('challenge-example', typeof example === 'string' ? example : example
    ? `LIMIT ${example.limit} · position ${example.offset} (zero-based) · got ${ids(example.before)} · expected ${ids(example.expected)} · repaired ${ids(example.after)}`
    : '', Boolean(example));
  const impact = result.impact;
  const sampled = Number.isSafeInteger(impact?.checked) && impact.checked >= 0 &&
    Number.isSafeInteger(impact?.affected) && impact.affected >= 0 && impact.affected <= impact.checked;
  show('impact-status', sampled
    ? `Pattern in ${impact.affected}/${impact.checked} sampled revisions.${isSha(impact.oldestMatch) ? ` Oldest match ${impact.oldestMatch.slice(0, 7)}.` : ''}${impact.limited === false ? '' : ' Limited sample.'} Actual row loss unknown.`
    : 'Historical sampling unavailable. Actual row loss unknown.');
  if (modeled) {
    const format = new Intl.NumberFormat();
    for (const key of ['before', 'after']) show(key, `${format.format(counts[key])} / ${format.format(counts.cases)}`);
  }
  const repairStatus = typeof result.repairStatus === 'string' && Object.hasOwn(repairLabels, result.repairStatus)
    ? result.repairStatus : 'preview';
  show('repair-status', repairLabels[repairStatus]);
  const repairModel = typeof result.repairModel === 'string' ? result.repairModel.trim() : '';
  show('repair-model', repairModel);
  $('repair-model-row').hidden = !repairModel;
  show('repair-guidance', repairGuidance, repairStatus !== 'verified');
  show('after-label', 'With proposal');
  $('metrics').hidden = !modeled;
  show('scope', modeled
    ? challenge ? 'Failures / synthetic SQLite cases. Not app execution or production rows.'
      : 'Failures / generic modeled cases. Not app execution or production rows.'
    : 'No case counts available. App code and live data were not tested.');
  show('verdict', hasProposal ? result.publicExample && challenge?.ok && repairStatus === 'verified'
    ? 'Read-only example · synthetic checks passed'
    : publishEligible(result) ? 'Verified proposal · human review required' : 'Preview only · publishing blocked'
    : reportedFindings.length ? 'Findings reported · no proposal' : 'No findings reported');
  const findings = reportedFindings.map(finding => {
    const item = document.createElement('li');
    if (Number.isSafeInteger(finding.line) && finding.line > 0) {
      const link = document.createElement('a');
      link.href = `${permalink}#L${finding.line}`;
      link.textContent = `Line ${finding.line}`;
      item.append(link, ': ');
    }
    item.append(finding.message);
    return item;
  });
  if (!findings.length) {
    const item = document.createElement('li');
    item.textContent = 'No findings reported for this file.';
    findings.push(item);
  }
  $('findings').replaceChildren(...findings);
  $('result').hidden = false;
  if (hasProposal) {
    show('original', result.original);
    show('proposed', result.proposed);
    renderDiff(result.original, result.proposed);
    const reviewInstructions = 'Compare the original and proposed line ranges below. They may include unchanged lines. Verify the tie order and ID against your schema.';
    show('review-note', reviewInstructions);
    $('review').hidden = false;
  }
  return hasProposal;
}

function resetEvidence() {
  if (draft) clearTimeout(draft.timer);
  draft = null;
  snapshot = null;
  $('events').replaceChildren();
  for (const id of ['events', 'scan-error', 'result', 'review', 'draft', 'publish-error', 'draft-lookup-status', 'metrics', 'scope']) $(id).hidden = true;
  $('scan-details').hidden = true;
  show('kind', '', false);
  for (const id of ['source-diff', 'original', 'proposed', 'before', 'after', 'static-summary']) $(id).textContent = '';
  $('source-diff').scrollTop = 0;
  $('source-details').open = false;
  $('scan-details').open = false;
  $('confirmed').checked = false;
}

$('change-target').addEventListener('click', () => {
  if (publishing || recovering) return;
  clearIntent();
  resetEvidence();
  $('idle').hidden = false;
  $('scan-output').hidden = true;
  $('workspace').classList.remove('has-scan');
  setScanState('Ready', 'ready');
  syncControls();
  $('repo').focus();
});

$('scan-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (scanning || recovering || snapshot) return;
  clearIntent();
  const repo = $('repo').value.trim();
  const path = $('path').value.trim();
  if (!/\.(?:js|cjs|mjs|ts|tsx|py|sql)$/.test(path) || path.includes('..') ||
      !path.split('/').every(part => /^[\w][\w.-]*$/.test(part))) {
    $('path').setCustomValidity('Enter a relative file path with a supported extension.');
    $('path').reportValidity();
    return;
  }
  resetEvidence();
  scanning = true;
  show('active-repo', repo);
  show('active-path', path);
  $('idle').hidden = true;
  $('scan-output').hidden = false;
  $('workspace').classList.add('has-scan');
  setScanState('Scanning', 'running');
  $('evidence-title').focus();
  syncControls();
  try {
    const result = await consumeScan(await fetch('/api/run', post({ repo, path })), addEvent);
    if (result.repo?.toLowerCase() !== repo.toLowerCase() || result.path !== path || !isSha(result.base)) {
      throw new Error('The scan response did not match the requested target.');
    }
    if (renderResult(result)) {
      const { base, original, proposed, canPublish, proof, repairStatus, challenge, schemaStatus } = result;
      snapshot = Object.freeze({ repo: result.repo, path, base, original, proposed, canPublish, proof, repairStatus, challenge, schemaStatus });
    }
    setScanState('Complete', 'complete');
  } catch (error) {
    setScanState('Scan failed', 'failed');
    show('scan-error', error.message || 'Could not complete the scan.');
  } finally {
    scanning = false;
    syncControls();
  }
});

async function draftRequest(body, signal) {
  return json(await fetch('/api/draft', post(body, signal)), 'GitHub did not return draft evidence.');
}

async function checkDraft(entry) {
  if (!entry || entry !== draft || entry.checking || signingOut || signedOut || !login) return;
  clearTimeout(entry.timer);
  const started = performance.now();
  entry.checking = true;
  $('recheck').disabled = true;
  show('check-state', 'Checking SonarCloud for this draft commit…');
  $('check-issues').replaceChildren();
  $('check-issues').hidden = true;
  let message;
  try {
    const { status, checkUrl, issues } = await draftRequest({ action: 'check', repo: entry.repo, number: entry.number, sha: entry.sha },
      AbortSignal.timeout(30_000));
    if (entry !== draft || signingOut || signedOut || !login) return;
    const labels = {
      pass: 'Passed · SonarCloud passed on this draft commit.',
      pending: 'Pending · Waiting for SonarCloud on this draft commit.',
      blocked: 'Blocked · A passing SonarCloud result could not be verified for this draft commit.',
    };
    if (!Object.hasOwn(labels, status)) throw new Error('Unexpected check status.');
    message = labels[status];
    if (status === 'blocked' && Array.isArray(issues)) {
      const clean = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 300) : '';
      const rows = issues.slice(0, 50).map(issue => {
        const item = document.createElement('li');
        const line = issue?.line ?? issue?.textRange?.startLine;
        item.textContent = [clean(issue?.rule), clean(issue?.component || issue?.path || issue?.file),
          Number.isSafeInteger(line) && line > 0 ? `line ${line}` : '', clean(issue?.message)].filter(Boolean).join(' · ') || 'Sonar issue (details unavailable)';
        return item;
      });
      $('check-issues').replaceChildren(...rows);
      $('check-issues').hidden = !rows.length;
    }
    if (status !== 'pending') entry.auto = false;
    $('check-link').hidden = !setLink('check-link', githubURL(checkUrl));
  } catch (error) {
    if (entry !== draft) return;
    $('check-link').hidden = true;
    message = `Could not check the draft. ${error.message || 'Try again.'}`;
  } finally {
    entry.checking = false;
    if (entry === draft) syncControls();
  }
  if (entry.auto) {
    const next = started + pollInterval;
    if (next < entry.deadline) {
      entry.timer = setTimeout(() => {
        if (entry !== draft) return;
        if (performance.now() < entry.deadline) void checkDraft(entry);
        else {
          entry.auto = false;
          show('check-state', `${message} Automatic checks stopped; you can recheck manually.`);
        }
      }, Math.max(0, next - performance.now()));
    } else {
      entry.auto = false;
      message += ' Automatic checks stopped; you can recheck manually.';
    }
  }
  show('check-state', message);
}

$('publish-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (publishing || recovering || signingOut || signedOut || !login || draft || !publishEligible(snapshot) || !$('confirmed').checked) return;
  const { repo, path, base, original, proposed, proof } = snapshot;
  const body = { repo, path, base, original, proposed, proof };
  publishing = true;
  $('publish-error').hidden = true;
  syncControls();
  try {
    // Store only the exact approved request, never authentication credentials.
    const saved = { login: login.toLowerCase(), expires: Date.now() + intentTTL, body };
    try { sessionStorage.setItem(intentKey, JSON.stringify(saved)); }
    catch { throw new Error('Session recovery storage is unavailable; no publish request was sent.'); }
    offerRecovery();
    const { pr } = await draftRequest({ action: 'publish', ...body }, AbortSignal.timeout(60_000));
    restoreDraft(repo, pr);
  } catch (error) {
    offerRecovery();
    show('publish-error', `${error.message || 'Could not confirm draft creation.'} ${error.status === 404 ? 'Rescan and review before retrying publication.' : 'Use the read-only recovery lookup before retrying publication.'}`);
  } finally {
    publishing = false;
    syncControls();
    if (draft) $('pr-link').focus();
  }
});

function restoreDraft(repo, pr) {
  const url = githubURL(pr?.url);
  const expected = `/${repo}/pull/${pr?.number}`.toLowerCase();
  if (!url || new URL(url).pathname.toLowerCase() !== expected ||
      !Number.isSafeInteger(pr.number) || pr.number <= 0 || !isSha(pr.sha)) {
    throw new Error('The server did not return a valid draft reference.');
  }
  if (draft) clearTimeout(draft.timer);
  draft = { repo, number: pr.number, sha: pr.sha, auto: true, deadline: performance.now() + pollLimit };
  $('recovery').hidden = true;
  $('publish-error').hidden = true;
  $('scan-error').hidden = true;
  setLink('pr-link', url, `Draft PR #${pr.number}`);
  show('draft-sha', pr.sha);
  $('check-link').hidden = true;
  for (const id of ['scan-output', 'result', 'review', 'draft']) $(id).hidden = false;
  $('workspace').classList.add('has-scan');
  void checkDraft(draft);
}

$('check-existing-draft').addEventListener('click', async () => {
  if (recovering || publishing || signingOut || signedOut || !login || draft || !publishEligible(snapshot)) return;
  const reviewed = snapshot;
  const account = login;
  const { repo, path, base, original, proposed, proof } = reviewed;
  const current = () => snapshot === reviewed && login === account && !signedOut && !signingOut;
  recovering = true;
  show('draft-lookup-status', 'Checking for an existing draft of this exact change. Nothing will be written or approved.');
  syncControls();
  try {
    const { pr } = await draftRequest({ action: 'recover', repo, path, base, original, proposed, proof }, AbortSignal.timeout(30_000));
    if (!current()) return;
    if (!pr) {
      show('draft-lookup-status', 'No matching draft found. Nothing was written or approved. You can continue reviewing this scan.');
      return;
    }
    restoreDraft(repo, pr);
    show('draft-lookup-status', 'Existing draft found. Nothing was written or approved.');
  } catch (error) {
    if (!current()) return;
    show('draft-lookup-status', error.status === 404
      ? 'No matching draft found. Nothing was written or approved. You can continue reviewing this scan.'
      : `${error.message || 'Could not check for an existing draft.'} Nothing was written or approved. You can retry this read-only lookup.`);
  } finally {
    recovering = false;
    syncControls();
  }
});

$('recover').addEventListener('click', async () => {
  if (recovering || publishing || signingOut || !login || !recoveryIntent) return;
  const saved = recoveryIntent;
  if (saved.login !== login.toLowerCase() || saved.expires <= Date.now()) { clearIntent(); return; }
  const { repo, path, base, original, proposed, proof } = saved.body;
  resetEvidence();
  recovering = true;
  show('active-repo', repo);
  show('active-path', path);
  $('idle').hidden = true;
  syncControls();
  try {
    // Recovery is an explicit read-only lookup, never a fallback publish.
    const { pr } = await draftRequest({ action: 'recover', repo, path, base, original, proposed, proof }, AbortSignal.timeout(30_000));
    if (saved !== recoveryIntent || saved.login !== login.toLowerCase()) return;
    if (!pr) { show('recovery-note', 'No existing draft found. Nothing was written. Rescan and review before retrying publication.'); return; }
    snapshot = Object.freeze({ repo, path, base, original, proposed, proof, canPublish: false });
    show('active-repo', repo);
    show('active-path', path);
    show('verdict', 'Recovered draft · inspect the exact diff and Sonar recheck');
    show('summary', `${repo} · ${path} · ${base}`);
    show('repair-status', 'Recovered approved publish intent, not a fresh scan. No GitHub write was performed.');
    for (const id of ['schema-status', 'challenge-status', 'challenge-example', 'impact-status', 'scan-details', 'worker-row', 'repair-model-row', 'repair-guidance']) $(id).hidden = true;
    show('original', original);
    show('proposed', proposed);
    renderDiff(original, proposed);
    show('review-note', 'Recovered exact approved file change. Review the PR and its current Sonar result before proceeding.');
    restoreDraft(repo, pr);
    setScanState('Draft recovered', 'complete');
  } catch (error) {
    show('recovery-note', `${error.message || 'Could not recover the draft.'} Nothing was written. ${error.status === 404 ? 'Rescan and review before retrying publication.' : 'You can retry this read-only lookup.'}`);
  } finally {
    recovering = false;
    syncControls();
  }
});

$('recheck').addEventListener('click', () => void checkDraft(draft));
void loadAuth();

// The replay is local and independent of target source and scan responses.
const replaySize = 429;
const replayForm = $('replay-form');
const recordsGrid = $('record-grid');
const cells = Array.from({ length: replaySize }, () => document.createElement('span'));
recordsGrid.append(...cells);

function replayPages({ ties, timeOrder, idOrder, pageSize, repaired }) {
  const timeSign = timeOrder === 'asc' ? 1 : -1;
  const idSign = idOrder === 'asc' ? 1 : -1;
  const tieSize = ties === 'one' ? replaySize : ties === 'groups' ? 17 : 1;
  const records = Array.from({ length: replaySize }, (_, index) => ({
    id: index + 1, timestamp: 1 + Math.floor(index / tieSize),
  })).sort((a, b) => timeSign * (a.timestamp - b.timestamp) || idSign * (a.id - b.id));

  // Original advances strictly by timestamp. Repaired advances by the full
  // tuple, comparing each key in the direction used by ORDER BY.
  const pages = [];
  let cursor = null;
  for (;;) {
    const eligible = cursor ? records.filter(record => {
      const timeCompare = timeSign * (record.timestamp - cursor.timestamp);
      return timeCompare > 0 || (repaired && timeCompare === 0 && idSign * (record.id - cursor.id) > 0);
    }) : records;
    const rows = eligible.slice(0, pageSize);
    if (rows.length === 0) break;
    cursor = rows.length === pageSize ? rows.at(-1) : null;
    pages.push({ rows, cursor });
    if (!cursor) break;
  }
  return { records, pages };
}

// The deliberately limited repair handles ties in ascending order only.
function handlesTies(mode, idOrder) {
  return mode === 'repaired' || (mode === 'partial' && idOrder === 'asc');
}

function renderChallenge(options, mode, idOrder) {
  const results = ['asc', 'desc'].map(direction => {
    const { records, pages } = replayPages({
      ...options, idOrder: direction, repaired: handlesTies(mode, direction),
    });
    const actual = pages.flatMap(page => page.rows);
    const match = actual.length === records.length && records.every((row, i) => row.id === actual[i].id);
    return { match, count: actual.length };
  });
  const verdict = results.every(result => result.match) ? 'Both orders pass' : 'Rejected';
  const counts = results.map(result => result.count + '/' + replaySize);
  show('challenge-result', verdict + ' · Ascending ' + counts[0] + ' · Descending ' + counts[1] +
    (mode === 'partial' ? '. This example only breaks ties when IDs increase.' : '.'));
  show('reverse-ids', idOrder === 'asc' ? 'Try descending IDs' : 'Try ascending IDs');
}

$('reverse-ids').addEventListener('click', () => {
  const order = $('id-order');
  order.value = order.value === 'asc' ? 'desc' : 'asc';
  renderReplay();
});

function renderReplay() {
  const settings = new FormData(replayForm);
  const mode = settings.get('cursor');
  const timeOrder = settings.get('timeOrder');
  const idOrder = settings.get('idOrder');
  const options = { ties: settings.get('ties'), timeOrder, pageSize: Number(settings.get('pageSize')) };
  const repaired = handlesTies(mode, idOrder);
  const { records, pages } = replayPages({ ...options, idOrder, repaired });
  renderChallenge(options, mode, idOrder);
  const returned = new Set(pages.flatMap(({ rows }) => rows.map(record => record.id)));
  records.forEach(({ id, timestamp }, index) => {
    const cell = cells[index];
    const present = returned.has(id);
    cell.classList.toggle('is-returned', present);
    cell.title = `Record ${id} · timestamp ${timestamp} · ${present ? 'returned' : 'missing'}`;
  });
  show('returned-count', String(returned.size));
  show('missing-count', String(replaySize - returned.size));
  const order = `ORDER BY timestamp ${timeOrder.toUpperCase()}, id ${idOrder.toUpperCase()}`;
  const timeTest = `timestamp ${timeOrder === 'asc' ? '>' : '<'} t`;
  const idTest = `id ${idOrder === 'asc' ? '>' : '<'} i`;
  show('cursor-rule', `${order} · Resume: ${repaired ? `${timeTest} OR (timestamp = t AND ${idTest})` : timeTest}`);
  const trace = pages.map(({ rows, cursor }, index) => {
    const page = document.createElement('li');
    const boundary = cursor ? `t=${cursor.timestamp}${repaired ? `, i=${cursor.id}` : ''}` : null;
    const next = boundary ? `resume at (${boundary})${index === pages.length - 1 ? ' → no more matches' : ''}` : 'end of data';
    page.textContent = `${rows.length} returned · first ID ${rows[0].id}, last ID ${rows.at(-1).id} · ${next}`;
    return page;
  });
  $('page-trace').replaceChildren(...trace);
}

replayForm.addEventListener('submit', event => event.preventDefault());
replayForm.addEventListener('change', renderReplay);
replayForm.addEventListener('reset', () => setTimeout(renderReplay, 0));
renderReplay();

// Telegram can prefill a public target. Never run, accept a change or create a PR on navigation.
const reviewParams = new URLSearchParams(location.search);
if (reviewParams.has('repo') && reviewParams.has('path') && isSha(reviewParams.get('base'))) {
  $('repo').value = reviewParams.get('repo').slice(0,140);
  $('path').value = reviewParams.get('path').slice(0,240);
  syncPresets();
  $('review-source').hidden=false;
  $('review-source').textContent='Telegram checked commit ' + reviewParams.get('base').slice(0,10) +
    '. Run a fresh scan and review the resulting commit before creating a draft.';
}
