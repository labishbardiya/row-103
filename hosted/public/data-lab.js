// Synthetic browser experiment. The SQL shown here describes the cursor model.
const modes = new Map([['original', 'Original'], ['partial', 'Partial fix'], ['repaired', 'Repaired']]);
const format = new Intl.NumberFormat('en-US').format;

function usesId(mode, idOrder) {
  return mode === 'repaired' || (mode === 'partial' && idOrder === 'asc');
}

function validSize(value) {
  return Number.isInteger(value) && value > 0 && value <= 50000;
}

function validateScenario(records, ties, pageSize, idOrder, mode) {
  if (![records, ties, pageSize].every(validSize) || !['asc', 'desc'].includes(idOrder) || !modes.has(mode)) {
    throw new RangeError('Choose a valid cursor mode, order and whole numbers from 1 to 50,000.');
  }
}

// Scan the ordered data once. After a full page, the next eligible record must
// satisfy the cursor predicate. The independent reference contains every ID.
export function measureCursor({ records, ties, pageSize, idOrder }, mode) {
  validateScenario(records, ties, pageSize, idOrder, mode);
  const direction = idOrder === 'asc' ? 1 : -1;
  const includeId = usesId(mode, idOrder);
  let lastTime = -1;
  let lastId = 0;
  let returned = 0;
  let firstMissing = null;
  for (let index = 0; index < records; index++) {
    const time = Math.floor(index / ties);
    const end = Math.min((time + 1) * ties, records);
    const id = direction === 1 ? index + 1 : end - (index % ties);
    if (time === lastTime && !(includeId && direction * (id - lastId) > 0)) {
      firstMissing ??= id;
      continue;
    }
    returned++;
    if (returned % pageSize === 0) {
      lastTime = time;
      lastId = id;
    }
  }
  return { returned, missing: records - returned, firstMissing, pass: returned === records };
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function numberField(container, id, caption, value) {
  const label = element('label', caption);
  const input = element('input');
  Object.assign(input, { id, type: 'number', min: '1', max: '50000', step: '1', required: true, value });
  label.append(input);
  container.append(label);
  return input;
}

function predicate(mode, order) {
  const idClause = order === 'asc' ? 'id > :id' : 'id < :id';
  return 'WHERE timestamp > :t' + (usesId(mode, order) ? ' OR (timestamp = :t AND ' + idClause + ')' : '');
}

function checks(mode) {
  const example = { records: 429, ties: 1, pageSize: 100, idOrder: 'asc' };
  const smoke = measureCursor(example, mode).pass;
  const challenge = ['asc', 'desc'].map(idOrder =>
    measureCursor({ ...example, ties: 429, idOrder }, mode).pass);
  return 'Smoke test ' + (smoke ? 'passed' : 'failed') + ' · Tie checks ' + challenge.filter(Boolean).length + '/2';
}

function resultCard(mode, title, options) {
  const result = measureCursor(options, mode);
  const card = element('article', '', 'lab-card');
  card.dataset.mode = mode;
  card.dataset.verdict = result.pass ? 'pass' : 'fail';
  card.dataset.missing = String(result.missing);
  const gap = result.firstMissing === null ? 'All IDs accounted for' : 'First missing ID ' + format(result.firstMissing);
  card.append(element('h4', title), element('strong', format(result.missing) + ' missing'),
    element('p', format(result.returned) + ' returned · ' + gap),
    element('code', predicate(mode, options.idOrder)), element('p', checks(mode)));
  return card;
}

export function mountDataLab(root) {
  const controls = element('div', '', 'lab-actions');
  const records = numberField(controls, 'lab-records', 'Records', 50000);
  const ties = numberField(controls, 'lab-ties', 'Max rows per timestamp', 250);
  const pageSize = numberField(controls, 'lab-page-size', 'Page size', 100);
  const label = element('label', 'ID order');
  const order = element('select');
  order.id = 'lab-id-order';
  order.append(new Option('Descending', 'desc'), new Option('Ascending', 'asc'));
  label.append(order);
  const flip = element('button', 'Reverse IDs', 'lab-primary');
  flip.type = 'button';
  controls.append(label, flip);
  const grid = element('div', '', 'lab-grid');
  const status = element('p', '', 'lab-status');
  status.setAttribute('role', 'status');
  const query = element('code');
  root.replaceChildren(element('h3', 'How many records would you lose?'),
    element('p', 'Synthetic export in your browser. The partial fix checks tied IDs only in ascending order. Reverse IDs to see why a single passing test can mislead you.'),
    controls, query, grid, status,
    element('p', 'Separate browser tests use 429 rows and pages of 100. The smoke test uses unique timestamps. The two tie checks use one shared timestamp and test each ID order. No live SonarQube scan runs here.'));

  function render() {
    if (![records, ties, pageSize].every(input => input.validity.valid)) {
      grid.replaceChildren();
      query.textContent = '';
      status.textContent = 'Enter whole numbers from 1 to 50,000 in all three fields.';
      return;
    }
    const options = { records: records.valueAsNumber, ties: ties.valueAsNumber,
      pageSize: pageSize.valueAsNumber, idOrder: order.value };
    query.textContent = 'ORDER BY timestamp ASC, id ' + order.value.toUpperCase() + ' LIMIT ' + options.pageSize;
    const cards = Array.from(modes, ([mode, title]) => resultCard(mode, title, options));
    grid.replaceChildren(...cards);
    const lost = Number(cards[0].dataset.missing);
    if (!lost) {
      status.textContent = 'No tie crosses a page boundary here. Try a timestamp group larger than the page size.';
    } else if (order.value === 'asc') {
      status.textContent = 'Both fixes return every record here. Reverse IDs to challenge the partial fix.';
    } else {
      status.textContent = 'Partial fix rejected. The full cursor recovers ' + format(lost) + ' records on this dataset.';
    }
  }

  controls.addEventListener('input', render);
  flip.addEventListener('click', () => {
    order.value = order.value === 'asc' ? 'desc' : 'asc';
    render();
  });
  render();
}
