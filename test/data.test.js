import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildSnapshot } from '../src/data.js';

function row(date, service, overrides = {}) {
  return {
    date, service, region: 'us-east-1',
    requests: 100, errors: 10, p95_ms: 120, cost_usd: 1.25,
    ...overrides,
  };
}

// On 2026-12-02, allowing conflicted groups back in made this test and the
// real-fixture totals test fail while the separate zero-value test still passed.
test('counts exact repeats once and excludes conflicting normalized keys', () => {
  const slow = row('2026-10-02', 'search', {
    requests: 900, errors: 9, p95_ms: null, cost_usd: -2,
  });
  const first = row('2026-10-01', 'search');
  const snapshot = buildSnapshot([
    slow,
    row('2026-10-02', 'Payments-API', { requests: 200 }),
    first,
    { ...first },
    row('2026-10-01', 'payments-api'),
    row('2026-10-02', 'payments-api'),
  ]);

  assert.deepEqual(snapshot.services, ['payments-api', 'search']);
  assert.deepEqual(snapshot.rows.map(({ date, service }) => [date, service]), [
    ['2026-10-02', 'search'],
    ['2026-10-01', 'payments-api'],
    ['2026-10-01', 'search'],
  ]);
  assert.equal(snapshot.rows[0].costCents, null);
  assert.equal(snapshot.rows[0].p95Ms, null);
  assert.deepEqual(snapshot.summaries.search, {
    requests: 1_000,
    errors: 19,
    errorRate: 19 / 1_000,
    recordedSpendCents: 125,
    observedServiceDays: 2,
    expectedServiceDays: 2,
    costRows: 1,
    acceptedRows: 2,
  });
  assert.equal(snapshot.summaries.all.observedServiceDays, 3);
  assert.equal(snapshot.summaries.all.expectedServiceDays, 4);
});

test('distinguishes unavailable measurements from real zeroes', () => {
  const snapshot = buildSnapshot([
    row('2026-10-01', 'search', { requests: 0, errors: 0, cost_usd: 0 }),
    row('2026-10-01', 'reports', { cost_usd: null }),
  ]);
  assert.equal(snapshot.summaries.search.errorRate, null);
  assert.equal(snapshot.summaries.search.recordedSpendCents, 0);
  assert.equal(snapshot.summaries.reports.recordedSpendCents, null);
});

test('investigates the first tied service with complete weeks at the threshold', () => {
  const rows = ['zeta', 'alpha', 'incomplete', 'steady'].flatMap(service =>
    Array.from({ length: 14 }, (_, index) => {
      const date = `2026-10-${String(index + 1).padStart(2, '0')}`;
      const recent = index >= 7;
      let errors = 2;
      if (recent && service !== 'steady') errors = service === 'incomplete' ? 40 : 3;
      return row(date, service, { requests: 200, errors });
    }).filter(({ date }) => service !== 'incomplete' || date !== '2026-10-03')
  );
  const { summaries } = buildSnapshot(rows);
  assert.equal(summaries.all.investigation?.service, 'alpha');
  assert.deepEqual(summaries.alpha.investigation?.previous, {
    from: '2026-10-01', to: '2026-10-07', errorRate: 0.01,
  });
  assert.deepEqual(summaries.alpha.investigation?.current, {
    from: '2026-10-08', to: '2026-10-14', errorRate: 0.015,
  });
  assert.equal(summaries.incomplete.investigation, undefined);
  assert.equal(summaries.steady.investigation, undefined);
});

const fixture = () => JSON.parse(readFileSync(new URL('../service-usage.json', import.meta.url), 'utf8'));

test('reconciles the supplied snapshot to the documented fleet and search totals', () => {
  const rows = fixture();
  const snapshot = buildSnapshot(rows);

  assert.deepEqual(snapshot.range, { from: '2026-10-01', to: '2026-10-30' });
  assert.equal(snapshot.services.length, 8);
  assert.deepEqual(snapshot.quality, {
    conflicts: [{ date: '2026-10-19', service: 'payments-api', region: 'ap-south-1' }],
    sourceGaps: [{ date: '2026-10-19', service: 'web-gateway' }],
  });
  const { investigation, ...fleet } = snapshot.summaries.all;
  const { investigation: searchInvestigation, ...search } = snapshot.summaries.search;
  assert.deepEqual(fleet, {
    requests: 44_133_921,
    errors: 167_073,
    errorRate: 167_073 / 44_133_921,
    recordedSpendCents: 1_661_627,
    observedServiceDays: 238,
    expectedServiceDays: 240,
    costRows: 237,
    acceptedRows: 238,
  });
  assert.deepEqual(search, {
    requests: 6_930_654,
    errors: 79_002,
    errorRate: 79_002 / 6_930_654,
    recordedSpendCents: 331_421,
    observedServiceDays: 30,
    expectedServiceDays: 30,
    costRows: 29,
    acceptedRows: 30,
  });
  assert.deepEqual(investigation, searchInvestigation);
  assert.equal(investigation?.service, 'search');
  assert.equal((investigation.difference * 100).toFixed(2), '1.85');
});

// Gate A for the range work: these totals were measured from the fixture with
// an independent pass before the range option existed. If a later change clips
// rows differently, these four numbers disagree before anything reaches a page.
test('keeps the default response identical while adding data bounds', () => {
  const snapshot = buildSnapshot(fixture());
  assert.deepEqual(snapshot.bounds, snapshot.range);
  assert.deepEqual(snapshot.range, { from: '2026-10-01', to: '2026-10-30' });
  assert.deepEqual(Object.keys(snapshot), ['range', 'bounds', 'services', 'rows', 'summaries', 'quality']);
});

