import usageRows from '../../service-usage.json' with { type: 'json' };
import { createUsageResponse, SECURITY_HEADERS } from '../../src/handler.js';

export default function usage(request) {
  if (request.method !== 'GET') {
    return new Response(null, { status: 405, headers: { Allow: 'GET', ...SECURITY_HEADERS } });
  }

  const { status, headers, body } = createUsageResponse(usageRows, request.url);
  return new Response(body, { status, headers });
}

export const config = { path: '/api/usage' };
