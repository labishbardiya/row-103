'use strict';

const $ = (id) => document.getElementById(id);
const PIN = '15f2831d87d7369bc111edc496d57a525a345978a831ec33b76af074c4460131';
const RECEIPT_PIN = '6db41dc0cdaa1f0e0c47434602d33940c12972e8f7aaa228871dd66b88293b9d';
const RUN = 'night-20261223-0005';
const CYCLES = 37;
const ZONE = 'Asia/Kolkata';
const integer = new Intl.NumberFormat('en-IN', { numberingSystem: 'latn' });
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const seconds = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const calendar = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, day: 'numeric', month: 'long', year: 'numeric' });
const ist = (value, precise = false) => (precise ? seconds : clock).format(new Date(value));
const text = (id, value) => { $(id).textContent = value; };
const eventsOf = (events, kind) => events.filter((entry) => entry.event === kind);

function element(tag, content) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  return node;
}

const messages = [
  'Page 1 ends at row 102. Row 103 shares its timestamp.',
  'The original cursor jumps to row 104; the repaired cursor also checks the ID.',
  'At the page boundary, only the repaired cursor keeps row 103.',
];
let replayTimers = [];
$('play').hidden = false;
$('play').addEventListener('click', () => {
  replayTimers.forEach(clearTimeout);
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    $('lanes').dataset.step = '2';
    text('replay-status', messages.join(' '));
    return;
  }
  const step = (index) => {
    $('lanes').dataset.step = String(index);
    text('replay-status', messages[index]);
  };
  step(0);
  replayTimers = [setTimeout(() => step(1), 740), setTimeout(() => step(2), 1480)];
});

function requireFact(condition, message) {
  if (!condition) throw new Error(message);
}

function interpret(events, receipt) {
  requireFact(events.every((entry) => entry?.runId === RUN && entry.integrationSha === receipt.base), 'Log and receipt identify different runs or revisions.');
  const starts = eventsOf(events, 'run.start');
  const ends = eventsOf(events, 'run.end');
  const [start] = starts;
  const [end] = ends;
  requireFact(starts.length === 1 && ends.length === 1 && events[0] === start && events.at(-1) === end && end.phase === 'complete' && end.lastCompletedCycle === CYCLES, 'The log has no matching complete run.end.');
  const sequence = (kind) => {
    const rows = eventsOf(events, kind);
    requireFact(rows.length === CYCLES && rows.every((row, index) => row.cycle === index + 1), `Expected ${CYCLES} ordered ${kind} records.`);
    return rows;
  };
  sequence('cycle.start');
  const stress = sequence('stress.result');
  const gates = sequence('gate.result');
  const results = sequence('cycle.result');
  const counts = ['cases', 'originalFailures', 'newFailures', 'candidateCases', 'exceptions'];
  const totals = Object.fromEntries(counts.map((key) => [key, 0]));
  stress.forEach((row, index) => {
    for (const key of counts) {
      requireFact(Number.isSafeInteger(row[key]) && row[key] >= 0 && row[key] === results[index].stress?.[key], 'Stress and cycle counts do not agree.');
      totals[key] += row[key];
    }
  });
  requireFact(counts.every((key) => totals[key] === end.totals?.[key]), 'The logged sweep totals do not reconcile.');
  const handoffs = eventsOf(events, 'handoff');
  const checkpoints = eventsOf(events, 'workflow.checkpointed');
  requireFact(handoffs.length === 4 && checkpoints.length === 8, 'The workflow audit trail is incomplete.');
  const workers = eventsOf(events, 'worker.result');
  const repairs = eventsOf(events, 'repair_completed');
  return { start, end, stress, gates, totals, handoffs, checkpoints, workers, repairs };
}

let timeline;
let selected = 0;
function cycleFromURL() {
  const value = new URL(location.href).searchParams.get('cycle');
  return /^(?:[1-9]|[12]\d|3[0-7])$/.test(value ?? '') ? Number(value) - 1 : 0;
}

function cursorPages(sorted, compareTime, compareId, pageSize, repaired) {
  const pages = [];
  let cursor = null;
  do {
    const page = sorted.filter((row) => !cursor || compareTime(row, cursor) > 0 ||
      (repaired && compareTime(row, cursor) === 0 && compareId(row, cursor) > 0)).slice(0, pageSize);
    pages.push(page.map(({ id }) => id));
    cursor = page.length === pageSize ? page.at(-1) : null;
  } while (cursor);
  return pages;
}

