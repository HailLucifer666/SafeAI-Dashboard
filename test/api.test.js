import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSnapshot } from '../src/data.js';
import { createUsageServer } from '../src/server.js';

test('serves the usage snapshot as JSON', async () => {
  const snapshot = buildSnapshot([{
    date: '2026-10-01', service: 'search', region: 'us-east-1',
    requests: 100, errors: 2, p95_ms: null, cost_usd: 1.25,
  }]);
  const server = createUsageServer(snapshot);
  const response = await new Promise(resolve => {
    server.emit('request', { method: 'GET', url: '/api/usage' }, {
      writeHead(status, headers) {
        return { end: body => resolve({ status, headers, body }) };
      },
    });
  });

  assert.equal(response.status, 200);
  assert.match(response.headers['Content-Type'], /^application\/json/);
  assert.deepEqual(JSON.parse(response.body), snapshot);
});
