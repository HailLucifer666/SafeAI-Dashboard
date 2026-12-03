import assert from 'node:assert/strict';
import test from 'node:test';
import usage from '../netlify/functions/usage.mjs';

const call = (path, init) => usage(new Request(`https://fleet.example${path}`, init));

test('the Netlify function answers the same contract as the Node server', async () => {
  const response = await call('/api/usage');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  const body = await response.json();
  assert.equal(body.summaries.all.requests, 44_133_921);
  assert.deepEqual(body.bounds, { from: '2026-10-01', to: '2026-10-30' });
});

test('the Netlify function scopes a range', async () => {
  const response = await call('/api/usage?from=2026-10-17&to=2026-10-30');
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.summaries.all.requests, 20_249_195);
  assert.equal(body.summaries.all.expectedServiceDays, 112);
});

test('the Netlify function refuses an impossible range and a wrong method', async () => {
  const badRange = await call('/api/usage?from=2026-10-19');
  assert.equal(badRange.status, 400);
  assert.match((await badRange.json()).error, /both from and to/i);

  const wrongMethod = await call('/api/usage', { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET');
});

test('the function ships the same records as the server', async () => {
  const body = await (await call('/api/usage')).json();
  assert.equal(body.rows.length, 238);
  assert.equal(body.services.length, 8);
});
