const countFormat = new Intl.NumberFormat('en-US');
const moneyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const percentFormat = new Intl.NumberFormat('en-US', {
  style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const dateFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric',
});

const byId = (id) => document.getElementById(id);
const serviceFilter = byId('service-filter');
const loadState = byId('load-state');
const loadMessage = byId('load-message');
const dashboard = byId('dashboard');
const retry = byId('retry');
const investigate = byId('investigate');
const unavailable = 'Unavailable';

let snapshot;

function calendarDate(value) {
  return new Date(`${value}T00:00:00Z`);
}

function formatMoney(cents) {
  return cents === null ? unavailable : moneyFormat.format(cents / 100);
}

function renderMetrics(summary, hasRows) {
  byId('request-count').textContent = hasRows ? countFormat.format(summary.requests) : unavailable;
  byId('error-rate').textContent = summary.errorRate === null ? unavailable : percentFormat.format(summary.errorRate);
  byId('error-count').textContent = hasRows ? `${countFormat.format(summary.errors)} failed requests` : 'No observed traffic';
  byId('spend').textContent = formatMoney(summary.recordedSpendCents);
  byId('cost-coverage').textContent = `${summary.costRows} of ${summary.acceptedRows} records have usable cost`;
  byId('row-coverage').textContent = `${summary.observedServiceDays} of ${summary.expectedServiceDays} service-days observed`;
}

function dailyRow(row) {
  const element = document.createElement('tr');
  const values = [
    dateFormat.format(calendarDate(row.date)),
    row.service,
    row.region,
    countFormat.format(row.requests),
    countFormat.format(row.errors),
    row.p95Ms === null ? unavailable : `${countFormat.format(row.p95Ms)} ms`,
    formatMoney(row.costCents),
  ];

  values.forEach((value, index) => {
    const cell = document.createElement('td');
    cell.textContent = value;
    cell.classList.toggle('numeric', index >= 3);
    cell.classList.toggle('unavailable', value === unavailable);
    element.append(cell);
  });
  return element;
}

function formatRange({ from, to }) {
  return dateFormat.formatRange(calendarDate(from), calendarDate(to));
}

function renderInvestigation(investigation, scope) {
  byId('investigation').hidden = !investigation;
  if (!investigation) return;
  const { service, previous, current, difference } = investigation;
  byId('investigation-title').textContent = `Rising error rate in ${service}`;
  const points = (difference * 100).toFixed(2);
  byId('investigation-detail').textContent = `Up ${points} percentage points, from ${percentFormat.format(previous.errorRate)} (${formatRange(previous)}) to ${percentFormat.format(current.errorRate)} (${formatRange(current)}).`;
  investigate.hidden = scope === service;
  investigate.textContent = `Investigate ${service}`;
}

function renderQuality({ conflicts, sourceGaps }, scope) {
  const belongsToScope = ({ service }) => scope === 'all' || service === scope;
  const describe = ({ date, service }) => `${service} on ${dateFormat.format(calendarDate(date))}`;
  const notes = [
    ...conflicts.filter(belongsToScope).map(entry =>
      `Conflicting source records were withheld for ${describe(entry)} (${entry.region}).`),
    ...sourceGaps.filter(belongsToScope).map(entry => `No source record for ${describe(entry)}.`),
  ];
  const items = notes.map(note => {
    const item = document.createElement('li');
    item.textContent = note;
    return item;
  });
  byId('quality-notes').replaceChildren(...items);
  byId('data-quality').hidden = notes.length === 0;
}

function renderSelection() {
  const scope = serviceFilter.value;
  const rows = scope === 'all' ? snapshot.rows : snapshot.rows.filter((row) => row.service === scope);
  const hasRows = rows.length > 0;

  const summary = snapshot.summaries[scope];
  renderMetrics(summary, hasRows);
  renderInvestigation(summary.investigation, scope);
  renderQuality(snapshot.quality, scope);
  const fragment = document.createDocumentFragment();
  for (const row of rows) fragment.append(dailyRow(row));
  byId('daily-rows').replaceChildren(fragment);
  byId('no-rows').hidden = hasRows;
  byId('records').hidden = !hasRows;
}

function renderSnapshot() {
  const { from, to } = snapshot.range;
  const asOf = byId('as-of');
  asOf.hidden = !to;
  if (to) asOf.textContent = `Data through ${dateFormat.format(calendarDate(to))}`;
  byId('reporting-period').textContent = from && to
    ? formatRange(snapshot.range)
    : 'No reporting dates available';

  serviceFilter.replaceChildren(new Option('All services', 'all'));
  for (const service of snapshot.services) serviceFilter.add(new Option(service, service));
  renderSelection();
  dashboard.hidden = false;
}

async function loadSnapshot({ focusOnSuccess = false } = {}) {
  loadState.hidden = false;
  dashboard.hidden = true;
  retry.hidden = !focusOnSuccess;
  retry.disabled = true;
  loadMessage.textContent = 'Loading service usage…';

  try {
    const response = await fetch('/api/usage');
    if (!response.ok) throw new Error(`Usage API returned ${response.status}`);
    snapshot = await response.json();
    renderSnapshot();
    loadState.hidden = true;
    if (focusOnSuccess) serviceFilter.focus();
  } catch {
    loadMessage.textContent = 'Service usage could not be loaded. Try again.';
    retry.hidden = false;
    retry.disabled = false;
    if (focusOnSuccess) retry.focus();
  }
}

serviceFilter.addEventListener('change', renderSelection);
investigate.addEventListener('click', () => {
  serviceFilter.value = snapshot.summaries[serviceFilter.value].investigation.service;
  renderSelection();
  const dailyTitle = byId('daily-title');
  dailyTitle.focus({ preventScroll: true });
  dailyTitle.scrollIntoView({ block: 'start' });
});
retry.addEventListener('click', () => loadSnapshot({ focusOnSuccess: true }));
loadSnapshot();
