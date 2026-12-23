// A local browser exercise. The CLI drill runs the actual Omega workflow.
const repair = Object.freeze({ sort: ['timestamp', 'id'], cursor: ['timestamp', 'id'] });
const checkUrl = 'https://github.com/labishbardiya/row-103/runs/158361792728';
const pageSizes = [1, 2, 3, 4, 5, 7, 11, 13];
const cut = 4;

async function fingerprint(plan) {
  const bytes = new TextEncoder().encode(JSON.stringify(plan));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

function verifyPageSize(plan, size) {
  const rows = Array.from({ length: 29 }, (_, i) => ({ id: 101 + i, timestamp: Math.floor(i / 5) }));
  let cursor;
  const ids = [];
  while (ids.length < rows.length) {
    const page = rows.filter(row => !cursor || row.timestamp > cursor.timestamp ||
      (plan.cursor.includes('id') && row.timestamp === cursor.timestamp && row.id > cursor.id)).slice(0, size);
    if (!page.length) return false;
    ids.push(...page.map(row => row.id));
    cursor = page.at(-1);
  }
  return rows.every((row, index) => row.id === ids[index]);
}

if (typeof DedicatedWorkerGlobalScope !== 'undefined' && globalThis instanceof DedicatedWorkerGlobalScope) {
  globalThis.onmessage = async ({ data: { plan, hash, completed } }) => {
    const actual = await fingerprint(plan);
    if (actual !== hash) {
      globalThis.postMessage({ error: 'Repair changed. Restore the saved cursor before resuming.' });
      return;
    }
    // Stop at an exact boundary. The page retains the checkpoint across termination.
    const until = completed === 0 ? cut : pageSizes.length;
    for (let index = completed; index < until; index++) {
      if (!verifyPageSize(plan, pageSizes[index])) {
        globalThis.postMessage({ error: 'A page skipped records. Review blocked.' });
        return;
      }
    }
    globalThis.postMessage({ hash: actual, completed: until });
  };
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function mountBreakPlay(root) {
  const card = element('section', '', 'lab-card');
  const actions = element('div', '', 'lab-actions');
  const status = element('p', '', 'lab-status');
  status.setAttribute('role', 'status');
  const proof = element('a', 'View archived SonarQube check · PR #2');
  proof.href = checkUrl;
  const start = element('button', 'Kill worker & resume', 'lab-primary');
  const tamper = element('button', 'Modify repair');
  const remove = element('button', 'Remove Sonar evidence');
  actions.append(start, tamper, remove);
  for (const button of actions.children) button.type = 'button';
  const trace = element('p', 'Eight page sizes · 29 synthetic rows · one saved cursor');
  card.append(element('h3', 'Can a changed repair pass review?'),
    element('p', 'Interrupt a browser worker after four checks. A replacement resumes from the checkpoint held by this tab.'),
    actions, trace, status, proof,
    element('p', 'Local exercise using recorded evidence. Nothing is published. Run npm run demo:recovery for the Omega drill.', 'hint'));
  root.replaceChildren(card);

  let complete = false;
  let changed = false;
  let evidence = true;
  let running = false;
  let failure = '';
  function render() {
    tamper.textContent = changed ? 'Restore repair' : 'Modify repair';
    remove.textContent = evidence ? 'Remove Sonar evidence' : 'Restore Sonar evidence';
    proof.hidden = !evidence;
    start.disabled = running;
    tamper.disabled = running;
    const blockers = [];
    if (failure) blockers.push(failure);
    if (changed) blockers.push('Repair hash mismatch.');
    if (!evidence) blockers.push('SonarQube evidence missing.');
    if (running) blockers.push('Verification in progress.');
    else if (!complete && !changed && !failure) blockers.push('Run the recovery drill.');
    status.dataset.state = blockers.length ? 'blocked' : 'ready';
    status.textContent = blockers.length ? 'Review blocked · ' + blockers.join(' ') :
      'Ready for human review · 8/8 checks passed. Saved hash matches. Archived SonarQube check attached.';
  }

  start.addEventListener('click', async () => {
    running = true;
    failure = '';
    complete = false;
    render();
    try {
      const hash = await fingerprint(repair);
      const saved = await checkBatch({ plan: repair, hash, completed: 0 });
      trace.textContent = 'Worker 1 stopped after 4/8 checks. Saved SHA-256 ' + hash.slice(0, 12) + '…';
      const plan = changed ? { ...repair, cursor: ['timestamp'] } : repair;
      const resumed = await checkBatch({ ...saved, plan });
      complete = resumed.completed === pageSizes.length && resumed.hash === hash;
      trace.textContent += ' Worker 2 finished checks 5–8.';
    } catch (error) {
      failure = error.message;
      if (!changed) trace.textContent = 'Recovery incomplete. Use the CLI drill if workers are unavailable.';
    } finally {
      running = false;
      render();
    }
  });
  tamper.addEventListener('click', () => {
    changed = !changed;
    complete = false;
    failure = '';
    trace.textContent = changed ? 'ID removed from the cursor. Run the drill to test recovery with altered input.' :
      'Original cursor restored. Verify it again before review.';
    render();
  });
  remove.addEventListener('click', () => { evidence = !evidence; render(); });
  render();
}

function checkBatch(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(import.meta.url, { type: 'module' });
    const timer = setTimeout(() => finish({ error: 'Worker deadline exceeded.' }), 10000);
    function finish(data) {
      clearTimeout(timer);
      worker.terminate();
      if (data.error) reject(new Error(data.error));
      else resolve(data);
    }
    worker.onmessage = event => finish(event.data);
    worker.onerror = () => finish({ error: 'Worker unavailable.' });
    worker.postMessage(input);
  });
}
