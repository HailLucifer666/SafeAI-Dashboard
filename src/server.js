import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { buildSnapshot } from './data.js';

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

export function createUsageServer(snapshot) {
  const usageJson = JSON.stringify(snapshot);
  return createServer(async (request, response) => {
    if (request.method !== 'GET') {
      return response.writeHead(405, { Allow: 'GET' }).end();
    }
    const path = request.url.split('?', 1)[0];
    if (path === '/api/usage') {
      return response.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      }).end(usageJson);
    }

    const asset = publicFiles.get(path);
    if (!asset) return response.writeHead(404).end();
    const [file, contentType] = asset;
    try {
      const body = await readFile(new URL(`../public/${file}`, import.meta.url));
      return response.writeHead(200, { 'Content-Type': contentType }).end(body);
    } catch (error) {
      console.error(`Could not serve ${file}: ${error.message}`);
      return response.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
        .end('Unable to load this dashboard asset.');
    }
  });
}

async function start() {
  const path = new URL('../service-usage.json', import.meta.url);
  let snapshot;
  try {
    snapshot = buildSnapshot(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    console.error(`Could not load service-usage.json: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const server = createUsageServer(snapshot);
  server.once('error', error => {
    console.error(`Could not start Morning Brief: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(3000, '127.0.0.1', () => {
    console.log('Morning Brief is running at http://localhost:3000');
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await start();
}
