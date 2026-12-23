import cycles from './cycles.js';

const el = (id) => document.getElementById(id);
const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata',
  hour: '2-digit',
  minute: '2-digit',
});
const time = (row) => clock.format(new Date(row.at));
const mobile = matchMedia('(max-width: 960px)');
const links = [...document.querySelectorAll('#rail nav a')];

function menu(open) {
  document.body.classList.toggle('drawer', mobile.matches && open);
  document.body.classList.toggle('collapsed', !mobile.matches && !open);
  el('shade').hidden = !open || !mobile.matches;
  el('menu').setAttribute('aria-expanded', open);
}
el('menu').onclick = () => menu(el('menu').getAttribute('aria-expanded') !== 'true');
el('shade').onclick = () => menu(false);
mobile.onchange = () => menu(!mobile.matches);
menu(!mobile.matches);

function closeMenus() {
  for (const id of ['matches', 'auth-panel', 'updates']) el(id).hidden = true;
  el('profile').setAttribute('aria-expanded', false);
}
function navigate() {
  el('jump').value = '';
  closeMenus();
  if (mobile.matches) menu(false);
  const hash = location.hash || '#overview';
  for (const link of links) {
    if (link.hash === hash) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  el('current').textContent =
    hash === '#overview'
      ? 'Overview'
      : links.find((link) => link.hash === hash)?.querySelector('span').textContent || 'Overview';
}
window.addEventListener('hashchange', navigate);
document.addEventListener('click', (event) => {
  if (!event.target.closest('.toolbar')) closeMenus();
  if (event.target.closest('a[href="#preferences"]')) {
    event.preventDefault();
    if (mobile.matches) menu(false);
    el('preferences').showModal();
  } else if (event.target.closest('a[href^="#"]')) {
    closeMenus();
    if (mobile.matches) menu(false);
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeMenus();
    if (mobile.matches) menu(false);
  }
});
navigate();
for (const [trigger, panel] of [
  ['profile', 'auth-panel'],
  ['alerts', 'updates'],
]) {
  el(trigger).onclick = () => {
    const open = el(panel).hidden;
    closeMenus();
    el(panel).hidden = !open;
    el(trigger).setAttribute('aria-expanded', open);
  };
}
function account() {
  el('username').textContent = el('auth-state').textContent.match(/@[\w-]+/)?.[0] || 'Guest';
  el('scan-update').textContent = el('scan-output').hidden
    ? 'Open GitHub scanner'
    : 'Scan status — ' + el('scan-state').textContent;
}
const watcher = new MutationObserver(account);
for (const id of ['auth-state', 'scan-state', 'scan-output'])
  watcher.observe(el(id), { childList: true, attributes: true });
account();
el('options').onclick = () => {
  closeMenus();
  el('preferences').showModal();
};
function preference(key, checked) {
  document.documentElement.classList.toggle(key, checked);
  el(key).checked = checked;
  try {
    localStorage.setItem('row103-' + key, String(checked));
  } catch {}
}
for (const key of ['night', 'compact']) {
  try {
    preference(key, localStorage.getItem('row103-' + key) === 'true');
  } catch {}
  el(key).onchange = () => preference(key, el(key).checked);
}
el('theme').onclick = () => preference('night', !el('night').checked);
function search() {
  closeMenus();
  const results = el('matches');
  const query = el('jump').value.trim().toLowerCase();
  results.replaceChildren(
    ...links
      .filter((a) => a.textContent.toLowerCase().includes(query))
      .map((a) => {
        const copy = a.cloneNode(true);
        copy.removeAttribute('id');
        return copy;
      }),
  );
  if (!results.children.length) results.textContent = 'No matching sections';
  results.hidden = false;
}
el('jump').onfocus = el('jump').oninput = search;
el('jump').onkeydown = (e) => {
  if (e.key === 'Enter') el('matches').querySelector('a')?.click();
  if (e.key === 'ArrowDown') el('matches').querySelector('a')?.focus();
};

function svg(tag, attrs, parent, label) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (label !== undefined) node.textContent = label;
  parent.append(node);
  return node;
}
function chart(id, labels, max, step, desc) {
  const root = el(id);
  root.replaceChildren();
  const plot = svg('svg', { viewBox: '0 0 450 245', role: 'img', 'aria-label': desc }, root);
  const y = (value) => 213 - (201 * value) / max;
  for (let n = 0; n <= max; n += step) {
    svg('line', { x1: 32, x2: 438, y1: y(n), y2: y(n) }, plot);
    svg('text', { x: 24, y: y(n) + 4, 'text-anchor': 'end' }, plot, n);
  }
  const bars = id === 'bars';
  const unit = 406 / (bars ? labels.length : labels.length - 1);
  const x = (i) => 32 + unit * (i + (bars ? 0.5 : 0));
  labels.forEach((label, i) => {
    if (i % Math.ceil(labels.length / 10) && i !== labels.length - 1) return;
    svg('line', { x1: x(i), x2: x(i), y1: 12, y2: 213 }, plot);
    svg('text', { x: x(i), y: 234, 'text-anchor': 'middle' }, plot, label);
  });
  return { plot, x, y, unit };
}
function trend() {
  const rows = cycles.slice(-Number(el('range').value));
  const { plot, x, y } = chart(
    'trend',
    rows.map((r) => r.cycle),
    50,
    10,
    'Failed cases out of 100 per cycle. See cycle history for values.',
  );
  for (const field of ['originalFailures', 'newFailures']) {
    const group = svg('g', { class: field }, plot);
    const points = rows.map((r, i) => [x(i), y(r[field])]);
    const path = points
      .map(([a, b], i) => {
        if (!i) return 'M' + a + ',' + b;
        const [u, v] = points[i - 1],
          mid = (u + a) / 2;
        return 'C' + [mid, v, mid, b, a, b].join(',');
      })
      .join(' ');
    svg('path', { d: path, fill: 'none', 'stroke-width': 2.8 }, group);
    points.forEach(([cx, cy], i) => {
      const dot = svg('circle', { cx, cy, r: 3.2 }, group);
      svg('title', {}, dot, 'Cycle ' + rows[i].cycle + ' — ' + rows[i][field] + ' failures');
    });
  }
}
el('range').onchange = trend;
trend();
const hours = new Map();
for (const r of cycles) {
  const key = time(r).slice(0, 2);
  if (!hours.has(key)) hours.set(key, []);
  hours.get(key).push(r.durationMs);
}
const seconds = [...hours.values()].map((values) => values.reduce((a, b) => a + b, 0) / values.length / 1000);
const { plot, x, y, unit } = chart(
  'bars',
  [...hours.keys()].map((h) => h + ':00'),
  Math.ceil(Math.max(...seconds) / 5) * 5,
  5,
  'Average cycle duration by hour, in seconds.',
);
seconds.forEach((value, i) => {
  const bar = svg(
    'rect',
    { x: x(i) - unit * 0.36, y: y(value), width: unit * 0.72, height: y(0) - y(value), class: 'bar' + i },
    plot,
  );
  svg('title', {}, bar, value.toFixed(2) + ' seconds');
});
function historyTable(all) {
  const body = el('history-rows');
  body.replaceChildren();
  for (const row of cycles.slice(all ? 0 : -5).reverse()) {
    const tr = body.insertRow();
    for (const value of [
      row.cycle,
      time(row),
      row.originalFailures,
      row.newFailures,
      row.passed ? 'Passed' : 'Failed',
      (row.durationMs / 1000).toFixed(2) + ' s',
    ])
      tr.insertCell().textContent = value;
  }
  el('expand').textContent = all ? 'Show latest' : 'View all';
  el('expand').setAttribute('aria-expanded', all);
}
el('expand').onclick = () => historyTable(el('expand').getAttribute('aria-expanded') !== 'true');
historyTable(false);
el('dismiss').onclick = () => {
  menu(false);
  el('menu').focus();
};
