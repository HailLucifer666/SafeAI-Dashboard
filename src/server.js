import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { SECURITY_HEADERS, createUsageResponse } from './handler.js';

export const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/world.json', ['world.json', 'application/json; charset=utf-8']],
]);

const staticHeaders = { 'Cache-Control': 'no-cache', ...SECURITY_HEADERS };

export function createUsageServer(rawRows) {
  return createServer(async (request, response) => {
    if (request.method !== 'GET') {
      return response.writeHead(405, { Allow: 'GET' }).end();
    }
    const path = request.url.split('?', 1)[0];
    if (path === '/api/usage') {
      const { status, headers, body } = createUsageResponse(rawRows, request.url);
      return response.writeHead(status, headers).end(body);
    }

    const asset = publicFiles.get(path);
    if (!asset) return response.writeHead(404, staticHeaders).end();
    const [file, contentType] = asset;
    try {
      const body = await readFile(new URL(`../public/${file}`, import.meta.url));
      return response.writeHead(200, { 'Content-Type': contentType, ...staticHeaders }).end(body);
    } catch (error) {
      console.error(`Could not serve ${file}: ${error.message}`);
      return response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...staticHeaders })
        .end('Unable to load this dashboard asset.');
    }
  });
}

// PORT and HOST are validated rather than trusted: a typo in either should stop
// the server at startup with a sentence, not leave it listening somewhere
// unexpected and looking healthy.
export function readListenTarget(env = process.env) {
  const host = env.HOST ? env.HOST : '127.0.0.1';
  const rawPort = env.PORT ? env.PORT : '3000';
  if (!/^\d+$/.test(rawPort)) {
    throw new Error(`PORT must be a whole number from 0 to 65535, received ${JSON.stringify(rawPort)}.`);
  }
  const port = Number(rawPort);
  if (port > 65535) {
    throw new Error(`PORT must be a whole number from 0 to 65535, received ${JSON.stringify(rawPort)}.`);
  }
  return { host, port };
}

async function start() {
  const path = new URL('../service-usage.json', import.meta.url);
  let rawRows;
  try {
    rawRows = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    console.error(`Could not load service-usage.json: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  let target;
  try {
    target = readListenTarget();
  } catch (error) {
    console.error(`Could not start Fleet Health: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const server = createUsageServer(rawRows);
  server.once('error', error => {
    console.error(`Could not start Fleet Health: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(target.port, target.host, () => {
    const { address, port } = server.address();
    const shown = address === '::' || address === '0.0.0.0' ? '127.0.0.1' : address;
    console.log(`Fleet Health is listening on ${address}:${port}, reachable at http://${shown}:${port}`);
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await start();
}