test('ranges to the last 14 days with every service and the full cost picture', () => {
  const snapshot = buildSnapshot(fixture(), { from: '2026-10-17', to: '2026-10-30' });
  const { investigation, ...fleet } = snapshot.summaries.all;
  assert.deepEqual(fleet, {
    requests: 20_249_195,
    errors: 96_603,
    errorRate: 96_603 / 20_249_195,
    recordedSpendCents: 765_444,
    observedServiceDays: 110,
    expectedServiceDays: 112,
    costRows: 110,
    acceptedRows: 110,
  });
  assert.equal(snapshot.services.length, 8, 'a range never shrinks the fleet');
  assert.equal(investigation?.service, 'search');
  assert.equal(investigation?.previous.errorRate.toFixed(4), '0.0084');
  assert.equal(investigation?.current.errorRate.toFixed(4), '0.0270');
  assert.equal((investigation.difference * 100).toFixed(2), '1.85');
  assert.deepEqual(snapshot.range, { from: '2026-10-17', to: '2026-10-30' });
  assert.deepEqual(snapshot.bounds, { from: '2026-10-01', to: '2026-10-30' });
});

test('ranges to the last 7 days and withholds a two-window finding', () => {
  const snapshot = buildSnapshot(fixture(), { from: '2026-10-24', to: '2026-10-30' });
  const { investigation, ...fleet } = snapshot.summaries.all;
  assert.deepEqual(fleet, {
    requests: 10_454_127,
    errors: 62_655,
    errorRate: 62_655 / 10_454_127,
    recordedSpendCents: 397_471,
    observedServiceDays: 56,
    expectedServiceDays: 56,
    costRows: 56,
    acceptedRows: 56,
  });
  assert.equal(investigation, undefined, 'one complete week cannot be compared with a second');
  assert.equal(snapshot.summaries.search.investigation, undefined);
});

test('reports the single day that lost a conflict and a source record', () => {
  const snapshot = buildSnapshot(fixture(), { from: '2026-10-19', to: '2026-10-19' });
  assert.deepEqual(snapshot.range, { from: '2026-10-19', to: '2026-10-19' });
  assert.equal(snapshot.summaries.all.observedServiceDays, 6);
  assert.equal(snapshot.summaries.all.expectedServiceDays, 8);
  assert.deepEqual(snapshot.quality, {
    conflicts: [{ date: '2026-10-19', service: 'payments-api', region: 'ap-south-1' }],
    sourceGaps: [{ date: '2026-10-19', service: 'web-gateway' }],
  });
  assert.deepEqual(snapshot.rows.map(({ service }) => service).sort(),
    ['auth-api', 'ledger', 'media-resize', 'notifications', 'reports', 'search']);
});

// The fixture is test data too: the eight real services all report every day,
// so a service with no rows inside the window only exists in this fixture.
test('keeps a service with no rows in the window and gives it an honest zero', () => {
  const rows = [
    ...Array.from({ length: 14 }, (_, index) => row(`2026-10-${String(index + 1).padStart(2, '0')}`,
      'busy', { requests: 100, errors: index < 7 ? 1 : 3 })),
    row('2026-10-01', 'quiet', { requests: 50, errors: 1 }),
    row('2026-10-02', 'quiet', { requests: 50, errors: 1 }),
  ];
  const snapshot = buildSnapshot(rows, { from: '2026-10-08', to: '2026-10-14' });
  assert.deepEqual(snapshot.services, ['busy', 'quiet']);
  assert.deepEqual(snapshot.summaries.quiet, {
    requests: 0,
    errors: 0,
    errorRate: null,
    recordedSpendCents: null,
    observedServiceDays: 0,
    expectedServiceDays: 7,
    costRows: 0,
    acceptedRows: 0,
  });
  assert.equal(snapshot.summaries.all.expectedServiceDays, 14);
  assert.equal(snapshot.summaries.all.observedServiceDays, 7);
});

test('keeps a day with zero requests at an unavailable rate, not zero percent', () => {
  const rows = [
    row('2026-10-01', 'idle', { requests: 0, errors: 0, cost_usd: 0 }),
    row('2026-10-01', 'busy', { requests: 40, errors: 1 }),
  ];
  const snapshot = buildSnapshot(rows, { from: '2026-10-01', to: '2026-10-01' });
  assert.equal(snapshot.summaries.idle.errorRate, null);
  assert.equal(snapshot.summaries.idle.recordedSpendCents, 0, 'a recorded zero cost is a real value');
  assert.equal(snapshot.summaries.all.errorRate, 1 / 40);
});

test('rejects ranges a caller cannot mean', () => {
  const rows = fixture();
  for (const [options, message] of [
    [{ from: '2026-10-01' }, /both from and to/i],
    [{ to: '2026-10-30' }, /both from and to/i],
    [{ from: '2026-10-1', to: '2026-10-30' }, /calendar dates/i],
    [{ from: '2026-02-30', to: '2026-10-30' }, /calendar dates/i],
    [{ from: '2026-10-30', to: '2026-10-01' }, /on or before/i],
    [{ from: '2026-09-30', to: '2026-10-30' }, /within 2026-10-01 to 2026-10-30/i],
    [{ from: '2026-10-01', to: '2026-10-31' }, /within 2026-10-01 to 2026-10-30/i],
  ]) {
    assert.throws(() => buildSnapshot(rows, options), message, JSON.stringify(options));
  }
});