function reconstruct({ seed, example, cases, originalFailures, newFailures, candidateCases, exceptions }) {
  const mismatch = 'The reconstruction does not match the logged example.';
  requireFact(example?.label === 'original' && example.seed === seed && Number.isInteger(seed) &&
    seed >= 0 && seed <= 0xffffffff && Number.isInteger(example.case) && example.case >= 1 &&
    example.case <= cases && cases === 100 && candidateCases === cases &&
    originalFailures > 0 && newFailures === 0 && exceptions === 0, mismatch);
  let rng = seed;
  const n = (max) => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return (rng >>> 8) % max;
  };
  for (let i = 1; i <= example.case; i++) {
    // Match nightwatch.mjs sweep, including every draw for earlier cases.
    const size = n(25);
    const ties = 1 + n(10);
    const weight = n(6);
    const records = Array.from({ length: size }, (_, j) => ({ id: j + 1, timestamp: 1 + n(ties), tenant: n(5) < weight ? 'night' : 'other' }));
    const options = { tenant: 'night', timeDirection: n(2) ? 'asc' : 'desc', idDirection: n(2) ? 'asc' : 'desc', pageSize: 1 + n(8) };
    const compareTime = (a, b) => (a.timestamp - b.timestamp) * (options.timeDirection === 'asc' ? 1 : -1);
    const compareId = (a, b) => (a.id - b.id) * (options.idDirection === 'asc' ? 1 : -1);
    const sorted = records.filter((row) => row.tenant === options.tenant).sort((a, b) => compareTime(a, b) || compareId(a, b));
    const original = cursorPages(sorted, compareTime, compareId, options.pageSize, false);
    const seen = new Set(original.flat());
    const missing = sorted.filter(({ id }) => !seen.has(id));
    if (i < example.case) {
      requireFact(missing.length === 0, mismatch);
      continue;
    }
    const repaired = cursorPages(sorted, compareTime, compareId, options.pageSize, true);
    const repairedIds = repaired.flat();
    const facts = { size, ties, ...options, missing: missing.length, unexpected: 0, duplicates: 0, misordered: false, loop: null };
    requireFact(missing.length > 0 && !example.error && repairedIds.length === sorted.length &&
      sorted.every(({ id }, index) => id === repairedIds[index]) &&
      Object.entries(facts).every(([key, value]) => example[key] === value), mismatch);
    return { original, repaired, missing };
  }
}

function renderTrace(row) {
  const anchor = $('cycle-example');
  let trace = $('case-trace');
  if (!trace) {
    trace = element('details');
    trace.id = 'case-trace';
    trace.className = 'predicate';
    trace.append(element('summary', 'Trace the missing IDs'), element('div'));
    anchor.after(trace);
  }
  const body = trace.lastElementChild;
  try {
    if (row.example === null && row.originalFailures === 0) {
      body.textContent = 'No failing example logged for this cycle.';
      return;
    }
    const { original, repaired, missing } = reconstruct(row);
    const format = (pages) => pages.map((page) => page.join(' ') || '∅ (EOF)').join(' | ');
    body.replaceChildren(
      element('p', `Original: ${format(original)}`),
      element('p', `Repaired: ${format(repaired)}`),
      element('p', `Missing: ${missing.map(({ id, timestamp }) => `${id} (timestamp ${timestamp})`).join(', ')}`),
      element('p', 'Reconstructed from the logged seed. Run npm run reproduce to verify in SQLite.'),
    );
  } catch {
    body.textContent = 'Trace unavailable: the reconstruction does not match the logged example.';
  }
}

