(() => {
  // The Pages build is static. Only the loopback server accepts API requests.
  if (location.protocol !== 'http:' || location.hostname !== '127.0.0.1') return;

  const el = (id) => document.getElementById(`live-${id}`);
  const view = Object.fromEntries([
    'setup', 'panel', 'phase', 'form', 'repo', 'path', 'connect', 'start', 'target',
    'error', 'empty', 'events', 'review', 'review-target', 'review-mismatch', 'diff',
    'publish', 'result', 'pr', 'sonar', 'sonar-check', 'sonar-message', 'recheck',
  ].map((id) => [id, el(id)]));
  const phases = {
    idle: 'Not connected', connecting: 'Connecting…', connected: 'Ready to run',
    running: 'Run in progress…', clean: 'Clean · no draft needed', review: 'Ready for review',
    publishing: 'Publishing draft…', published: 'Draft confirmed',
  };
  const sonarLabels = { pending: 'Sonar pending', pass: 'Sonar pass', blocked: 'Sonar blocked' };
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
  const eventRows = new Map();
  let state;
  let renderedReview = null;
  let targetKey;
  let online = false;
  let submitting = false;
  let refreshing;
  let timer;

  view.setup.hidden = true;
  view.panel.hidden = false;

  async function post(action, input) {
    const response = await fetch(`/api/${action}`, {
      method: 'POST', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Row103': '1' },
      body: JSON.stringify(input), signal: AbortSignal.timeout(8000),
    });
    const data = await response.json();
    if (!response.ok) throw new DashboardError(data.error || 'The dashboard rejected this request.');
    return data;
  }

  class DashboardError extends Error {}

  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  function matchesTarget() {
    const target = state?.target;
    return !!target && view.repo.value.trim() === target.repo && view.path.value.trim() === target.path;
  }

  function canPublish() {
    return state?.phase === 'review' && !!renderedReview && renderedReview === state.review && matchesTarget();
  }

  function buttons() {
    const locked = !online || submitting || !state || state.busy;
    view.repo.readOnly = view.path.readOnly = !!(submitting || state?.busy);
    view.connect.disabled = locked;
    view.start.disabled = locked || state.phase !== 'connected' || !matchesTarget();
    view.publish.disabled = locked || !canPublish();
    view['review-mismatch'].hidden = state?.phase !== 'review' || matchesTarget();
    view.recheck.disabled = locked || state.phase !== 'published';
  }

  function sonarLink(url = '') {
    const link = view['sonar-check'];
    link.hidden = !url;
    if (url) link.href = url;
    else link.removeAttribute('href');
    text(link, url ? 'View Sonar check' : '');
  }

  function renderEvents(events) {
    const follow = view.events.hidden || view.events.scrollHeight - view.events.scrollTop - view.events.clientHeight < 24;
    const keys = new Set(events.map(({ id, at }) => `${id}:${at}`));
    for (const [key, item] of eventRows) {
      if (!keys.has(key)) {
        item.remove();
        eventRows.delete(key);
      }
    }
    for (const { id, at, message } of events) {
      const key = `${id}:${at}`;
      if (eventRows.has(key)) continue;
      const item = document.createElement('li');
      const time = document.createElement('time');
      time.dateTime = at;
      time.textContent = clock.format(new Date(at));
      const label = document.createElement('span');
      label.textContent = message;
      item.append(time, label);
      view.events.append(item);
      eventRows.set(key, item);
    }
    view.events.hidden = !events.length;
    view.empty.hidden = !!events.length;
    if (follow && events.length) view.events.scrollTop = view.events.scrollHeight;
  }

  // Trim common ends and bound the cost of finding common lines in the middle.
  function renderDiff({ original, proposed }) {
    const before = original.split('\n');
    const after = proposed.split('\n');
    let start = 0;
    let endA = before.length;
    let endB = after.length;
    while (start < endA && start < endB && before[start] === after[start]) start++;
    while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) { endA--; endB--; }
    const chunks = [];
    function line(prefix, value) {
      const last = chunks.at(-1);
      if (last?.prefix === prefix) last.lines.push(prefix + value);
      else chunks.push({ prefix, lines: [prefix + value] });
    }
    const countA = endA - start;
    const countB = endB - start;
    if (!countA && !countB) {
      view.diff.textContent = 'No textual changes.';
      return;
    }
    for (let i = 0; i < start; i++) line('  ', before[i]);
    let i = 0;
    let j = 0;
    if (countA && countB && (countA + 1) * (countB + 1) <= 250_000) {
      const stride = countB + 1;
      const lengths = new Uint32Array((countA + 1) * stride);
      for (let a = countA - 1; a >= 0; a--) {
        for (let b = countB - 1; b >= 0; b--) {
          const cell = a * stride + b;
          lengths[cell] = before[start + a] === after[start + b]
            ? 1 + lengths[cell + stride + 1]
            : Math.max(lengths[cell + stride], lengths[cell + 1]);
        }
      }
      while (i < countA && j < countB) {
        if (before[start + i] === after[start + j]) {
          line('  ', before[start + i++]);
          j++;
        } else if (lengths[(i + 1) * stride + j] >= lengths[i * stride + j + 1]) {
          line('- ', before[start + i++]);
        } else line('+ ', after[start + j++]);
      }
    }
    while (i < countA) line('- ', before[start + i++]);
    while (j < countB) line('+ ', after[start + j++]);
    for (let k = endA; k < before.length; k++) line('  ', before[k]);
    const fragment = document.createDocumentFragment();
    const context = 3;
    for (const [index, { prefix, lines }] of chunks.entries()) {
      const leading = index === 0 ? 0 : context;
      const trailing = index === chunks.length - 1 ? 0 : context;
      const end = lines.length - trailing;
      if (prefix === '  ' && leading < end) {
        if (leading) fragment.append(lines.slice(0, leading).join('\n') + '\n');
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        const count = end - leading;
        summary.textContent = `${count} unchanged ${count === 1 ? 'line' : 'lines'}`;
        details.append(summary, lines.slice(leading, end).join('\n') + '\n');
        fragment.append(details);
        if (trailing) fragment.append(lines.slice(end).join('\n') + '\n');
      } else {
        const block = document.createElement('span');
        if (prefix !== '  ') block.className = prefix === '+ ' ? 'live-added' : 'live-removed';
        block.textContent = lines.join('\n') + '\n';
        fragment.append(block);
      }
    }
    view.diff.replaceChildren(fragment);
  }

  function render() {
    text(view.phase, online ? phases[state.phase] : 'Local dashboard unavailable · retrying…');
    if (!online) { sonarLink(); buttons(); return; }
    const { target, diff, review, pr, sonar, events, phase, busy } = state;
    const key = target ? JSON.stringify([target.repo, target.path]) : null;
    const untouched = targetKey === undefined && !view.repo.value && !view.path.value;
    const sameLocation = target && view.repo.value.trim().toLowerCase() === target.repo.toLowerCase() &&
      view.path.value.trim() === target.path;
    if (target && key !== targetKey && (untouched || sameLocation)) {
      view.repo.value = target.repo;
      view.path.value = target.path;
    }
    targetKey = key;
    view.target.hidden = !target;
    text(view.target, target ? `Connected: ${target.repo} · ${target.path} · base ${target.base}` : '');
    text(view['review-target'], target && review
      ? `Draft target: ${target.repo} · ${target.path} · base SHA ${target.base.slice(0, 7)}` : '');
    renderEvents(events);

    if (review !== renderedReview) {
      renderedReview = null;
      view.diff.textContent = '';
      if (review && diff) {
        renderDiff(diff);
        renderedReview = review;
      }
    }
    view.review.hidden = !renderedReview;
    view.publish.hidden = phase !== 'review' && phase !== 'publishing';
    const repo = target?.repo;
    const validRepo = typeof repo === 'string' && /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repo) &&
      !/\/(?:\.|\.\.)$/.test(repo);
    const url = validRepo && Number.isSafeInteger(pr?.number) && pr.number > 0
      ? `https://github.com/${repo}/pull/${pr.number}` : '';
    const validPr = !!url && typeof pr.url === 'string' && pr.url.toLowerCase() === url.toLowerCase();
    view.result.hidden = !validPr;
    if (validPr) {
      view.pr.href = url;
      text(view.pr, `Open draft PR #${pr.number}`);
    } else {
      view.pr.removeAttribute('href');
      text(view.pr, '');
    }
    const checkId = sonar?.checkId;
    sonarLink(validPr && sonar?.status === 'pass' && Number.isSafeInteger(checkId) && checkId > 0
      ? `https://github.com/${repo}/runs/${checkId}` : '');
    view.sonar.dataset.status = sonar?.status ?? '';
    text(view.sonar, sonarLabels[sonar?.status] ?? '');
    text(view['sonar-message'], busy && phase === 'published' ? 'Checking Sonar…' : sonar?.message ?? '');
    buttons();
  }

  function schedule() {
    clearTimeout(timer);
    if (!submitting) timer = setTimeout(refresh, 1000);
  }

  async function refresh() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        state = await post('state', { review: renderedReview });
        online = true;
        render();
      } catch {
        online = false;
        render();
      }
    })();
    try { await refreshing; } finally {
      refreshing = null;
      schedule();
    }
  }

  async function act(action, data = {}) {
    if (!state || !online || submitting || state.busy || (action === 'publish' && !canPublish())) return;
    const input = { ...data, version: state.version };
    submitting = true;
    clearTimeout(timer);
    view.error.hidden = true;
    buttons();
    try {
      await refreshing;
      if (action === 'publish' && (!online || state.busy || state.version !== input.version || !canPublish())) return;
      await post(action, input);
      if (action === 'connect') targetKey = null;
    } catch (error) {
      text(view.error, error instanceof DashboardError ? error.message : 'Could not confirm the request. Check the status before retrying.');
      view.error.hidden = false;
    } finally {
      await refresh();
      submitting = false;
      buttons();
      schedule();
    }
  }

  view.form.addEventListener('input', buttons);
  view.form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!view.connect.disabled) void act('connect', { repo: view.repo.value.trim(), path: view.path.value.trim() });
  });
  view.start.addEventListener('click', () => { void act('run'); });
  view.publish.addEventListener('click', () => { void act('publish', { review: renderedReview }); });
  view.recheck.addEventListener('click', () => { void act('recheck'); });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      buttons();
      clearTimeout(timer);
      void refresh();
    }
  });
  void refresh();
})();