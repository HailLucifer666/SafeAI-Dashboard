import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUsageResponse } from '../src/handler.js';

const rawRows = () => JSON.parse(readFileSync(new URL('../service-usage.json', import.meta.url), 'utf8'));

function respond(url, rows = rawRows()) {
  const response = createUsageResponse(rows, url);
  return { ...response, json: JSON.parse(response.body) };
}

test('answers the default request with the full snapshot and no-store', () => {
  const response = respond('/api/usage');
  assert.equal(response.status, 200);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.match(response.headers['Content-Security-Policy'], /default-src 'self'/);
  assert.deepEqual(response.json.range, { from: '2026-10-01', to: '2026-10-30' });
  assert.deepEqual(response.json.bounds, response.json.range);
  assert.equal(response.json.summaries.all.requests, 44_133_921);
  assert.equal(response.json.summaries.all.expectedServiceDays, 240);
});

test('answers an inclusive range without losing the fleet or the bounds', () => {
  const response = respond('/api/usage?from=2026-10-17&to=2026-10-30');
  assert.equal(response.status, 200);
  assert.deepEqual(response.json.range, { from: '2026-10-17', to: '2026-10-30' });
  assert.deepEqual(response.json.bounds, { from: '2026-10-01', to: '2026-10-30' });
  assert.equal(response.json.services.length, 8);
  assert.equal(response.json.summaries.all.requests, 20_249_195);
  assert.equal(response.json.summaries.all.expectedServiceDays, 112);
  assert.equal(response.json.summaries.all.investigation.service, 'search');
});

test('answers a single-day range with the missing service-days named', () => {
  const { status, json } = respond('/api/usage?from=2026-10-19&to=2026-10-19');
  assert.equal(status, 200);
  assert.equal(json.summaries.all.observedServiceDays, 6);
  assert.equal(json.summaries.all.expectedServiceDays, 8);
  assert.equal(json.quality.conflicts.length, 1);
  assert.equal(json.quality.sourceGaps.length, 1);
});

test('refuses every range a caller cannot mean', () => {
  for (const [url, message] of [
    ['/api/usage?from=2026-10-17', /both from and to/i],
    ['/api/usage?to=2026-10-17', /both from and to/i],
    ['/api/usage?from=17-10-2026&to=2026-10-30', /calendar dates/i],
    ['/api/usage?from=2026-10-17&to=2026-10-30&from=2026-10-18', /at most once/i],
    ['/api/usage?from=2026-10-17&to=2026-10-30&to=2026-10-29', /at most once/i],
    ['/api/usage?from=2026-10-30&to=2026-10-17', /on or before/i],
    ['/api/usage?from=2026-09-01&to=2026-10-30', /within/i],
    ['/api/usage?from=2026-10-01&to=2026-11-30', /within/i],
  ]) {
    const response = respond(url);
    assert.equal(response.status, 400, url);
    assert.match(response.json.error, message, url);
    assert.equal(response.headers['Cache-Control'], 'no-store', url);
  }
});

test('logs a source error and returns a generic response', t => {
  const log = t.mock.method(console, 'error', () => {});
  const response = respond('/api/usage', [{ date: 'not-a-date', service: 'search', region: 'x' }]);
  assert.equal(response.status, 500);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  assert.match(response.headers['Content-Type'], /^application\/json/);
  assert.deepEqual(response.json, { error: 'Usage data is unavailable.' });
  assert.match(log.mock.calls[0].arguments.join(' '), /Row 1.*valid calendar date/);
});