function select(index, { write = true, focus = false } = {}) {
  if (!timeline || index < 0 || index >= CYCLES) return;
  selected = index;
  const { stress, gates, bars } = timeline;
  const row = stress[index];
  const gate = gates[index];
  bars.forEach((bar, position) => {
    bar.setAttribute('aria-pressed', String(position === index));
    bar.tabIndex = position === index ? 0 : -1;
  });
  $('prev').disabled = index === 0;
  $('next').disabled = index === CYCLES - 1;
  text('cycle-heading', `Cycle ${row.cycle} / ${CYCLES} · ${ist(row.at, true)} IST`);
  const facts = [
    ['Original failures', `${row.originalFailures} / ${row.cases}`],
    ['Repaired failures', `${row.newFailures} / ${row.candidateCases}`],
    ['Seed', String(row.seed)],
    ['Monitored gate', gate.ok ? 'Passed' : gate.reason],
  ];
  $('cycle-facts').replaceChildren(...facts.map(([label, value]) => {
    const box = element('div');
    box.append(element('dt', label), element('dd', value));
    return box;
  }));
  const ex = row.example;
  text('cycle-example', ex ? `Logged original example: case ${ex.case}, ${ex.size} rows, ${ex.ties} timestamp buckets, page size ${ex.pageSize}, ${ex.missing} missing. Sort: time ${ex.timeDirection}, ID ${ex.idDirection}.` : 'No example logged for this cycle.');
  renderTrace(row);
  if (write) {
    const url = new URL(location.href);
    url.searchParams.set('cycle', String(row.cycle));
    history.replaceState(null, '', url);
  }
  if (focus) bars[index].focus();
}

$('prev').addEventListener('click', () => select(selected - 1, { focus: selected === 1 }));
$('next').addEventListener('click', () => select(selected + 1, { focus: selected === CYCLES - 2 }));
$('chart').addEventListener('keydown', (event) => {
  const target = { ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: CYCLES - 1 }[event.key];
  if (!Number.isInteger(target)) return;
  event.preventDefault();
  select(target, { focus: true });
});
window.addEventListener('popstate', () => select(cycleFromURL(), { write: false }));

function renderTimeline(stress, gates) {
  const max = Math.max(1, ...stress.map((row) => row.originalFailures));
  const bars = stress.map((row, index) => {
    const bar = element('button');
    const mark = element('span');
    bar.type = 'button';
    bar.className = 'bar';
    const label = `Cycle ${row.cycle}, ${ist(row.at)} IST, ${row.originalFailures} original failures`;
    bar.setAttribute('aria-label', label);
    bar.title = label;
    mark.style.height = `${row.originalFailures / max * 100}%`;
    bar.append(mark);
    bar.addEventListener('click', () => select(index));
    return bar;
  });
  $('chart').replaceChildren(...bars);
  text('axis-start', `${ist(stress[0].at)} IST`);
  text('axis-end', `${ist(stress.at(-1).at)} IST`);
  timeline = { stress, gates, bars };
  select(cycleFromURL(), { write: false });
}

function checkLink(label, target) {
  const plain = element('span', label);
  if (typeof target !== 'string') return plain;
  let url;
  try { url = new URL(target); } catch { return plain; }
  if (url.origin !== 'https://github.com' || !/^\/labishbardiya\/row-103\/(?:runs\/\d+|actions\/runs\/\d+\/job\/\d+)$/.test(url.pathname)) return plain;
  const link = element('a', label);
  link.href = url.href;
  return link;
}

function checkRow(container, label, check, url = check?.checkUrl) {
  if (!check) return;
  const row = element('p');
  row.append(checkLink(label, url), ` · ${check.conclusion || 'No conclusion recorded'}`);
  container.append(row);
}

function records(id, rows, label) {
  $(id).replaceChildren(...rows.map((row) => {
    const line = element('li');
    const when = row.timestamp ?? row.at;
    const time = element('time', `${ist(when, true)} IST`);
    time.dateTime = when;
    const name = element('span', label(row));
    if (row.checkpointId) name.title = `${row.checkpointId} · ${row.completedNodeIds.join(' → ')}`;
    line.append(name, time);
    return line;
  }));
}

