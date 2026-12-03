const dayMilliseconds = 86_400_000;
const weekDays = 7;
const minimumIncrease = 0.005;

// A query the caller got wrong, as opposed to bad source data. The HTTP layer
// maps this to 400 and everything else to 500, so the two never blur together.
export class UsageRangeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageRangeError';
  }
}

export function isCalendarDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

function canonicalRow(raw, index) {
  const service = typeof raw?.service === 'string' ? raw.service.trim().toLowerCase() : '';
  const region = typeof raw?.region === 'string' ? raw.region.trim() : '';
  if (!isCalendarDate(raw?.date) || !service || service === 'all' || !region) {
    throw new Error(`Row ${index + 1} needs a valid calendar date, service, and region.`);
  }
  if (!Number.isSafeInteger(raw.requests) || raw.requests < 0
    || !Number.isSafeInteger(raw.errors) || raw.errors < 0 || raw.errors > raw.requests) {
    throw new Error(`Row ${index + 1} needs valid request and error counts.`);
  }
  return { ...raw, service, region };
}

function sameMetrics(first, second) {
  return first.requests === second.requests && first.errors === second.errors
    && first.p95_ms === second.p95_ms && first.cost_usd === second.cost_usd;
}

function cleanRows(rawRows) {
  const groups = new Map();
  for (const row of rawRows) {
    const key = JSON.stringify([row.date, row.service, row.region]);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { first: row, conflicted: false });
    } else if (!sameMetrics(group.first, row)) {
      group.conflicted = true;
    }
  }
  const rows = [];
  const conflicts = [];
  for (const { first, conflicted } of groups.values()) {
    if (conflicted) {
      const { date, service, region } = first;
      conflicts.push({ date, service, region });
    } else {
      rows.push(displayRow(first));
    }
  }
  rows.sort((a, b) => b.date.localeCompare(a.date)
    || a.service.localeCompare(b.service) || a.region.localeCompare(b.region));
  return { rows, conflicts };
}

function displayRow(row) {
  const { date, service, region, requests, errors, p95_ms: latency, cost_usd: cost } = row;
  const cents = Number.isFinite(cost) && cost >= 0 ? Math.round(cost * 100) : NaN;
  return {
    date, service, region, requests, errors,
    p95Ms: Number.isFinite(latency) && latency >= 0 ? latency : null,
    costCents: Number.isSafeInteger(cents) ? cents : null,
  };
}

function summarize(rows, expectedServiceDays) {
  const totals = {
    requests: 0,
    errors: 0,
    costRows: 0,
    acceptedRows: rows.length,
  };
  const serviceDays = new Set();
  let spend = 0;
  for (const row of rows) {
    totals.requests += row.requests;
    totals.errors += row.errors;
    serviceDays.add(JSON.stringify([row.date, row.service]));
    if (row.costCents !== null) {
      spend += row.costCents;
      totals.costRows++;
    }
  }
  return {
    ...totals,
    errorRate: totals.requests === 0 ? null : totals.errors / totals.requests,
    recordedSpendCents: totals.costRows === 0 ? null : spend,
    observedServiceDays: serviceDays.size,
    expectedServiceDays,
  };
}

function comparisonWeeks(lastDate) {
  const dateAt = daysAgo => new Date(Date.parse(lastDate) - daysAgo * dayMilliseconds)
    .toISOString().slice(0, 10);
  return {
    previous: { from: dateAt(2 * weekDays - 1), to: dateAt(weekDays) },
    current: { from: dateAt(weekDays - 1), to: lastDate },
  };
}

