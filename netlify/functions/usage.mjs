import { readFile } from 'node:fs/promises';
import { createUsageResponse } from '../../src/handler.js';

let usageRows;

// Two routes to the same bytes on purpose. Netlify's esbuild bundler inlines the
// JSON import, so the function carries its own copy; if a future bundler drops
// it, included_files in netlify.toml puts service-usage.json beside this file at
// the same relative path and the fallback reads it. Neither route depends on the
// other, so a failure of one is a cold path, not an outage.
async function loadRows() {
  if (usageRows) return usageRows;
  try {
    const module = await import('../../service-usage.json', { with: { type: 'json' } });
    usageRows = module.default;
  } catch {
    usageRows = JSON.parse(await readFile(new URL('../../service-usage.json', import.meta.url), 'utf8'));
  }
  return usageRows;
}

export default async function usage(request) {
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { Allow: 'GET' } });
  }
  try {
    const { status, headers, body } = createUsageResponse(await loadRows(), request.url);
    return new Response(body, { status, headers });
  } catch (error) {
    // Never let a real fault render as an empty but healthy dashboard.
    console.error(`Fleet Health usage function failed: ${error.message}`);
    return new Response(JSON.stringify({ error: 'Usage data is unavailable.' }), {
      status: 500, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  }
}

export const config = { path: '/api/usage' };
