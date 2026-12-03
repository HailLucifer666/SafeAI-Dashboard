import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUsageServer, readListenTarget } from '../src/server.js';

const rawRows = () => JSON.parse(readFileSync(new URL('../service-usage.json', import.meta.url), 'utf8'));

async function withServer(run, rows = rawRows()) {
  const server = createUsageServer(rows);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('serves the usage snapshot as JSON with no-store and security headers', async () => {
  await withServer(async origin => {
    const response = await fetch(`${origin}/api/usage`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(response.headers.get('permissions-policy'), /camera=\(\)/);
    const body = await response.json();
    assert.equal(body.summaries.all.requests, 44_133_921);
    assert.equal(body.rows.length, 238);
  });
});

test('serves a ranged snapshot over HTTP', async () => {
  await withServer(async origin => {
    const response = await fetch(`${origin}/api/usage?from=2026-10-24&to=2026-10-30`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.summaries.all.requests, 10_454_127);
    assert.deepEqual(body.range, { from: '2026-10-24', to: '2026-10-30' });
  });
});

test('answers 400 over HTTP for an impossible range', async () => {
  await withServer(async origin => {
    const response = await fetch(`${origin}/api/usage?from=2026-10-30&to=2026-10-24`);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /on or before/i);
  });
});

test('returns a generic 500 for malformed data and keeps serving the page', async t => {
  t.mock.method(console, 'error', () => {});
  await withServer(async origin => {
    const response = await fetch(origin + '/api/usage', { signal: AbortSignal.timeout(2000) });
    assert.equal(response.status, 500);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.deepEqual(await response.json(), { error: 'Usage data is unavailable.' });
    assert.equal((await fetch(origin + '/')).status, 200);
  }, [{ date: 'invalid', service: 'search', region: 'x' }]);
});

test('serves the page and its assets with the same security policy', async () => {
  await withServer(async origin => {
    for (const [path, type] of [
      ['/', /^text\/html/],
      ['/app.js', /^text\/javascript/],
      ['/style.css', /^text\/css/],
    ]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type'), type, path);
      assert.match(response.headers.get('content-security-policy'), /default-src 'self'/, path);
    }
    for (const path of ['/missing.js', '/world.json', '/package.json', '/service-usage.json']) {
      assert.equal((await fetch(origin + path)).status, 404, path);
    }
    assert.equal((await fetch(`${origin}/api/usage`, { method: 'POST' })).status, 405);
  });
});

test('validates HOST and PORT instead of listening on a typo', () => {
  assert.deepEqual(readListenTarget({}), { host: '127.0.0.1', port: 3000 });
  assert.deepEqual(readListenTarget({ PORT: '8080', HOST: '0.0.0.0' }), { host: '0.0.0.0', port: 8080 });
  assert.deepEqual(readListenTarget({ PORT: '0' }), { host: '127.0.0.1', port: 0 });
  for (const PORT of ['eighty', '-1', '65536', '30.5', '8o80']) {
    assert.throws(() => readListenTarget({ PORT }), /whole number/, PORT);
  }
});