function renderEvidence(run, receipt) {
  const [worker] = run.workers;
  const [completion] = run.repairs;
  const repair = completion?.repair;
  const usage = repair?.usage;
  requireFact(run.workers.length === 1 && run.repairs.length === 1 && worker?.status === 'completed' &&
    worker.label === completion?.worker && worker.baseHead === receipt.base &&
    /^[a-f0-9]{64}$/.test(worker.hash) && worker.hash === repair?.hash && worker.hash === receipt.exporterSHA256 &&
    [usage?.input_tokens, usage?.output_tokens].every((value) => Number.isSafeInteger(value) && value >= 0),
  'The worker repair hash or usage does not match the verified evidence.');
  records('handoffs', run.handoffs, (row) => `${row.from} → ${row.to}`);
  records('checkpoints', run.checkpoints, (row) => `After ${row.completedNodeIds.at(-1)}`);
  text('checkpoint-title', `Workflow checkpoints (${run.checkpoints.length})`);
  const monitored = $('monitored');
  monitored.replaceChildren();
  const checks = run.gates.at(-1).checks;
  checkRow(monitored, 'SonarCloud check', checks.prSonar, `https://github.com/labishbardiya/row-103/runs/${checks.prSonar.checkId}`);
  checkRow(monitored, 'Candidate CI', checks.prCandidate);
  checkRow(monitored, 'Main harness CI', checks.mainHarness);
  const post = $('post-run');
  post.replaceChildren(element('p', 'Future AGI Omega coordinated the investigation and review. Sonar Tirion repaired the exporter. ' +
    `Repair SHA-256 ${worker.hash.slice(0, 12)}… matches the receipt. Logged repair usage: ${integer.format(usage.input_tokens)} input / ` +
    `${integer.format(usage.output_tokens)} output tokens. A human still needs to review PR #2 and decide whether to merge.`));
  const retest = receipt.reviewGate?.checks;
  checkRow(post, 'Initial SonarCloud check', receipt.initialSonar, receipt.initialSonar?.html_url);
  if (receipt.initialCI && receipt.followup) post.append(element('p', `Initial CI ${receipt.initialCI}. ${receipt.followup}`));
  checkRow(post, 'Post-run candidate CI retest', retest?.prCandidate);
  checkRow(post, 'Post-run SonarCloud check', retest?.prSonar);
  checkRow(post, 'Main SonarCloud baseline', retest?.mainSonar);
  if (receipt.verifiedAt) post.append(element('p', `Receipt: ${calendar.format(new Date(receipt.verifiedAt))}, ${ist(receipt.verifiedAt, true)} IST.`));
}

function status(message, state) {
  const node = $('run-status');
  node.textContent = message;
  node.dataset.state = state;
  if (state !== 'ok') return;
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 20 20');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'm4 10 4 4 8-8');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '2');
  icon.append(path);
  node.prepend(icon);
}

async function fetchArtifact(path) {
  const response = await fetch(path, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${path.slice(2)} returned HTTP ${response.status}.`);
  return response;
}

async function load() {
  $('retry').hidden = true;
  status('Verifying run…', 'loading');
  try {
    requireFact(globalThis.crypto?.subtle, 'SHA-256 verification needs HTTPS or localhost.');
    const [logResponse, receiptResponse] = await Promise.all([
      fetchArtifact('./night-shift.log'), fetchArtifact('./post-run-verification.json'),
    ]);
    const [bytes, receiptBytes] = await Promise.all([logResponse.arrayBuffer(), receiptResponse.arrayBuffer()]);
    const sha256 = async (data) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
      (byte) => byte.toString(16).padStart(2, '0')).join('');
    const [digest, receiptDigest] = await Promise.all([sha256(bytes), sha256(receiptBytes)]);
    requireFact(digest === PIN, 'The raw log does not match the pinned SHA-256.');
    requireFact(receiptDigest === RECEIPT_PIN, 'The raw receipt does not match the pinned SHA-256.');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const receipt = JSON.parse(decoder.decode(receiptBytes));
    requireFact(receipt?.run === RUN && receipt.runLogSHA256 === digest, 'The receipt does not match the pinned run and SHA-256.');
    const events = decoder.decode(bytes).split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
    const run = interpret(events, receipt);
    renderEvidence(run, receipt);
    renderTimeline(run.stress, run.gates);
    text('run-window', `${calendar.format(new Date(run.start.at))} / ${ist(run.start.at)}–${ist(run.end.at)} IST`);
    const minutes = Math.round(run.end.elapsedMs / 60000);
    text('run-duration', `${Math.floor(minutes / 60)}h ${minutes % 60}m`);
    text('original-total', integer.format(run.totals.originalFailures));
    text('repaired-total', integer.format(run.totals.newFailures));
    text('case-total', integer.format(run.totals.cases));
    text('cycle-total', `${run.end.lastCompletedCycle}/${CYCLES}`);
    $('timeline-placeholder').hidden = true;
    $('timeline-data').hidden = false;
    $('evidence-data').hidden = false;
    $('digest-badge').hidden = false;
    status('Run complete', 'ok');
  } catch (error) {
    status('Run not verified', 'error');
    text('timeline-placeholder', `Verification unavailable. ${error.message}`);
    $('timeline-placeholder').hidden = false;
    $('retry').hidden = false;
  }
}

$('retry').addEventListener('click', load);
void load();