function compareWeeks(service, rows, weeks) {
  const previous = summarize(rows.filter(row => row.date >= weeks.previous.from
    && row.date <= weeks.previous.to), weekDays);
  const current = summarize(rows.filter(row => row.date >= weeks.current.from
    && row.date <= weeks.current.to), weekDays);
  if (previous.observedServiceDays !== weekDays || current.observedServiceDays !== weekDays
    || previous.errorRate === null || current.errorRate === null) return;

  const difference = current.errorRate - previous.errorRate;
  // Account for rounding when subtracting rates exactly at the threshold.
  if (difference + Number.EPSILON < minimumIncrease) return;
  return {
    service,
    previous: { ...weeks.previous, errorRate: previous.errorRate },
    current: { ...weeks.current, errorRate: current.errorRate },
    difference,
  };
}

function findSourceGaps(rows, services, range) {
  const observed = new Set(rows.map(row => JSON.stringify([row.date, row.service])));
  const gaps = [];
  const last = Date.parse(range.to);
  for (let time = Date.parse(range.from); time <= last; time += dayMilliseconds) {
    const date = new Date(time).toISOString().slice(0, 10);
    for (const service of services) {
      if (!observed.has(JSON.stringify([date, service]))) gaps.push({ date, service });
    }
  }
  return gaps;
}

// Every calendar day in the window counts, not only days that produced
// records. A range of one day over eight services expects eight service-days
// even when seven of them reported nothing.
function dateSpan(range) {
  if (range.from === null || range.to === null) return 0;
  return (Date.parse(range.to) - Date.parse(range.from)) / dayMilliseconds + 1;
}

function resolveRange(bounds, { from, to }) {
  if (from === undefined && to === undefined) return bounds;
  if (from === undefined || to === undefined) {
    throw new UsageRangeError('Supply both from and to, or neither.');
  }
  if (!isCalendarDate(from) || !isCalendarDate(to)) {
    throw new UsageRangeError('from and to must be YYYY-MM-DD calendar dates.');
  }
  if (from > to) throw new UsageRangeError('from must be on or before to.');
  if (bounds.from === null) throw new UsageRangeError('There is no usage data to range over.');
  if (from < bounds.from || to > bounds.to) {
    throw new UsageRangeError(`from and to must fall within ${bounds.from} to ${bounds.to}.`);
  }
  return { from, to };
}

export function buildSnapshot(raw, options = {}) {
  if (!Array.isArray(raw)) throw new Error('Expected an array of daily usage records.');
  const canonical = raw.map(canonicalRow);
  // The service list and the bounds come from the whole dataset, never the
  // requested window, so a narrow range still reports every service and every
  // absent service-day instead of silently shrinking the fleet.
  const services = [...new Set(canonical.map(({ service }) => service))].sort();
  const dates = [...new Set(canonical.map(({ date }) => date))].sort();
  const bounds = { from: dates[0] ?? null, to: dates.at(-1) ?? null };
  const range = resolveRange(bounds, options);
  const days = dateSpan(range);

  const { rows: cleaned, conflicts } = cleanRows(canonical);
  const inRange = row => range.from === null
    || (row.date >= range.from && row.date <= range.to);
  const rows = cleaned.filter(inRange);
  const weeks = range.to ? comparisonWeeks(range.to) : null;
  const serviceSummaries = services.map(service => {
    const scopedRows = rows.filter(row => row.service === service);
    const summary = summarize(scopedRows, days);
    const investigation = compareWeeks(service, scopedRows, weeks);
    if (investigation) summary.investigation = investigation;
    return [service, summary];
  });
  const fleet = summarize(rows, days * services.length);
  // Stable sorting preserves the alphabetical service order on ties.
  const [largestIncrease] = serviceSummaries.map(([, summary]) => summary.investigation)
    .filter(Boolean).sort((a, b) => b.difference - a.difference);
  if (largestIncrease) fleet.investigation = largestIncrease;
  const summaries = Object.fromEntries([['all', fleet], ...serviceSummaries]);
  const quality = {
    conflicts: conflicts.filter(inRange),
    sourceGaps: findSourceGaps(canonical, services, range),
  };
  return { range, bounds, services, rows, summaries, quality };
}
