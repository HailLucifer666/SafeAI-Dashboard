import { buildSnapshot, UsageRangeError } from './data.js';

// Sent on every response, static and API alike. The app loads only its own
// scripts and styles, talks only to its own origin, and never frames anything.
export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    + "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; "
    + "form-action 'none'; object-src 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'X-Frame-Options': 'DENY',
};

const jsonType = 'application/json; charset=utf-8';

// One request handler for the Node server and the Netlify Function, so the two
// deployments cannot answer the same URL differently.
export function usageJson(rawRows, requestUrl) {
  const { searchParams } = new URL(requestUrl, 'http://localhost');
  for (const name of ['from', 'to']) {
    if (searchParams.getAll(name).length > 1) {
      throw new UsageRangeError(`Supply ${name} at most once.`);
    }
  }
  const from = searchParams.get('from') ?? undefined;
  const to = searchParams.get('to') ?? undefined;
  return buildSnapshot(rawRows, { from, to });
}

export function createUsageResponse(rawRows, requestUrl) {
  try {
    return {
      status: 200,
      headers: { 'Content-Type': jsonType, 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      body: JSON.stringify(usageJson(rawRows, requestUrl)),
    };
  } catch (error) {
    // A caller who asked an impossible question gets a 400 that says which
    // question; anything else is a real fault and must not be dressed up as one.
    if (!(error instanceof UsageRangeError)) throw error;
    return {
      status: 400,
      headers: { 'Content-Type': jsonType, 'Cache-Control': 'no-store', ...SECURITY_HEADERS },
      body: JSON.stringify({ error: error.message }),
    };
  }
}
