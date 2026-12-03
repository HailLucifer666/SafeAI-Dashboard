(() => {
  'use strict';

  const byId = (id) => document.getElementById(id);
  const dashboard = byId('dashboard');
  const loadState = byId('load-state');
  const loadMessage = byId('load-message');
  const retry = byId('retry');
  const select = byId('service');
  const rangeSelect = byId('range');
  const rangeFrom = byId('range-from');
  const rangeTo = byId('range-to');
  const rangeRetry = byId('range-retry');
  const recordSearch = byId('record-search');
  const searchClear = byId('record-search-clear');
  const qualityBlock = byId('quality-block');
  const statusChip = byId('status-chip');
  const liveRegion = byId('range-status');
  const toolsNote = byId('tools-note');

  const reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reduced = () => reduceQuery.matches;

  const nf = new Intl.NumberFormat('en-US');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
  const pct = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const pct1 = new Intl.NumberFormat('en-US', { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const dateShort = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
  const dateLong = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
  const rangeText = (formatter, from, to) => formatter.formatRange(from, to).replace(/\s*[–—]\s*/, '-');

  const DAY = 86400000;
  const dateFrom = (value) => new Date(`${value}T00:00:00Z`);
  function calendarDates({ from, to }) {
    const list = [];
    if (!from || !to) return list;
    for (let time = Date.parse(from); time <= Date.parse(to); time += DAY) {
      list.push(new Date(time).toISOString().slice(0, 10));
    }
    return list;
  }
  const shiftDate = (value, days) => new Date(Date.parse(value) + days * DAY).toISOString().slice(0, 10);
  const dayCount = ({ from, to }) => Math.round((Date.parse(to) - Date.parse(from)) / DAY) + 1;
  const COLORS = ['#a78bfa', '#8b5cf6', '#7c5cff', '#6366f1', '#4f46e5', '#3b82f6', '#22d3ee', '#94a3b8'];

  let snapshot;
  let bounds = { from: null, to: null };
  let dates = [];
  let selected = 'all';
  let query = '';
  let metricIndex = 0;
  let activeCol = -1;
  let metrics = [];
  let heatPosition = { service: null, date: null };
  let introTimer;
  let inFlight;
  let loadToken = 0;
  let pendingState = null;

  const rowsFor = (scope) => (scope === 'all' ? snapshot.rows : snapshot.rows.filter((row) => row.service === scope));
  const summaryFor = (scope) => snapshot.summaries[scope];
  const serviceLabel = (service) => service.charAt(0).toUpperCase() + service.slice(1);

  function announce(message) {
    liveRegion.textContent = message;
  }

  // Every whitespace-separated token has to match one of the row's identifying
  // fields. That lets an evidence link say "search ap-southeast-1 2026-10-30"
  // and land on exactly that record, while a single word still filters broadly.
  function recordRows() {
    const rows = rowsFor(selected);
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return rows;
    return rows.filter((row) => {
      const haystack = `${row.service} ${row.region} ${row.date} `
        + `${dateLong.format(dateFrom(row.date))} ${dateShort.format(dateFrom(row.date))}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  function aggregateByDate(rows) {
    const map = new Map();
    for (const row of rows) {
      let entry = map.get(row.date);
      if (!entry) {
        entry = { requests: 0, errors: 0, p95: [], costCents: 0, costRows: 0 };
        map.set(row.date, entry);
      }
      entry.requests += row.requests;
      entry.errors += row.errors;
      if (row.p95Ms !== null) entry.p95.push(row.p95Ms);
      if (row.costCents !== null) {
        entry.costCents += row.costCents;
        entry.costRows += 1;
      }
    }
    return map;
  }

  function dailySeries(rows) {
    const map = aggregateByDate(rows);
    return dates.map((date) => {
      const entry = map.get(date);
      if (!entry) return { date, requests: null, errors: null, rate: null, p95: null, spend: null };
      return {
        date,
        requests: entry.requests,
        errors: entry.errors,
        rate: entry.requests ? entry.errors / entry.requests : null,
        p95: median(entry.p95),
        spend: entry.costRows ? entry.costCents : null,
      };
    });
  }

  function weekComparison(rows) {
    if (dates.length < 14) return null;
    const previousDates = dates.slice(-14, -7);
    const currentDates = dates.slice(-7);
    const map = aggregateByDate(rows);
    const complete = (windowDates) => windowDates.every((date) => map.has(date));
    if (!complete(previousDates) || !complete(currentDates)) return null;
    const total = (windowDates) => windowDates.reduce((acc, date) => {
      const entry = map.get(date);
      acc.req += entry.requests;
      acc.err += entry.errors;
      acc.cost += entry.costCents;
      acc.costRows += entry.costRows;
      return acc;
    }, { req: 0, err: 0, cost: 0, costRows: 0 });
    const previous = total(previousDates);
    const current = total(currentDates);
    if (!previous.req || !current.req) return null;
    return {
      previous,
      current,
      previousRate: previous.err / previous.req,
      currentRate: current.err / current.req,
    };
  }

  function windowDelta(rows) {
    const comparison = weekComparison(rows);
    if (!comparison) return null;
    return {
      requests: ((comparison.current.req - comparison.previous.req) / comparison.previous.req) * 100,
      rate: (comparison.currentRate - comparison.previousRate) * 100,
      spend: comparison.previous.cost > 0 && comparison.current.costRows > 0
        ? ((comparison.current.cost - comparison.previous.cost) / comparison.previous.cost) * 100
        : null,
    };
  }

  function p95Delta(series) {
    const end = series.length - 1;
    const prev = series.slice(end - 13, end - 6).map((point) => point.p95).filter((value) => value !== null);
    const cur = series.slice(end - 6).map((point) => point.p95).filter((value) => value !== null);
    if (prev.length !== 7 || cur.length !== 7) return null;
    const a = median(prev);
    const b = median(cur);
    if (!a) return null;
    return ((b - a) / a) * 100;
  }

  function niceMax(max) {
    if (!(max > 0)) return 1;
    const power = Math.pow(10, Math.floor(Math.log10(max)));
    for (const multiple of [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10]) {
      if (multiple * power >= max) return multiple * power;
    }
    return 10 * power;
  }

  function fill(values, top, rows) {
    return values.map((value) => (value <= 0 ? 0 : Math.min(rows, Math.max(1, Math.round((value / top) * rows)))));
  }

  function compactMoney(cents) {
    return `$${compact.format(cents / 100)}`;
  }

  function signedPct(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : value < 0 ? '−' : '±';
    return `${sign}${Math.abs(value).toFixed(1)}%`;
  }

  function signedPts(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    const sign = value > 0 ? '+' : value < 0 ? '−' : '±';
    return `${sign}${Math.abs(value).toFixed(2)} pts`;
  }

  /* ---------------- intro ---------------- */

  // Headline values are painted exact on the first frame; only the charts
  // fill. Counting numbers up from zero would show a false reading for most of
  // a second, and the page's job is to be read, not to perform.
  function startIntro() {
    if (!dates.length || reduced()) return;
    dashboard.classList.add('is-intro');
    clearTimeout(introTimer);
    introTimer = setTimeout(cancelIntro, 960);
  }

  function cancelIntro() {
    clearTimeout(introTimer);
    dashboard.classList.remove('is-intro');
  }

  function coverageRatio({ observedServiceDays, expectedServiceDays }) {
    return expectedServiceDays ? observedServiceDays / expectedServiceDays : null;
  }

  function renderHeadlineNumbers(summary) {
    const fleet = summaryFor('all');
    const values = [
      [byId('stat-requests'), summary.acceptedRows ? summary.requests : null, (value) => nf.format(Math.round(value))],
      [byId('stat-rate'), summary.errorRate, pct.format],
      [byId('stat-spend'), summary.recordedSpendCents === null ? null : summary.recordedSpendCents / 100, money.format],
      [byId('gauge-value'), coverageRatio(fleet), pct1.format],
      [byId('donut-total'), fleet.acceptedRows ? fleet.requests : null, compact.format],
    ];
    for (const [element, value, formatter] of values) {
      element.textContent = value === null ? '—' : formatter(value);
    }
  }

  function setDelta(el, value, unit, autoTone) {
    el.classList.remove('good', 'bad');
    if (value === null || value === undefined || !Number.isFinite(value)) {
      el.textContent = '—';
      el.title = 'Comparison unavailable';
      return;
    }
    const sign = value > 0 ? '+' : value < 0 ? '−' : '±';
    el.textContent = unit === 'pts'
      ? `${sign}${Math.abs(value).toFixed(2)} pts`
      : `${sign}${Math.abs(value).toFixed(1)}%`;
    el.title = 'Last 7 days vs prior 7 days';
    if (autoTone) {
      if (value > 0.0001) el.classList.add('bad');
      else if (value < -0.0001) el.classList.add('good');
    }
  }

  function icon(name) {
    const paths = {
      activity: 'M4 18l5-6 4 3 7-9',
      alert: 'M12 9v4M12 17h.01M10.3 3.9L2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z',
      clock: 'M12 8v5l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z',
      card: 'M3 6h18v13H3zM3 10h18M7 15h3',
      info: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 10v6M12 7h.01',
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[name] || paths.activity}"/></svg>`;
  }

  /* ---------------- KPI ---------------- */

  function renderKpis(summary, rows) {
    const delta = windowDelta(rows);

    setDelta(byId('delta-requests'), delta ? delta.requests : null, 'pct', false);
    setDelta(byId('delta-rate'), delta ? delta.rate : null, 'pts', true);
    setDelta(byId('delta-spend'), delta ? delta.spend : null, 'pct', false);

    byId('note-requests').textContent = `${nf.format(summary.acceptedRows)} accepted rows · ${dates.length} days`;
    byId('note-rate').textContent = summary.acceptedRows ? `${nf.format(summary.errors)} failed requests` : 'No observed traffic';
    byId('note-spend').textContent = `${summary.costRows} of ${summary.acceptedRows} rows usable`;
    statusChip.textContent = `${summary.observedServiceDays} / ${summary.expectedServiceDays} service-days`;
  }

  /* ---------------- cell-column trend ---------------- */

  function buildMetrics(scope) {
    const rows = rowsFor(scope);
    const series = dailySeries(rows);
    const summary = summaryFor(scope);
    const delta = windowDelta(rows);
    const p95Values = rows.map((row) => row.p95Ms).filter((value) => value !== null);
    const p95Summary = median(p95Values);
    const p95Change = delta ? p95Delta(series) : null;

    const metric = (key, label, values, summaryText, deltaText, tone, fmt, tick, missingText, iconName) => ({
      key, label, values, summary: summaryText, deltaText, tone, fmt, tick, missingText, icon: iconName,
    });

    return [
      metric('requests', 'Requests', series.map((point) => point.requests),
        summary.acceptedRows ? nf.format(summary.requests) : '—',
        delta ? signedPct(delta.requests) : '—',
        'flat',
        (value) => nf.format(Math.round(value)),
        (value) => compact.format(value).replace('.0', ''),
        'No usable record', 'activity'),
      metric('rate', 'Error rate', series.map((point) => point.rate),
        summary.errorRate === null ? '—' : pct.format(summary.errorRate),
        delta ? signedPts(delta.rate) : '—',
        delta && delta.rate > 0.0001 ? 'bad' : delta && delta.rate < -0.0001 ? 'good' : 'flat',
        (value) => pct.format(value),
        (value) => pct1.format(value),
        'Error rate unavailable', 'alert'),
      metric('p95', 'p95 latency', series.map((point) => point.p95),
        p95Summary === null ? '—' : `${nf.format(Math.round(p95Summary))} ms`,
        p95Change === null ? '—' : signedPct(p95Change),
        p95Change === null ? 'flat' : p95Change > 0.1 ? 'bad' : p95Change < -0.1 ? 'good' : 'flat',
        (value) => `${nf.format(Math.round(value))} ms`,
        (value) => `${Math.round(value)} ms`,
        'No usable p95 that day', 'clock'),
      metric('spend', 'Recorded spend', series.map((point) => point.spend),
        summary.recordedSpendCents === null ? '—' : money.format(summary.recordedSpendCents / 100),
        delta ? signedPct(delta.spend) : '—',
        'flat',
        (value) => money.format(value / 100),
        (value) => compactMoney(value),
        'No usable cost that day', 'card'),
    ];
  }

  function dateTicks() {
    return dates.map((_, index) => index)
      .filter((index) => index % 5 === 0 || index === dates.length - 1);
  }

  function renderTrendAxis() {
    byId('trend-x').innerHTML = dateTicks().map((index, tick, ticks) => {
      const left = (((index + 0.5) / dates.length) * 100).toFixed(2);
      const transform = index === 0
        ? 'translateX(0)'
        : index === dates.length - 1
          ? 'translateX(-100%)'
          : 'translateX(-50%)';
      return `<span class="${tick % 2 && tick < ticks.length - 1 ? 'minor-tick' : ''}" style="left:${left}%;transform:${transform}">${dateShort.format(dateFrom(dates[index]))}</span>`;
    }).join('') + '<span class="cct-pin" id="trend-pin"></span>';
  }

  function renderTrend() {
    const m = metrics[metricIndex];
    if (!m) return;
    byId('trend-badge').textContent = m.label;
    byId('trend-panel').setAttribute('aria-labelledby', `trend-tab-${metricIndex}`);
    const range = dates.length ? rangeText(dateShort, dateFrom(dates[0]), dateFrom(dates.at(-1))) : 'No reporting dates available';
    byId('trend-subtitle').textContent = m.key === 'p95'
      ? `Daily median of reported p95 values · ${range}`
      : `Daily values · ${range}`;

    const top = niceMax(Math.max(0, ...m.values.filter((value) => value !== null)));
    const levels = m.values.map((value) => (value === null ? 0 : fill([value], top, 12)[0]));

    byId('trend-y').innerHTML = [1, 0.75, 0.5, 0.25].map((fraction) => (
      `<span style="top:${(1 - fraction) * 100}%">${m.tick(top * fraction)}</span>`
    )).join('');

    byId('trend-cols').innerHTML = m.values.map((value, column) => {
      const level = levels[column];
      const missing = value === null;
      const cells = Array.from({ length: 12 }, (_, row) => {
        const classes = 'cct-cell'
          + (row < level ? ' on' : '')
          + (row === level - 1 && level < 12 ? ' cap' : '');
        return `<span class="${classes}"></span>`;
      }).join('');
      return `<div class="cct-col${column === activeCol ? ' act' : ''}${missing ? ' missing' : ''}" data-col="${column}">${cells}</div>`;
    }).join('');

    byId('trend-cols').querySelectorAll('.cct-col').forEach((column) => {
      column.addEventListener('pointerenter', () => {
        activeCol = Number(column.dataset.col);
        updateTrendHover();
      });
      column.addEventListener('pointerdown', () => {
        activeCol = Number(column.dataset.col);
        updateTrendHover();
      });
    });

    updateTrendHover();
    const trendLabel = m.key === 'p95' ? 'Daily median of reported p95 values' : m.label;
    byId('trend-plot').setAttribute('aria-label', `${trendLabel}. ` + (dates.length ? dates.map((date, index) => (
      `${dateShort.format(dateFrom(date))}: ${m.values[index] === null ? m.missingText : m.fmt(m.values[index])}`
    )).join('. ') : 'No reporting dates available'));
    renderTrendTabs();
  }

  function updateTrendHover() {
    const chart = byId('trend-chart');
    const line = byId('trend-line');
    const tip = byId('trend-tip');
    const pin = byId('trend-pin');
    byId('trend-cols').querySelector('.act')?.classList.remove('act');
    if (activeCol < 0 || activeCol >= dates.length) {
      chart.classList.remove('hot');
      return;
    }
    const m = metrics[metricIndex];
    const value = m.values[activeCol];
    const missing = value === null;
    const top = niceMax(Math.max(0, ...m.values.filter((item) => item !== null)));
    const level = missing ? 0 : fill([value], top, 12)[0];
    const position = ((activeCol + 0.5) / m.values.length) * 100;

    byId('trend-cols').children[activeCol].classList.add('act');
    chart.classList.add('hot');
    line.style.left = `${position}%`;
    pin.style.left = `${position}%`;
    pin.textContent = dateShort.format(dateFrom(dates[activeCol]));
    tip.style.left = `${position}%`;
    tip.style.top = `clamp(26px, ${(1 - level / 12) * 100}%, calc(100% - 26px))`;
    tip.classList.toggle('flip', position > 66);
    tip.innerHTML = `<div class="cct-tip-d">${dateLong.format(dateFrom(dates[activeCol]))}</div><div class="cct-tip-v"><i></i>${missing ? m.missingText : m.fmt(value)}</div>`;
  }

  function renderTrendTabs() {
    const tabs = byId('trend-tabs');
    tabs.innerHTML = metrics.map((m, index) => `
      <button type="button" role="tab" id="trend-tab-${index}" aria-controls="trend-panel" aria-selected="${index === metricIndex}" tabindex="${index === metricIndex ? 0 : -1}" class="cct-tab" data-i="${index}">
        <span class="cct-tl"><span class="cct-ic">${icon(m.icon)}</span>${m.label}</span>
        <span class="cct-tv">${m.summary}</span>
        <span class="cct-td"><span class="${m.tone === 'good' ? 'cct-good' : m.tone === 'bad' ? 'cct-bad' : 'cct-flat'}">${m.deltaText}</span> vs. prior 7 days</span>
      </button>`
    ).join('') + `<span class="cct-ind" style="--k:${metricIndex}" aria-hidden="true"></span>`;

    tabs.querySelectorAll('.cct-tab').forEach((button) => {
      button.addEventListener('click', () => setMetric(Number(button.dataset.i), true));
    });
    tabs.onkeydown = (event) => {
      if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? metrics.length - 1
        : (metricIndex + (event.key === 'ArrowRight' ? 1 : metrics.length - 1)) % metrics.length;
      setMetric(next, true);
    };
  }

  function setMetric(index, focus) {
    cancelIntro();
    highlightComparison(false);
    metricIndex = index;
    activeCol = -1;
    renderTrend();
    if (focus) {
      const button = byId('trend-tabs').querySelector(`[data-i="${index}"]`);
      if (button) button.focus();
    }
  }

  /* ---------------- comparison ---------------- */

  const comparisonUnavailable = 'Comparison unavailable. Two complete seven-day windows with traffic are required.';

  function highlightComparison(on) {
    byId('comparison').classList.toggle('is-highlighted', on);
    byId('week-current').classList.toggle('is-highlighted', on);
  }

  function comparisonNote(comparison) {
    if (selected === 'all') {
      const service = summaryFor('all').investigation?.service;
      const serviceComparison = service ? weekComparison(rowsFor(service)) : null;
      if (serviceComparison) {
        const added = serviceComparison.current.err - serviceComparison.previous.err;
        const rest = (comparison.current.err - serviceComparison.current.err) - (comparison.previous.err - serviceComparison.previous.err);
        const addedText = added >= 0 ? `added ${nf.format(added)}` : `reduced by ${nf.format(Math.abs(added))}`;
        const restText = rest >= 0 ? `added ${nf.format(rest)}` : `reduced by ${nf.format(Math.abs(rest))}`;
        return `${serviceLabel(service)} ${addedText} errors week over week. All other services ${restText}.`;
      }
      return `Error rate moved from ${pct.format(comparison.previousRate)} to ${pct.format(comparison.currentRate)}.`;
    }
    const previousRate = pct.format(comparison.previousRate);
    const currentRate = pct.format(comparison.currentRate);
    if (previousRate === currentRate) {
      return `The error rate rounds to ${currentRate} in both weeks.`;
    }
    const delta = (comparison.currentRate - comparison.previousRate) * 100;
    const sign = delta > 0 ? '+' : '−';
    const direction = delta > 0 ? 'increased' : 'decreased';
    const change = Math.abs(delta) < 0.01 ? 'less than 0.01 pts' : `${sign}${Math.abs(delta).toFixed(2)} pts`;
    return `Error rate ${direction} from ${previousRate} to ${currentRate} (${change}).`;
  }

  function renderComparison() {
    const rows = rowsFor(selected);
    const comparison = weekComparison(rows);
    byId('compare-badge').textContent = selected === 'all' ? 'All services' : selected;
    const previousBar = byId('bar-prev');
    const currentBar = byId('bar-cur');
    const note = byId('compare-note');
    note.innerHTML = `${icon('info')}<span></span>`;

    if (!comparison) {
      previousBar.style.width = '0%';
      currentBar.style.width = '0%';
      byId('val-prev').textContent = '—';
      byId('val-cur').textContent = '—';
      note.lastElementChild.textContent = comparisonUnavailable;
    } else {
      const max = Math.max(comparison.previousRate, comparison.currentRate, 0.0001);
      previousBar.style.width = `${(comparison.previousRate / max) * 100}%`;
      currentBar.style.width = `${(comparison.currentRate / max) * 100}%`;
      byId('val-prev').textContent = pct.format(comparison.previousRate);
      byId('val-cur').textContent = pct.format(comparison.currentRate);
      note.lastElementChild.textContent = comparisonNote(comparison);
    }

    const series = dailySeries(rows).slice(-14);
    const values = series.map((point) => point.rate);
    const width = 260;
    const height = 64;
    const pad = 5;
    const max = Math.max(0.001, ...values.filter((value) => value !== null));
    const step = (width - pad * 2) / Math.max(1, values.length - 1);
    const x = (index) => pad + index * step;
    const y = (value) => height - pad - (value / max) * (height - pad * 2);
    const segments = [];
    let current = [];
    values.forEach((value, index) => {
      if (value === null) {
        if (current.length) { segments.push(current); current = []; }
      } else {
        current.push({ x: x(index), y: y(value) });
      }
    });
    if (current.length) segments.push(current);
    const line = segments.map((segment) => segment.map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ')).join(' ');
    const area = segments.map((segment) => (
      `M${segment[0].x.toFixed(1)} ${height - pad} `
      + segment.map((point) => `L${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(' ')
      + ` L${segment[segment.length - 1].x.toFixed(1)} ${height - pad} Z`
    )).join(' ');
    const windowMarkup = values.length === 14
      ? `<rect class="cs-window" x="${x(7).toFixed(1)}" y="${pad}" width="${(x(13) - x(7)).toFixed(1)}" height="${height - pad * 2}"></rect>`
      : '';
    const axis = document.querySelector('.cs-axis');
    const axisIndexes = [...new Set([0, Math.min(6, series.length - 1), series.length - 1])];
    axis.replaceChildren(...axisIndexes.filter((index) => series[index]).map((index) => {
      const label = document.createElement('span');
      label.textContent = dateShort.format(dateFrom(series[index].date));
      return label;
    }));
    byId('compare-svg').innerHTML = `${windowMarkup}<path class="cs-area" d="${area}"></path><path class="cs-line" d="${line}" vector-effect="non-scaling-stroke"></path>`;
    const deltaPts = comparison ? (comparison.currentRate - comparison.previousRate) * 100 : null;
    const deltaEl = byId('compare-delta');
    deltaEl.textContent = deltaPts === null ? '—' : `${deltaPts >= 0 ? '+' : '−'}${Math.abs(deltaPts).toFixed(2)} pts`;
    deltaEl.className = deltaPts === null ? '' : deltaPts > 0.0001 ? 'bad-delta' : deltaPts < -0.0001 ? 'good-delta' : '';
  }

  /* ---------------- finding ---------------- */

  // The page's lead answer. It reports the selected scope, and adds the fleet
  // attribution only when this service is the one driving the fleet movement.
  function attributionSentence(service) {
    const fleetWeeks = weekComparison(snapshot.rows);
    const serviceWeeks = weekComparison(rowsFor(service));
    if (!fleetWeeks || !serviceWeeks) return '';
    const net = fleetWeeks.current.err - fleetWeeks.previous.err;
    const added = serviceWeeks.current.err - serviceWeeks.previous.err;
    if (net <= 0) return `${serviceLabel(service)} added ${nf.format(added)} errors while the fleet total did not rise.`;
    return `${serviceLabel(service)} added ${nf.format(added)} of the fleet's ${nf.format(net)} net new errors (${pct1.format(added / net)}).`;
  }

  function renderFinding(summary) {
    const card = byId('finding');
    const investigation = summary.investigation;
    const deltaEl = byId('finding-delta');
    const attribution = byId('finding-attribution');
    const cta = byId('finding-cta');

    if (!investigation) {
      const comparable = selected === 'all'
        ? snapshot.services.some((service) => weekComparison(rowsFor(service)) !== null)
        : weekComparison(rowsFor(selected)) !== null;
      card.classList.add('neutral');
      byId('finding-title').textContent = comparable ? 'No degradation detected' : 'Comparison unavailable';
      byId('finding-copy').textContent = comparable
        ? (selected === 'all'
          ? 'No service with two complete seven-day windows crossed the 0.50-point error rate threshold in this range.'
          : 'This service stayed below the 0.50-point threshold in this range.')
        : 'Two complete seven-day windows with traffic are required for at least one service in this scope.';
      attribution.hidden = true;
      deltaEl.textContent = 'No high-confidence increase';
      deltaEl.classList.add('quiet');
      byId('finding-weeks').textContent = '';
      cta.hidden = true;
      return;
    }

    card.classList.remove('neutral');
    deltaEl.classList.remove('quiet');
    byId('finding-title').textContent = `${serviceLabel(investigation.service)} error rate is rising`;
    byId('finding-copy').textContent = `Error rate rose from ${pct.format(investigation.previous.errorRate)} to ${pct.format(investigation.current.errorRate)} across two complete weeks.`;
    deltaEl.textContent = `+${(investigation.difference * 100).toFixed(2)} points`;
    byId('finding-weeks').textContent = `${rangeText(dateShort, dateFrom(investigation.previous.from), dateFrom(investigation.previous.to))} → ${rangeText(dateShort, dateFrom(investigation.current.from), dateFrom(investigation.current.to))}`;
    cta.hidden = false;
    cta.textContent = `Show the ${investigation.service} error rate trend`;

    const fleetInvestigation = summaryFor('all').investigation;
    const sentence = fleetInvestigation && fleetInvestigation.service === investigation.service
      ? attributionSentence(investigation.service) : '';
    attribution.textContent = sentence;
    attribution.hidden = !sentence;
  }

  /* ---------------- donut ---------------- */

  function selectDonutService(service) {
    selectService(service);
    [...byId('donut-legend').querySelectorAll('button')]
      .find((control) => control.dataset.service === service).focus({ preventScroll: true });
  }

  function renderDonut() {
    const total = snapshot.summaries.all.requests;
    const radius = 70;
    const circumference = 2 * Math.PI * radius;
    const legend = document.createDocumentFragment();
    let offset = 0;
    let segments = '';
    const segmentServices = [];

    snapshot.services.forEach((service, index) => {
      const serviceSummary = snapshot.summaries[service];
      const share = total > 0 && serviceSummary.acceptedRows > 0 ? serviceSummary.requests / total : null;
      const length = (share ?? 0) * circumference;
      const color = COLORS[index % COLORS.length];
      const isSelected = selected === service;
      const dim = selected !== 'all' && !isSelected;
      if (length > 0) {
        segmentServices.push(service);
        const arcFill = Math.max(1, length - 3).toFixed(2);
        const arcGap = (circumference - length + 3).toFixed(2);
        segments += `<circle class="donut-seg" cx="100" cy="100" r="${radius}" fill="none" stroke="${color}" stroke-width="24"
          stroke-dasharray="${arcFill} ${arcGap}" stroke-dashoffset="${(-offset).toFixed(2)}"
          style="--arc-full:${circumference};--arc-fill:${arcFill};--arc-gap:${arcGap}"
          transform="rotate(-90 100 100)" opacity="${dim ? '0.18' : '1'}"></circle>`;
      }
      offset += length;

      const item = document.createElement('li');
      item.classList.toggle('sel', isSelected);
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.service = service;
      button.setAttribute('aria-pressed', String(isSelected));
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.backgroundColor = color;
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.textContent = service;
      const label = document.createElement('b');
      label.textContent = share === null ? 'Unavailable' : pct1.format(share);
      button.append(dot, name, label);
      item.append(button);
      legend.append(item);
      button.addEventListener('click', () => selectDonutService(service));
    });

    const svg = byId('donut-svg');
    svg.innerHTML = segments;
    [...svg.children].forEach((segment, index) => {
      segment.dataset.service = segmentServices[index];
    });
    byId('donut-legend').replaceChildren(legend);
  }

  /* ---------------- gauge ---------------- */

  function renderGauge() {
    const observed = snapshot.summaries.all.observedServiceDays;
    const expected = snapshot.summaries.all.expectedServiceDays;
    const ratio = coverageRatio(summaryFor('all'));
    const ticks = 24;
    const filled = Math.floor((ratio ?? 0) * ticks);
    const cx = 80;
    const cy = 80;
    const inner = 52;
    const outer = 64;
    let markup = '';
    for (let index = 0; index < ticks; index += 1) {
      const angle = (135 + (index / (ticks - 1)) * 270) * Math.PI / 180;
      const x1 = cx + Math.cos(angle) * inner;
      const y1 = cy + Math.sin(angle) * inner;
      const x2 = cx + Math.cos(angle) * outer;
      const y2 = cy + Math.sin(angle) * outer;
      markup += `<line class="gauge-tick ${index < filled ? 'filled' : ''}" style="--tick-index:${index}" x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}"></line>`;
    }
    byId('gauge').innerHTML = markup;
    const percent = ratio === null ? '—' : pct1.format(ratio);
    byId('gauge-note').textContent = `${observed} of ${expected} service-days`;
    byId('note-missing').textContent = nf.format(expected - observed);
    byId('note-cost').textContent = String(snapshot.summaries.all.costRows);
    byId('note-rows').textContent = String(snapshot.summaries.all.acceptedRows);
    byId('note-coverage').textContent = percent;
  }

  /* ---------------- heatmap ---------------- */

  function heatLevel(rate) {
    if (rate < 0.0025) return 'lvl1';
    if (rate < 0.005) return 'lvl2';
    if (rate < 0.01) return 'lvl3';
    if (rate < 0.02) return 'lvl4';
    if (rate < 0.035) return 'lvl5';
    return 'lvl6';
  }

  function moveHeatFocus(button) {
    const grid = byId('heat');
    const previous = grid.querySelector('.heat-cell[tabindex="0"]');
    if (previous) previous.tabIndex = -1;
    button.tabIndex = 0;
    heatPosition = { service: button.dataset.service, date: button.dataset.date };
    button.focus();
  }

  function handleHeatKey(event, serviceIndex, dateIndex, buttons) {
    switch (event.key) {
      case 'ArrowLeft': dateIndex -= 1; break;
      case 'ArrowRight': dateIndex += 1; break;
      case 'ArrowUp': serviceIndex -= 1; break;
      case 'ArrowDown': serviceIndex += 1; break;
      case 'Home': dateIndex = 0; break;
      case 'End': dateIndex = dates.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const nextRow = Math.max(0, Math.min(snapshot.services.length - 1, serviceIndex));
    const nextCol = Math.max(0, Math.min(dates.length - 1, dateIndex));
    moveHeatFocus(buttons[nextRow][nextCol]);
  }

  function renderHeat() {
    const grid = byId('heat');
    const fragment = document.createDocumentFragment();
    const dateLabels = new Set(dateTicks());
    grid.style.setProperty('--heat-days', String(dates.length));
    byId('heat-subtitle').textContent = dates.length
      ? 'Hatched = unavailable rate '
      : 'No reporting dates available';

    const corner = document.createElement('span');
    corner.className = 'heat-corner';
    fragment.append(corner);
    dates.forEach((date, index) => {
      const label = document.createElement('span');
      label.className = 'heat-date';
      if (dateLabels.has(index)) label.textContent = String(dateFrom(date).getUTCDate());
      fragment.append(label);
    });

    const rowsByService = new Map(snapshot.services.map((service) => [service, []]));
    for (const row of snapshot.rows) rowsByService.get(row.service).push(row);
    const focusService = heatPosition.service ?? snapshot.services[0];
    const focusDate = heatPosition.date ?? dates[0];
    const buttons = [];
    snapshot.services.forEach((service, serviceIndex) => {
      const isSelected = selected === service;
      const dim = selected !== 'all' && !isSelected;
      const label = document.createElement('button');
      label.type = 'button';
      label.className = 'heat-label';
      label.classList.toggle('dim', dim);
      label.classList.toggle('sel', isSelected);
      label.dataset.service = service;
      label.setAttribute('aria-pressed', String(isSelected));
      label.textContent = service;
      label.addEventListener('click', () => {
        selectService(service);
        [...grid.querySelectorAll('.heat-label')]
          .find((control) => control.dataset.service === service).focus({ preventScroll: true });
      });
      fragment.append(label);

      const totals = aggregateByDate(rowsByService.get(service));
      buttons.push(dates.map((date, dateIndex) => {
        const entry = totals.get(date);
        const rate = entry?.requests ? entry.errors / entry.requests : null;
        const when = dateLong.format(dateFrom(date));
        const description = !entry ? 'no usable record' : rate === null
          ? 'error rate unavailable because there were no requests'
          : `${nf.format(entry.errors)} / ${nf.format(entry.requests)} errors (${pct.format(rate)})`;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `heat-cell ${rate === null ? 'none' : heatLevel(rate)}`;
        button.classList.toggle('dim', dim);
        button.dataset.service = service;
        button.dataset.date = date;
        button.tabIndex = service === focusService && date === focusDate ? 0 : -1;
        button.title = `${service} · ${when} · ${description}`;
        button.setAttribute('aria-label', `${service} ${when}: ${rate === null ? description : `${pct.format(rate)} error rate`}`);
        button.setAttribute('aria-pressed', String(isSelected));
        button.addEventListener('keydown', (event) => handleHeatKey(event, serviceIndex, dateIndex, buttons));
        button.addEventListener('click', () => {
          heatPosition = { service, date };
          selectService(service);
          grid.querySelector('.heat-cell[tabindex="0"]').focus({ preventScroll: true });
        });
        fragment.append(button);
        return button;
      }));
    });
    grid.replaceChildren(fragment);
  }

  /* ---------------- records ---------------- */

  function renderTable(rows, summary) {
    const tbody = byId('daily-rows');
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const tr = document.createElement('tr');
      const cells = [
        [dateLong.format(dateFrom(row.date)), ''],
        [row.service, 'mono'],
        [row.region, 'mono'],
        [nf.format(row.requests), 'mono numeric'],
        [nf.format(row.errors), 'mono numeric'],
        [row.p95Ms === null ? 'Unavailable' : `${nf.format(row.p95Ms)} ms`, `mono numeric${row.p95Ms === null ? ' unavailable' : ''}`],
        [row.costCents === null ? 'Unavailable' : money.format(row.costCents / 100), `mono numeric${row.costCents === null ? ' unavailable' : ''}`],
      ];
      for (const [text, className] of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        if (className) td.className = className;
        tr.append(td);
      }
      fragment.append(tr);
    }
    tbody.replaceChildren(fragment);

    const needle = query.trim();
    const scopeTotal = summary.acceptedRows;
    byId('row-count').textContent = needle
      ? `${nf.format(rows.length)} of ${nf.format(scopeTotal)} records match “${needle}” · ${summary.observedServiceDays} of ${summary.expectedServiceDays} service-days`
      : `${nf.format(rows.length)} records · ${summary.observedServiceDays} of ${summary.expectedServiceDays} service-days`;
    const empty = byId('no-rows');
    empty.hidden = rows.length > 0;
    empty.textContent = needle
      ? `No records match “${needle}”. Clear the search to see all ${nf.format(scopeTotal)} records.`
      : 'No usable daily records for this selection.';
    byId('records-table').hidden = rows.length === 0;
    searchClear.hidden = !needle;
  }

  /* ---------------- footer ---------------- */

  function qualityNotes() {
    const relevant = (entry) => selected === 'all' || entry.service === selected;
    const conflicts = snapshot.quality.conflicts.filter(relevant).map((entry) => `Conflicting source records withheld for ${entry.service} on ${dateLong.format(dateFrom(entry.date))} (${entry.region}).`);
    const gaps = snapshot.quality.sourceGaps.filter(relevant).map((entry) => `No source record for ${entry.service} on ${dateLong.format(dateFrom(entry.date))}.`);
    return [...conflicts, ...gaps];
  }

  function renderFooter(summary) {
    const notes = qualityNotes();
    const list = byId('quality-notes');
    list.replaceChildren(...notes.map((note) => {
      const item = document.createElement('li');
      item.textContent = note;
      return item;
    }));
    byId('coverage-note').textContent = `${summary.observedServiceDays} of ${summary.expectedServiceDays} service-days observed · ${summary.costRows} of ${summary.acceptedRows} accepted rows carry usable cost.`;
  }

  /* ---------------- copy brief ---------------- */

  // Plain text on purpose: it has to survive a paste into a chat, a ticket or a
  // mail client, and it has to carry the link that restores this exact view.
  function briefText() {
    const summary = summaryFor(selected);
    const lines = [
      `Fleet Health · ${rangeLabel(snapshot.range)}`,
      `Scope: ${selected === 'all' ? 'all services' : serviceLabel(selected)}`,
      `Requests: ${nf.format(summary.requests)} · Error rate: ${summary.errorRate === null ? 'unavailable' : pct.format(summary.errorRate)} · Recorded spend: ${summary.recordedSpendCents === null ? 'unavailable' : money.format(summary.recordedSpendCents / 100)}`,
    ];
    const investigation = summary.investigation;
    if (investigation) {
      const previous = rangeText(dateShort, dateFrom(investigation.previous.from), dateFrom(investigation.previous.to));
      const current = rangeText(dateShort, dateFrom(investigation.current.from), dateFrom(investigation.current.to));
      lines.push(`Finding: ${investigation.service} error rate rose from ${pct.format(investigation.previous.errorRate)} (${previous}) to ${pct.format(investigation.current.errorRate)} (${current}), +${(investigation.difference * 100).toFixed(2)} points.`);
      const attribution = attributionSentence(investigation.service);
      if (attribution) lines.push(`Attribution: ${attribution}`);
    } else {
      lines.push('Finding: no service in this scope crossed the 0.50-point threshold across two complete weeks.');
    }
    lines.push(`Coverage: ${summary.observedServiceDays} of ${summary.expectedServiceDays} service-days · ${summary.costRows} of ${summary.acceptedRows} accepted rows carry usable cost.`);
    const caveats = qualityNotes();
    if (caveats.length) lines.push(`Caveats: ${caveats.join(' ')}`);
    lines.push(`Link: ${location.href}`);
    return lines.join('\n');
  }

  function showBriefFallback(text) {
    const panel = byId('brief-fallback');
    panel.hidden = false;
    const field = byId('brief-text');
    field.value = text;
    field.focus();
    field.select();
    announce('The clipboard is unavailable. The brief is shown above the dashboard and selected, ready to copy.');
  }

  /* ---------------- regional activity ---------------- */

  const REGIONS = {
    'ap-south-1': { city: 'Mumbai', lat: 19.08, lon: 72.88 },
    'ap-southeast-1': { city: 'Singapore', lat: 1.35, lon: 103.82 },
    'eu-west-1': { city: 'Ireland', lat: 53.35, lon: -6.26 },
    'us-east-1': { city: 'N. Virginia', lat: 39.04, lon: -77.49 },
  };
  const TAU = Math.PI * 2;
  const alertThreshold = 0.02;

  let globeMap;
  let globeObserver;
  let globeSizer;
  let replayObserver;
  const globe = { rotation: 0, paused: false, frame: null, visible: false, day: null, size: 0, dpr: 1 };
  const replay = { days: [], index: 0, playing: false, timer: null, dismissed: new Set(), events: new Map(), history: [] };

  function regionTotals(date) {
    const totals = new Map();
    if (!date) return totals;
    for (const row of snapshot.rows) {
      if (row.date !== date) continue;
      const entry = totals.get(row.region) ?? { requests: 0, errors: 0 };
      entry.requests += row.requests;
      entry.errors += row.errors;
      totals.set(row.region, entry);
    }
    return totals;
  }

  function replayEventsFor(date) {
    if (!replay.events.has(date)) {
      const events = [];
      for (const row of snapshot.rows) {
        if (row.date !== date || !row.requests) continue;
        const rate = row.errors / row.requests;
        if (rate < alertThreshold) continue;
        events.push({
          date, service: row.service, region: row.region,
          requests: row.requests, errors: row.errors, rate,
        });
      }
      replay.events.set(date, events.sort((a, b) => b.rate - a.rate));
    }
    return replay.events.get(date);
  }

  function projectPoint(lon, lat, rotation) {
    const lambda = ((lon + rotation) * Math.PI) / 180;
    const phi = (lat * Math.PI) / 180;
    const cosPhi = Math.cos(phi);
    return { x: cosPhi * Math.sin(lambda), y: Math.sin(phi), z: cosPhi * Math.cos(lambda) };
  }

  // Orthographic globe. Points behind the horizon are dropped and each land ring
  // restarts when it comes back into view, so the fill closes along the limb the
  // way the real silhouette would.
  function drawGlobe() {
    const canvas = byId('globe');
    const size = globe.size;
    if (!canvas || !size) return;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(globe.dpr, 0, 0, globe.dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    const radius = size * 0.42;
    const cx = size / 2;
    const cy = size / 2;
    const rotation = globe.rotation;

    const glow = ctx.createRadialGradient(cx, cy, radius * 0.15, cx, cy, radius * 1.12);
    glow.addColorStop(0, 'rgba(99, 102, 241, .16)');
    glow.addColorStop(1, 'rgba(99, 102, 241, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 1.12, 0, TAU);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, TAU);
    ctx.fillStyle = '#0d0b14';
    ctx.fill();
    ctx.strokeStyle = 'rgba(139, 92, 246, .3)';
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, TAU);
    ctx.clip();

    ctx.strokeStyle = 'rgba(255, 255, 255, .055)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (const lat of [-60, -30, 0, 30, 60]) {
      let started = false;
      for (let lon = -180; lon <= 180; lon += 4) {
        const point = projectPoint(lon, lat, rotation);
        if (point.z <= 0) { started = false; continue; }
        const x = cx + point.x * radius;
        const y = cy - point.y * radius;
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
    }
    for (const lon of [-120, -60, 0, 60, 120]) {
      let started = false;
      for (let lat = -90; lat <= 90; lat += 4) {
        const point = projectPoint(lon, lat, rotation);
        if (point.z <= 0) { started = false; continue; }
        const x = cx + point.x * radius;
        const y = cy - point.y * radius;
        if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
      }
    }
    ctx.stroke();

    if (globeMap?.rings) {
      ctx.beginPath();
      for (const ring of globeMap.rings) {
        let started = false;
        for (const [lon, lat] of ring) {
          const point = projectPoint(lon, lat, rotation);
          if (point.z <= 0) { started = false; continue; }
          const x = cx + point.x * radius;
          const y = cy - point.y * radius;
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
      }
      ctx.fillStyle = 'rgba(167, 139, 250, .20)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(203, 189, 247, .42)';
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }
    ctx.restore();

    // The anchor sits at the front of the globe rather than at a real place, so
    // the arcs read as a grouping of the fleet and never claim a topology.
    const anchor = projectPoint(-rotation + 12, 78, rotation);
    const ax = cx + anchor.x * radius;
    const ay = cy - anchor.y * radius;

    ctx.font = '500 9.5px "Segoe UI", system-ui, sans-serif';
    for (const [region, definition] of Object.entries(REGIONS)) {
      const point = projectPoint(definition.lon, definition.lat, rotation);
      if (point.z <= 0.02) continue;
      const x = cx + point.x * radius;
      const y = cy - point.y * radius;
      const entry = globe.day?.totals.get(region);
      const share = globe.day && globe.day.totalRequests > 0 && entry ? entry.requests / globe.day.totalRequests : 0;
      const rate = entry && entry.requests ? entry.errors / entry.requests : null;
      const hot = rate !== null && rate >= alertThreshold;

      ctx.beginPath();
      ctx.moveTo(ax, ay);
      const mx = (ax + x) / 2;
      const my = (ay + y) / 2;
      ctx.quadraticCurveTo(mx + (cx - mx) * 0.3, my + (cy - my) * 0.3, x, y);
      ctx.strokeStyle = hot
        ? `rgba(255, 138, 76, ${0.22 + share * 0.65})`
        : `rgba(167, 139, 250, ${0.16 + share * 0.65})`;
      ctx.lineWidth = 1;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(x, y, 4 + share * 9, 0, TAU);
      ctx.fillStyle = hot ? 'rgba(255, 138, 76, .16)' : 'rgba(167, 139, 250, .16)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y, 2.2 + share * 3.4, 0, TAU);
      ctx.fillStyle = hot ? '#ff8a4c' : '#cbbdf7';
      ctx.fill();

      if (point.z > 0.22) {
        ctx.fillStyle = 'rgba(245, 243, 239, .72)';
        ctx.textAlign = x > cx ? 'left' : 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(definition.city, x + (x > cx ? 9 : -9), y);
      }
    }
  }

  function resizeGlobe() {
    const canvas = byId('globe');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    globe.size = Math.round(rect.width);
    globe.dpr = dpr;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);
    drawGlobe();
  }

  function startGlobe() {
    if (globe.frame || reduced() || globe.paused || !globe.visible || !globe.size) return;
    const tick = () => {
      globe.rotation = (globe.rotation + 0.09) % 360;
      drawGlobe();
      globe.frame = requestAnimationFrame(tick);
    };
    globe.frame = requestAnimationFrame(tick);
  }

  function stopGlobe() {
    if (globe.frame) cancelAnimationFrame(globe.frame);
    globe.frame = null;
  }

  function renderRegionList(date) {
    const totals = regionTotals(date);
    const totalRequests = [...totals.values()].reduce((sum, entry) => sum + entry.requests, 0);
    globe.day = { date, totals, totalRequests };
    byId('globe-subtitle').textContent = date
      ? `Requests by region · ${dateLong.format(dateFrom(date))}`
      : 'Requests by region';

    const list = byId('region-list');
    list.replaceChildren(...Object.entries(REGIONS).map(([region, definition]) => {
      const entry = totals.get(region);
      const rate = entry && entry.requests ? entry.errors / entry.requests : null;
      const item = document.createElement('li');
      item.className = 'region-row';
      item.classList.toggle('hot', rate !== null && rate >= alertThreshold);
      const dot = document.createElement('span');
      dot.className = 'rl-dot';
      dot.setAttribute('aria-hidden', 'true');
      const name = document.createElement('span');
      name.className = 'rl-name';
      name.append(document.createTextNode(definition.city), ' ');
      const code = document.createElement('small');
      code.textContent = region;
      name.append(code);
      const numbers = document.createElement('span');
      numbers.className = 'rl-num';
      numbers.textContent = entry
        ? `${compact.format(entry.requests)} req · ${nf.format(entry.errors)} err`
        : 'No record';
      const share = document.createElement('b');
      share.className = 'rl-rate';
      share.textContent = rate === null ? '—' : pct.format(rate);
      // A listitem takes no name from its contents, so the row is named here
      // or it is four unlabelled items to a screen reader.
      item.setAttribute('aria-label', entry
        ? `${definition.city} (${region}): ${nf.format(entry.requests)} requests, ${nf.format(entry.errors)} errors, ${rate === null ? 'no error rate' : `${pct.format(rate)} error rate`}`
        : `${definition.city} (${region}): no record for this day`);
      item.append(dot, name, numbers, share);
      return item;
    }));
  }

  /* ---------------- replay ---------------- */

  function updateReplayControls() {
    const play = byId('replay-play');
    play.textContent = replay.playing ? 'Pause' : 'Play';
    play.setAttribute('aria-pressed', String(replay.playing));
    const single = replay.days.length <= 1;
    for (const id of ['replay-play', 'replay-step', 'replay-restart']) byId(id).disabled = single;
  }

  function stopReplay() {
    replay.playing = false;
    if (replay.timer) clearInterval(replay.timer);
    replay.timer = null;
    updateReplayControls();
  }

  function startReplay() {
    if (replay.days.length <= 1) return;
    if (replay.timer) {
      stopReplay();
      return;
    }
    if (replay.index >= replay.days.length - 1) replay.index = 0;
    replay.playing = true;
    renderReplay();
    replay.timer = setInterval(() => {
      if (replay.index >= replay.days.length - 1) {
        stopReplay();
        return;
      }
      replay.index += 1;
      renderReplay();
    }, 6000);
    updateReplayControls();
  }

  function rebuildReplay() {
    stopReplay();
    replay.days = dates.slice(-7);
    replay.index = Math.max(0, replay.days.length - 1);
    replay.dismissed = new Set();
    replay.events = new Map();
    replay.history = replay.days.flatMap((day) => replayEventsFor(day))
      .sort((a, b) => b.date.localeCompare(a.date) || b.rate - a.rate);
  }

  function showEvidence(event) {
    selectService(event.service);
    query = `${event.service} ${event.region} ${event.date}`;
    recordSearch.value = query;
    renderTable(recordRows(), summaryFor(selected));
    syncUrl(false);
    const title = byId('records-title');
    title.focus({ preventScroll: true });
    byId('records').scrollIntoView({ block: 'start', behavior: reduced() ? 'auto' : 'smooth' });
    announce(`Showing the ${nf.format(rowsOn(event.date).length)} records for ${event.service} in ${event.region} on ${dateLong.format(dateFrom(event.date))}.`);
  }

  function rowsOn(date) {
    return snapshot.rows.filter((row) => row.date === date);
  }

  function renderReplay() {
    const days = replay.days;
    const date = days[replay.index] ?? null;
    byId('replay-subtitle').textContent = days.length
      ? `${days.length} ${days.length === 1 ? 'day' : 'days'} ending ${dateLong.format(dateFrom(days.at(-1)))} · six seconds per day`
      : 'No dates in this range';
    byId('replay-count').textContent = String(replay.history.length);

    const track = byId('replay-track');
    track.replaceChildren(...days.map((day, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'replay-day';
      button.dataset.index = String(index);
      button.setAttribute('aria-current', index === replay.index ? 'true' : 'false');
      button.textContent = dateShort.format(dateFrom(day));
      button.title = dateLong.format(dateFrom(day));
      button.addEventListener('click', () => {
        stopReplay();
        replay.index = index;
        renderReplay();
      });
      return button;
    }));

    const list = byId('replay-list');
    const totals = regionTotals(date);
    const dayRequests = [...totals.values()].reduce((sum, entry) => sum + entry.requests, 0);
    list.replaceChildren(...rowsOn(date)
      .map((row) => ({ ...row, rate: row.requests ? row.errors / row.requests : null }))
      .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1))
      .map((row) => {
        const item = document.createElement('li');
        item.className = 'replay-row';
        item.classList.toggle('hot', row.rate !== null && row.rate >= alertThreshold);
        const service = document.createElement('span');
        service.className = 'rl-service';
        service.textContent = row.service;
        const region = document.createElement('span');
        region.className = 'rl-region';
        region.textContent = row.region;
        const bar = document.createElement('i');
        bar.setAttribute('aria-hidden', 'true');
        bar.style.setProperty('--fill', `${Math.min(100, ((row.rate ?? 0) / 0.04) * 100)}%`);
        const rate = document.createElement('b');
        rate.className = 'rl-rate';
        rate.textContent = row.rate === null ? '—' : pct.format(row.rate);
        item.setAttribute('aria-label', `${row.service} in ${row.region}: ${row.rate === null ? 'no error rate' : `${pct.format(row.rate)} error rate`}, ${nf.format(row.errors)} of ${nf.format(row.requests)} requests`);
        item.append(service, region, bar, rate);
        return item;
      }));

    const best = date ? replayEventsFor(date)[0] : undefined;
    byId('replay-date').textContent = date
      ? `${dateLong.format(dateFrom(date))} · ${nf.format(dayRequests)} requests · ${best ? `highest ${pct.format(best.rate)} in ${best.service} ${best.region}` : 'no service-region at or above 2%'}`
      : 'No dates to replay in this range.';

    const conflicts = snapshot.quality.conflicts.filter((entry) => entry.date === date);
    const gaps = snapshot.quality.sourceGaps.filter((entry) => entry.date === date);
    const quality = byId('replay-quality');
    const notes = [
      ...conflicts.map((entry) => `${entry.service} (${entry.region}) withheld: conflicting source records.`),
      ...gaps.map((entry) => `${entry.service}: no source record.`),
    ];
    quality.hidden = notes.length === 0;
    quality.textContent = notes.join(' ');

    const alert = byId('replay-alert');
    if (best && date && !replay.dismissed.has(date)) {
      alert.hidden = false;
      const text = document.createElement('p');
      text.textContent = `Highest service-region rate this day: ${best.service} in ${best.region} at ${pct.format(best.rate)} (${nf.format(best.errors)} of ${nf.format(best.requests)} requests).`;
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'ghost-button';
      open.textContent = 'Open the matching records';
      open.addEventListener('click', () => showEvidence(best));
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'ghost-button';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', () => {
        replay.dismissed.add(date);
        renderReplay();
      });
      alert.replaceChildren(text, open, dismiss);
    } else {
      alert.hidden = true;
      alert.replaceChildren();
    }

    const events = byId('replay-events');
    events.replaceChildren(...replay.history.map((event) => {
      const item = document.createElement('li');
      item.textContent = `${dateLong.format(dateFrom(event.date))} · ${event.service} ${event.region} · ${pct.format(event.rate)} (${nf.format(event.errors)} of ${nf.format(event.requests)})`;
      return item;
    }));
    byId('replay-history').hidden = replay.history.length === 0;

    renderRegionList(date);
    drawGlobe();
    updateReplayControls();
  }

  /* ---------------- orchestration ---------------- */

  function renderAll(playIntro = false) {
    void playIntro;
    const summary = summaryFor(selected);
    renderKpis(summary, rowsFor(selected));
    metrics = buildMetrics(selected);
    renderTrend();
    renderComparison();
    renderFinding(summary);
    renderDonut();
    renderHeat();
    renderTable(recordRows(), summary);
    renderFooter(summary);
    renderHeadlineNumbers(summary);
    renderGauge();
  }

  function selectService(service) {
    cancelIntro();
    highlightComparison(false);
    selected = service;
    select.value = service;
    activeCol = -1;
    // The heat cursor is deliberately preserved: clicking a cell selects that
    // service and must land focus back on the same cell. Only a range change
    // resets it, because a range change can remove the date it pointed at.
    renderAll();
    syncUrl(false);
  }

  function rangeChoice() {
    const { from, to } = snapshot.range;
    if (!from || !bounds.from) return 'all';
    if (from === bounds.from && to === bounds.to) return 'all';
    if (to !== bounds.to) return 'custom';
    const days = dayCount(snapshot.range);
    return days === 14 ? '14' : days === 7 ? '7' : 'custom';
  }

  function renderSnapshot() {
    const { from, to } = snapshot.range;
    const hasDates = dates.length > 0;
    const month = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
    const reportingRange = hasDates ? rangeText(dateLong, dateFrom(from), dateFrom(to)) : 'No reporting dates available';
    const serviceCount = `${snapshot.services.length} ${snapshot.services.length === 1 ? 'service' : 'services'}`;
    byId('page-eyebrow').textContent = hasDates ? `Operations review · ${month.format(dateFrom(to))}` : 'Operations review';
    byId('page-subtitle').textContent = `${serviceCount} · ${reportingRange}`;
    byId('range-pill').textContent = reportingRange;
    byId('data-through').hidden = !hasDates;
    if (hasDates) byId('data-through').textContent = `Snapshot through ${dateLong.format(dateFrom(to))}`;
    byId('week-prev-range').textContent = dates.length >= 14
      ? rangeText(dateShort, dateFrom(dates.at(-14)), dateFrom(dates.at(-8))) : '—';
    byId('week-cur-range').textContent = dates.length >= 14
      ? rangeText(dateShort, dateFrom(dates.at(-7)), dateFrom(to)) : '—';
    byId('donut-subtitle').textContent = hasDates ? `Share of ${dates.length}-day requests by service` : 'Share of requests by service';

    select.replaceChildren(new Option('All services', 'all'));
    for (const service of snapshot.services) select.add(new Option(service, service));
    select.value = snapshot.services.includes(selected) ? selected : 'all';
    selected = select.value;
    // State can arrive from a URL, a Back/Forward step or a retry, so the
    // controls are painted from it rather than assumed to already match.
    recordSearch.value = query;

    const choice = rangeChoice();
    rangeSelect.value = choice;
    byId('custom-range').hidden = choice !== 'custom';
    if (bounds.from) {
      for (const input of [rangeFrom, rangeTo]) {
        input.min = bounds.from;
        input.max = bounds.to;
      }
    }
    rangeFrom.value = from ?? '';
    rangeTo.value = to ?? '';

    startIntro();
    renderTrendAxis();
    rebuildReplay();
    renderAll();
    renderReplay();
    dashboard.hidden = false;
    resizeGlobe();
    startGlobe();
  }

  /* ---------------- range, search, URL ---------------- */

  function syncUrl(push) {
    const params = new URLSearchParams();
    if (selected !== 'all') params.set('service', selected);
    const { from, to } = snapshot.range;
    if (from && bounds.from && (from !== bounds.from || to !== bounds.to)) {
      params.set('from', from);
      params.set('to', to);
    }
    if (query.trim()) params.set('q', query.trim());
    const search = params.toString();
    const next = `${location.pathname}${search ? `?${search}` : ''}${location.hash}`;
    history[push ? 'pushState' : 'replaceState'](null, '', next);
  }

  function readUrl() {
    const params = new URLSearchParams(location.search);
    const from = params.get('from');
    const to = params.get('to');
    return {
      params: from && to ? { from, to } : null,
      partialRange: Boolean(from) !== Boolean(to),
      service: params.get('service') ?? 'all',
      q: params.get('q') ?? '',
    };
  }

  function setRangeBusy(busy) {
    rangeSelect.disabled = busy;
    rangeFrom.disabled = busy;
    rangeTo.disabled = busy;
    toolsNote.textContent = busy ? 'Updating…' : '';
  }

  function rangeLabel({ from, to }) {
    return from ? rangeText(dateLong, dateFrom(from), dateFrom(to)) : 'the full snapshot';
  }

  async function loadSnapshot({ params = null, keepVisible = false, push = false, focusAfterRetry = false, notice = '' } = {}) {
    const token = ++loadToken;
    inFlight?.abort();
    const controller = new AbortController();
    inFlight = controller;

    if (keepVisible) {
      setRangeBusy(true);
      rangeRetry.hidden = true;
    } else {
      loadState.hidden = false;
      dashboard.hidden = true;
      loadMessage.textContent = 'Loading service usage…';
      retry.hidden = !focusAfterRetry;
      retry.disabled = true;
    }

    try {
      const search = params ? `?${new URLSearchParams(params).toString()}` : '';
      const response = await fetch(`/api/usage${search}`, { signal: controller.signal });
      if (!response.ok) {
        const detail = await response.json().catch(() => null);
        const failure = new Error(detail?.error || `Usage API returned ${response.status}`);
        failure.status = response.status;
        throw failure;
      }
      const body = await response.json();
      if (token !== loadToken) return;

      snapshot = body;
      bounds = body.bounds ?? body.range;
      dates = calendarDates(snapshot.range);
      if (pendingState) {
        selected = snapshot.services.includes(pendingState.service) ? pendingState.service : 'all';
        query = pendingState.q;
        pendingState = null;
      }
      if (!snapshot.services.includes(selected)) selected = 'all';
      activeCol = -1;
      heatPosition = { service: null, date: null };

      renderSnapshot();
      syncUrl(push);
      loadState.hidden = true;
      setRangeBusy(false);
      rangeRetry.hidden = true;
      toolsNote.textContent = notice;
      const summarySentence = `${rangeLabel(snapshot.range)}: ${nf.format(snapshot.summaries.all.requests)} requests, ${snapshot.summaries.all.errorRate === null ? 'no error rate' : pct.format(snapshot.summaries.all.errorRate)} error rate.`;
      announce(notice ? `${notice} ${summarySentence}` : summarySentence);
      if (focusAfterRetry) select.focus();
    } catch (error) {
      if (error.name === 'AbortError' || token !== loadToken) return;
      setRangeBusy(false);
      // A hand-edited link can name a range the data cannot answer. Say so,
      // then show the snapshot the page can still be useful with.
      if (!keepVisible && params && error.status === 400) {
        return loadSnapshot({
          notice: `The date range in this link cannot be answered (${error.message.replace(/\.$/, '')}), so the full snapshot is shown.`,
        });
      }
      if (keepVisible) {
        console.error('Service usage range failed to load:', error);
        toolsNote.textContent = `Could not update the range. ${error.message}`;
        rangeRetry.hidden = false;
        rangeRetry.focus();
        announce('The previous date range is still shown because the new one could not be loaded.');
      } else {
        cancelIntro();
        console.error('Service usage failed to load:', error);
        loadMessage.textContent = 'Service usage could not be loaded. Try again.';
        retry.hidden = false;
        retry.disabled = false;
        retry.focus();
      }
    } finally {
      if (token === loadToken) inFlight = undefined;
    }
  }

  function requestRange(params) {
    cancelIntro();
    return loadSnapshot({ params, keepVisible: Boolean(snapshot), push: true });
  }

  rangeSelect.addEventListener('change', () => {
    const choice = rangeSelect.value;
    if (choice === 'custom') {
      byId('custom-range').hidden = false;
      rangeFrom.focus();
      return;
    }
    if (!bounds.from) return;
    if (choice === 'all') requestRange(null);
    else {
      const days = Number(choice);
      requestRange({ from: shiftDate(bounds.to, -(days - 1)), to: bounds.to });
    }
  });

  function customRangeChanged() {
    if (rangeSelect.value !== 'custom') return;
    let from = rangeFrom.value;
    let to = rangeTo.value;
    if (!from || !to) return;
    if (from > to) {
      to = from;
      rangeTo.value = to;
    }
    requestRange({ from, to });
  }
  rangeFrom.addEventListener('change', customRangeChanged);
  rangeTo.addEventListener('change', customRangeChanged);
  rangeRetry.addEventListener('click', () => {
    const choice = rangeSelect.value;
    if (choice === 'all') requestRange(null);
    else if (choice === 'custom') customRangeChanged();
    else requestRange({ from: shiftDate(bounds.to, -(Number(choice) - 1)), to: bounds.to });
  });

  recordSearch.addEventListener('input', () => {
    query = recordSearch.value;
    renderTable(recordRows(), summaryFor(selected));
    syncUrl(false);
  });
  function clearSearch() {
    query = '';
    recordSearch.value = '';
    renderTable(recordRows(), summaryFor(selected));
    syncUrl(false);
    recordSearch.focus();
  }
  searchClear.addEventListener('click', clearSearch);
  recordSearch.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      clearSearch();
    }
  });

  statusChip.addEventListener('click', () => {
    qualityBlock.open = true;
    qualityBlock.querySelector('summary').focus();
    qualityBlock.scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
  });
  qualityBlock.addEventListener('toggle', () => statusChip.setAttribute('aria-expanded', String(qualityBlock.open)));

  /* ---------------- events ---------------- */

  select.addEventListener('change', () => selectService(select.value));
  retry.addEventListener('click', () => loadSnapshot({ focusAfterRetry: true }));

  byId('donut-svg').addEventListener('click', (event) => {
    const segment = event.target.closest('.donut-seg');
    if (segment) selectDonutService(segment.dataset.service);
  });

  document.querySelectorAll('.navpill').forEach((link) => {
    link.addEventListener('click', () => {
      document.querySelectorAll('.navpill').forEach((item) => item.classList.remove('active'));
      link.classList.add('active');
    });
  });

  byId('finding-cta').addEventListener('click', () => {
    const investigation = summaryFor(selected).investigation;
    if (!investigation) return;
    selectService(investigation.service);
    setMetric(1, false);
    highlightComparison(true);
    announce(`Showing the ${investigation.service} error rate trend and the latest comparison week.`);
    const heading = byId('trend-title');
    heading.focus({ preventScroll: true });
    byId('trend').scrollIntoView({ block: 'center', behavior: reduced() ? 'auto' : 'smooth' });
  });

  byId('trend-plot').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      activeCol = -1;
      updateTrendHover();
      return;
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const length = metrics[metricIndex].values.length;
    if (length === 0) return;
    if (activeCol < 0) activeCol = event.key === 'ArrowRight' ? 0 : length - 1;
    else activeCol = Math.min(length - 1, Math.max(0, activeCol + (event.key === 'ArrowRight' ? 1 : -1)));
    updateTrendHover();
  });
  byId('trend-plot').addEventListener('pointerleave', () => {
    activeCol = -1;
    updateTrendHover();
  });
  byId('trend-plot').addEventListener('blur', () => {
    activeCol = -1;
    updateTrendHover();
  });

  byId('replay-play').addEventListener('click', startReplay);
  byId('replay-step').addEventListener('click', () => {
    stopReplay();
    if (!replay.days.length) return;
    replay.index = Math.min(replay.days.length - 1, replay.index + 1);
    renderReplay();
  });
  byId('replay-restart').addEventListener('click', () => {
    stopReplay();
    if (!replay.days.length) return;
    replay.index = 0;
    renderReplay();
    startReplay();
  });
  byId('globe-toggle').addEventListener('click', () => {
    globe.paused = !globe.paused;
    const toggle = byId('globe-toggle');
    toggle.setAttribute('aria-pressed', String(globe.paused));
    toggle.textContent = globe.paused ? 'Resume rotation' : 'Pause rotation';
    if (globe.paused) stopGlobe();
    else startGlobe();
  });

  function observeMotion() {
    if ('IntersectionObserver' in window) {
      globeObserver = new IntersectionObserver((entries) => {
        globe.visible = entries.some((entry) => entry.isIntersecting);
        if (globe.visible) startGlobe();
        else stopGlobe();
      }, { threshold: 0.05 });
      globeObserver.observe(byId('globe-wrap'));
      replayObserver = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) stopReplay();
      }, { threshold: 0.05 });
      replayObserver.observe(byId('replay'));
    } else {
      globe.visible = true;
    }
    if ('ResizeObserver' in window) {
      globeSizer = new ResizeObserver(() => resizeGlobe());
      globeSizer.observe(byId('globe-wrap'));
    }
    reduceQuery.addEventListener?.('change', () => {
      if (reduced()) {
        stopGlobe();
        drawGlobe();
        stopReplay();
      } else {
        startGlobe();
      }
    });
  }

  async function loadGlobeMap() {
    try {
      const response = await fetch('/world.json');
      if (!response.ok) throw new Error(`world.json returned ${response.status}`);
      globeMap = await response.json();
      drawGlobe();
      startGlobe();
    } catch (error) {
      // The list below the canvas carries the same numbers, so a missing map
      // costs the picture and nothing else.
      console.error('World map failed to load:', error);
      document.querySelector('.globe-note').textContent = 'The map could not be loaded. The region list below still reports each region.';
    }
  }

  byId('copy-brief').addEventListener('click', async () => {
    const button = byId('copy-brief');
    const text = briefText();
    try {
      // Read at click time so the page degrades honestly when the API is
      // missing or refuses, rather than throwing at load.
      const clipboard = navigator.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('Clipboard API is unavailable');
      await clipboard.writeText(text);
      byId('brief-fallback').hidden = true;
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy brief'; }, 2200);
      announce(`The brief for ${rangeLabel(snapshot.range)} was copied to the clipboard.`);
    } catch (error) {
      console.warn('Copy brief fell back to the visible brief:', error);
      showBriefFallback(text);
    }
  });
  byId('brief-close').addEventListener('click', () => {
    byId('brief-fallback').hidden = true;
    byId('copy-brief').focus();
  });

  // A hash change fires popstate too. Re-applying the URL's service and search
  // is right; refetching the snapshot for a jump to #trend is not.
  function applyUrlState(url) {
    const service = snapshot.services.includes(url.service) ? url.service : 'all';
    if (service === selected && url.q === query) return;
    cancelIntro();
    selected = service;
    query = url.q;
    select.value = service;
    recordSearch.value = query;
    renderAll();
    syncUrl(false);
  }

  window.addEventListener('popstate', () => {
    const url = readUrl();
    const wanted = url.params ?? { from: bounds.from, to: bounds.to };
    if (snapshot && snapshot.range.from === wanted.from && snapshot.range.to === wanted.to) {
      applyUrlState(url);
      return;
    }
    pendingState = { service: url.service, q: url.q };
    loadSnapshot({ params: url.params, keepVisible: Boolean(snapshot) });
  });

  observeMotion();
  loadGlobeMap();

  const initial = readUrl();
  if (initial.partialRange) announce('Ignoring an incomplete date range in the link; showing the full snapshot.');
  pendingState = { service: initial.service, q: initial.q };
  loadSnapshot({ params: initial.params });
})();
