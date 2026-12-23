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
    throw new Error(typeof data?.error === 'string' ? data.error : fallback);
  }
  return data;
}

async function loadAuth() {
  try {
    const auth = await json(await fetch('/api/auth?action=me', { cache: 'no-store' }), 'Could not check sign-in.');
    const configured = auth.configured === true;
    const login = configured && typeof auth.login === 'string' ? auth.login : '';
    show('auth-state', !configured ? 'Public preview · sign-in unavailable' : login ? `Signed in as @${login}` : 'Public scans available');
    $('sign-in').hidden = !configured || Boolean(login);
    $('sign-out').hidden = !login;
    $('install').hidden = !setLink('install', githubURL(auth.installUrl));
  } catch {
    show('auth-state', 'Sign-in status unavailable · public scans still open');
    $('sign-in').hidden = true;
    $('sign-out').hidden = true;
    $('install').hidden = true;
  }
}

$('sign-out').addEventListener('click', async () => {
  if (publishing || signingOut) return;
  signingOut = true;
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
  for (const [id, [repo, path]] of Object.entries(presets)) {
    $(id).setAttribute('aria-pressed', String($('repo').value === repo && $('path').value === path));
  }
}

function syncControls() {
  const pinned = Boolean(snapshot);
  const eligible = snapshot?.canPublish === true && !signedOut && !draft;
  $('target-fields').disabled = scanning || pinned;
  $('scan-submit').disabled = scanning || pinned;
  $('change-target').hidden = !pinned;
  $('change-target').disabled = publishing;
  $('target-note').hidden = !pinned;
  $('sign-out').disabled = publishing || signingOut;
  $('publish-form').hidden = !eligible;
  $('publish-unavailable').hidden = eligible || Boolean(draft);
  $('confirmed').disabled = publishing || signingOut;
  $('publish').disabled = publishing || signingOut || !$('confirmed').checked;
  $('publish').textContent = publishing ? 'Creating draft…' : 'Create GitHub draft PR';
}

for (const [id, [repo, path]] of Object.entries(presets)) {
  $(id).addEventListener('click', () => {
    $('repo').value = repo;
    $('path').value = path;
    $('path').setCustomValidity('');
    syncPresets();
  });
}
$('scan-form').addEventListener('input', () => {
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

async function consumeScan(response) {
  if (!response.body) throw new Error('The scan did not return a response stream.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result;
  let buffer = '';
  function readLine(line) {
    if (!line.trim()) return;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw new Error(`Unexpected scan response (HTTP ${response.status}).`);
    }
    if (typeof event?.error === 'string') throw new Error(event.error);
    if (typeof event?.message === 'string') addEvent(event.message);
    if (event?.result) result = event.result;
  }
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) readLine(line);
      if (done) break;
    }
    readLine(buffer);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (!response.ok) throw new Error(`Scan request failed (HTTP ${response.status}).`);
  if (!result) throw new Error('The scan ended without evidence. Try again.');
  return result;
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
  const file = result.path.split('/').map(encodeURIComponent).join('/');
  const repo = `https://github.com/${result.repo.split('/').map(encodeURIComponent).join('/')}`;
  const permalink = `${repo}/blob/${result.base}/${file}`;
  setLink('repo-link', repo, result.repo);
  setLink('file-link', permalink, result.path);
  setLink('commit-link', `${repo}/commit/${result.base}`);
  show('base', result.base);
  show('branch', result.publicExample === true ? 'Pinned example (independent of branch head)' : result.branch || 'Not reported');
  show('kind', result.kind, Boolean(result.kind));
  show('summary', result.summary);
  show('worker', result.worker ?? '');
  $('worker-row').hidden = !result.worker;
  const modeled = Number.isSafeInteger(result.cases) && result.cases > 0 &&
    [result.before, result.after].every(n => Number.isSafeInteger(n) && n >= 0 && n <= result.cases);
  if (modeled) {
    const format = new Intl.NumberFormat();
    for (const key of ['before', 'after']) show(key, `${format.format(result[key])} / ${format.format(result.cases)}`);
  }
  const hasProposal = typeof result.original === 'string' && typeof result.proposed === 'string';
  const repairStatus = typeof result.repairStatus === 'string' && Object.hasOwn(repairLabels, result.repairStatus)
    ? result.repairStatus : 'preview';
  show('repair-status', repairLabels[repairStatus]);
  const repairModel = typeof result.repairModel === 'string' ? result.repairModel.trim() : '';
  show('repair-model', repairModel);
  $('repair-model-row').hidden = !repairModel;
  show('repair-guidance', repairGuidance, !hasProposal && repairStatus !== 'verified');
  show('after-label', hasProposal ? 'With proposal' : 'After (no proposal)');
  $('metrics').hidden = !modeled;
  show('scope', modeled
    ? 'Failing cases out of the synthetic tie cases tested. No production rows or live database were tested.'
    : 'No synthetic tie cases were reported. No production rows or live database were tested.');
  const findings = (Array.isArray(result.findings) ? result.findings : []).map(finding => {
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
    show('review-note', repairStatus === 'verified' ? reviewInstructions : `${repairGuidance} ${reviewInstructions}`);
    $('review').hidden = false;
  }
  return hasProposal;
}

function resetEvidence() {
  if (draft) clearTimeout(draft.timer);
  draft = null;
  snapshot = null;
  $('events').replaceChildren();
  for (const id of ['events', 'scan-error', 'result', 'review', 'draft', 'publish-error']) $(id).hidden = true;
  for (const id of ['source-diff', 'original', 'proposed']) $(id).textContent = '';
  $('source-diff').scrollTop = 0;
  $('source-details').open = false;
  $('confirmed').checked = false;
}

$('change-target').addEventListener('click', () => {
  if (publishing) return;
  resetEvidence();
  $('idle').hidden = false;
  setScanState('Ready', 'ready');
  syncControls();
  $('repo').focus();
});

$('scan-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (scanning || snapshot) return;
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
  $('idle').hidden = true;
  setScanState('Scanning', 'running');
  syncControls();
  try {
    const result = await consumeScan(await fetch('/api/run', post({ repo, path })));
    if (result.repo?.toLowerCase() !== repo.toLowerCase() || result.path !== path || !isSha(result.base)) {
      throw new Error('The scan response did not match the requested target.');
    }
    if (renderResult(result)) {
      const { base, original, proposed, canPublish } = result;
      snapshot = Object.freeze({ repo: result.repo, path, base, original, proposed, canPublish });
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
  if (!entry || entry !== draft || entry.checking) return;
  clearTimeout(entry.timer);
  const started = performance.now();
  entry.checking = true;
  $('recheck').disabled = true;
  show('check-state', 'Checking SonarCloud for this draft commit…');
  let message;
  try {
    const { status, checkUrl } = await draftRequest({ action: 'check', repo: entry.repo, number: entry.number, sha: entry.sha },
      AbortSignal.timeout(30_000));
    if (entry !== draft) return;
    const labels = {
      pass: 'Passed · SonarCloud passed on this draft commit.',
      pending: 'Pending · Waiting for SonarCloud on this draft commit.',
      blocked: 'Blocked · A passing SonarCloud result could not be verified for this draft commit.',
    };
    if (!Object.hasOwn(labels, status)) throw new Error('Unexpected check status.');
    message = labels[status];
    if (status !== 'pending') entry.auto = false;
    $('check-link').hidden = !setLink('check-link', githubURL(checkUrl));
  } catch (error) {
    if (entry !== draft) return;
    $('check-link').hidden = true;
    message = `Could not check the draft. ${error.message || 'Try again.'}`;
  } finally {
    entry.checking = false;
    if (entry === draft) $('recheck').disabled = false;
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
  if (publishing || signingOut || signedOut || draft || snapshot?.canPublish !== true || !$('confirmed').checked) return;
  const { repo, path, base, original, proposed } = snapshot;
  publishing = true;
  $('publish-error').hidden = true;
  syncControls();
  try {
    const { pr } = await draftRequest({ action: 'publish', repo, path, base, original, proposed });
    const url = githubURL(pr?.url);
    if (!url || !Number.isSafeInteger(pr.number) || pr.number <= 0 || !isSha(pr.sha)) {
      throw new Error('The server did not return a valid draft reference.');
    }
    draft = { repo, number: pr.number, sha: pr.sha, auto: true, deadline: performance.now() + pollLimit };
    setLink('pr-link', url, `Draft PR #${pr.number}`);
    show('draft-sha', pr.sha);
    $('check-link').hidden = true;
    $('draft').hidden = false;
    void checkDraft(draft);
  } catch (error) {
    show('publish-error', `${error.message || 'Could not confirm draft creation.'} Check GitHub before retrying.`);
  } finally {
    publishing = false;
    syncControls();
    if (draft) $('pr-link').focus();
  }
});

$('recheck').addEventListener('click', () => void checkDraft(draft));
void loadAuth();
