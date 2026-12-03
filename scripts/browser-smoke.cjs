const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const path = require('node:path');

const [executable, url = 'http://127.0.0.1:3000'] = process.argv.slice(2);
const cache = path.join(__dirname, '..', '.cache');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(50);
  }
  assert.fail('Timed out waiting for ' + label);
}

async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  await once(socket, 'open');
  const calls = new Map();
  const listeners = new Map();
  let id = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    const pending = calls.get(message.id);
    if (pending) {
      clearTimeout(pending.timer);
      calls.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    } else {
      listeners.get(message.method)?.(message.params);
    }
  });
  return {
    call(method, params = {}) {
      const requestId = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          calls.delete(requestId);
          reject(new Error('Chromium did not respond to ' + method));
        }, 6000);
        calls.set(requestId, { resolve, reject, timer });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    },
    on(method, listener) { listeners.set(method, listener); },
    close() { socket.close(); },
  };
}

async function launch(profile) {
  const browser = spawn(executable, [
    '--headless', '--remote-debugging-port=0', '--disable-gpu', '--disable-background-networking',
    '--user-data-dir=' + profile, 'about:blank',
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  let spawnError;
  browser.on('error', (error) => { spawnError = error; });
  const closed = new Promise((resolve) => browser.once('close', resolve));
  async function close() {
    browser.kill();
    await closed;
  }
  try {
    const port = await until(async () => {
      if (spawnError) throw spawnError;
      if (browser.exitCode !== null) throw new Error('Chromium exited before creating its DevTools port');
      return (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .catch((error) => {
          if (error.code !== 'ENOENT' && error.code !== 'EBUSY') throw error;
          return '';
        })).split(/\r?\n/)[0];
    }, 'Chromium DevTools port');
    const endpoint = 'http://127.0.0.1:' + port;
    const page = await until(async () => {
      try {
        const response = await fetch(endpoint + '/json/list');
        return (await response.json()).find((item) => item.type === 'page');
      } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') return null;
        throw error;
      }
    }, 'Chromium page target');
    return { client: await connect(page.webSocketDebuggerUrl), close };
  } catch (error) {
    await close();
    throw error;
  }
}

function browserActions(client) {
  async function evaluate(expression) {
    const answer = await client.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (answer.exceptionDetails) {
      throw new Error(answer.exceptionDetails.exception?.description || answer.exceptionDetails.text);
    }
    return answer.result.value;
  }
  const read = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').textContent.trim()');
  const count = (selector) => evaluate('document.querySelectorAll(' + JSON.stringify(selector) + ').length');
  const focus = (selector) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').focus()');
  const focused = (selector) => evaluate('document.activeElement.matches(' + JSON.stringify(selector) + ')');
  async function key(key, code) {
    const payload = { key, code: key, windowsVirtualKeyCode: code };
    if (key === 'Enter') await client.call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...payload });
    else await client.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...payload });
    await client.call('Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
  }
  async function point(selector, click = false) {
    const { x, y, hit } = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      el.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'});
      if (el.matches('.donut-seg')) {
        const offset = Number(el.getAttribute('stroke-dashoffset'));
        const length = Number.parseFloat(el.getAttribute('stroke-dasharray'));
        const point = el.getPointAtLength(-offset + length / 2).matrixTransform(el.getScreenCTM());
        return { x: point.x, y: point.y, hit: document.elementFromPoint(point.x, point.y) === el };
      }
      const box = el.getBoundingClientRect();
      return { x: box.left + box.width/2, y: box.top + box.height/2 };
    })()`);
    if (hit !== undefined) assert.equal(hit, true, 'pointer is over the painted donut arc');
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (click) {
      await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  }
  return { evaluate, read, count, focus, focused, key, point };
}

async function waitText(read, selector, expected) {
  await until(async () => await read(selector) === expected, selector + ' to show ' + expected);
}

const introTargets = [
  '.cct-cell.on', '#bar-prev', '#bar-cur', '.gauge-tick.filled',
  '#compare-svg', '#signal-spark', '.donut-seg', '.heat-cell:not(.none)',
];
const headlineIds = ['#stat-requests', '#stat-rate', '#stat-spend', '#gauge-value', '#donut-total'];
const fleetHeadlines = ['44,133,921', '0.38%', '$16,616.27', '99.2%', '44.1M'];

// RED on 2026-12-03: the v2 dashboard timed out waiting for the cold-load fill.
// Record state in the browser on the first DOM mutation that starts the intro.
// Polling over CDP could miss zero or deliver a cancellation click after the intro ends.
function watchIntro(targets, headlines) {
  const read = (selector) => document.querySelector(selector).textContent.trim();
  const observer = new MutationObserver(() => {
    if (!document.querySelector('#dashboard.is-intro')) return;
    observer.disconnect();
    window.smokeIntro = {
      headlines: headlines.map(read),
      counts: ['#note-rate', '#note-spend', '#note-missing', '#note-coverage'].map(read),
      rows: document.querySelectorAll('#daily-rows tr').length,
      animations: targets.map((selector) => Boolean(document.querySelector(selector)?.getAnimations().some((animation) => {
        const { duration } = animation.effect.getComputedTiming();
        const frames = animation.effect.getKeyframes();
        const properties = Object.keys(frames[0] || {}).filter((property) =>
          !['offset', 'computedOffset', 'easing', 'composite'].includes(property));
        return duration > 1 && properties.some((property) => frames[0][property] !== frames.at(-1)[property]);
      }))),
      missingCellsAnimate: [...document.querySelectorAll('.heat-cell.none')].some((cell) => cell.getAnimations().length),
    };
    const cancelWith = sessionStorage.getItem('smokeCancelIntro');
    sessionStorage.removeItem('smokeCancelIntro');
    const headline = document.querySelector('#stat-requests');
    const progressObserver = new MutationObserver(() => {
      const requests = Number(headline.textContent.replaceAll(',', ''));
      if (requests <= 0 || requests >= 44_133_921) return;
      window.smokeIntro.intermediateRequests = requests;
      progressObserver.disconnect();
      if (!cancelWith) return;
      if (cancelWith === 'metric') document.querySelectorAll('.cct-tab')[1].click();
      if (cancelWith === 'scope') {
        const select = document.querySelector('#service');
        select.value = 'search';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      window.smokeIntro.cancellation = {
        active: document.querySelector('#dashboard').classList.contains('is-intro'),
        headlines: headlines.map(read),
        metric: read('#trend-badge'),
        scope: document.querySelector('#service').value,
      };
    });
    progressObserver.observe(headline, { childList: true, subtree: true, characterData: true });
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
}

async function checkIntro(actions, label) {
  const intro = await until(() => actions.evaluate('window.smokeIntro'), label + ' zero-to-fill intro');
  assert.deepEqual(intro.headlines, ['0', '0.00%', '$0.00', '0.0%', '0'], label + ' starts at zero');
  assert.deepEqual(intro.counts, ['167,073 failed requests', '237 of 238 rows usable', '2', '99.2%']);
  assert.equal(intro.rows, 238, 'records are ready as the intro starts');
  for (const [index, active] of intro.animations.entries()) {
    assert.equal(active, true, introTargets[index] + ' has an active fill animation');
  }
  assert.equal(intro.missingCellsAnimate, false, 'unavailable heatmap cells stay steady');
  return intro.cancellation;
}

async function checkHeadlines(actions, expected) {
  assert.deepEqual(await Promise.all(headlineIds.map(actions.read)), expected);
}

async function screenshot(client, filename) {
  await client.call('Runtime.evaluate', {
    expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
    awaitPromise: true,
  });
  const { cssContentSize: { width, height } } = await client.call('Page.getLayoutMetrics');
  const image = await client.call('Page.captureScreenshot', {
    format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 },
  });
  await writeFile(path.join(cache, filename), Buffer.from(image.data, 'base64'));
}

async function checkDashboard(client, actions, api) {
  const { evaluate, read, count, focus, focused, key, point } = actions;
  await waitText(read, '#stat-requests', '44,133,921');
  assert.equal(await focused('body'), true, 'normal initial load leaves focus on the page');
  assert.equal(await read('#stat-rate'), '0.38%');
  assert.equal(await read('#stat-spend'), '$16,616.27');
  assert.equal(await read('#note-rate'), '167,073 failed requests');
  assert.equal(await read('#note-spend'), '237 of 238 rows usable');
  assert.match(await read('#status-chip'), /238\s*\/\s*240/);
  assert.equal(await read('#note-missing'), '2');
  assert.match(await read('#quality-notes'), /Conflicting source records.*payments-api/);
  assert.match(await read('#quality-notes'), /No source record.*web-gateway/);
  assert.match(await read('#signal-copy'), /0\.84%.*2\.70%/);
  assert.match(await read('#signal-big'), /\+1\.85\s*pts/);
  assert.equal(await read('#data-through'), 'Snapshot through Oct 30, 2026');
  assert.equal(await read('#duplicate-note'), 'Exact duplicates are counted once.');
  assert.equal(await evaluate(`(() => {
    const label = document.querySelector('#service').labels[0].cloneNode(true);
    label.querySelector('select')?.remove();
    return label.textContent.trim();
  })()`), 'Filter by service');
  assert.match(await read('#week-prev-range'), /Oct\s*17\D+23/);
  assert.match(await read('#week-cur-range'), /Oct\s*24\D+30/);
  assert.equal(api.summaries.search.investigation.previous.from, '2026-10-17');
  assert.equal(api.summaries.search.investigation.previous.to, '2026-10-23');
  assert.equal(api.summaries.search.investigation.current.from, '2026-10-24');
  assert.equal(api.summaries.search.investigation.current.to, '2026-10-30');
  for (const [selector, expected] of Object.entries({
    '#service option': 9, '#daily-rows tr': 238, '.heat-cell': 240, '.donut-seg': 8,
    '.gauge-tick.filled': 23, '.cct-tab': 4, '.cct-col': 30, '.cct-cell': 360,
  })) {
    assert.equal(await count(selector), expected, selector + ' count');
  }
  assert.equal(await count('#snapshot'), 0, 'snapshot comes from the API');

  await focus('.cct-tab[aria-selected="true"]');
  for (const metric of ['Error rate', 'p95 latency', 'Recorded spend', 'Requests']) {
    await key('ArrowRight', 39);
    assert.equal(await read('#trend-badge'), metric);
    assert.equal(await focused('.cct-tab[aria-controls="trend-panel"][aria-selected="true"]'), true);
  }
  await focus('#trend-plot');
  await key('ArrowRight', 39);
  assert.match(await read('#trend-tip'), /Oct/);
  assert.equal(await count('#trend-chart.hot'), 1);
  await key('Escape', 27);
  assert.equal(await count('#trend-chart.hot'), 0);
  await point('.cct-col:nth-child(10)');
  assert.match(await read('#trend-tip'), /Oct/);

  const select = () => evaluate('document.querySelector("#service").value');
  async function reset() {
    await focus('#service');
    await key('Home', 36);
    assert.equal(await select(), 'all');
    await waitText(read, '#stat-requests', '44,133,921');
  }
  async function checkSearch() {
    assert.equal(await select(), 'search');
    await waitText(read, '#stat-requests', '6,930,654');
    assert.equal(await read('#stat-rate'), '1.14%');
    assert.equal(await read('#stat-spend'), '$3,314.21');
    assert.equal(await read('#note-rate'), '79,002 failed requests');
    assert.equal(await read('#note-spend'), '29 of 30 rows usable');
    assert.match(await read('#status-chip'), /30\s*\/\s*30/);
    assert.equal(await count('#daily-rows tr'), 30);
    assert.equal(await read('#val-prev'), '0.84%');
    assert.equal(await read('#val-cur'), '2.70%');
    assert.match(await read('#compare-delta'), /\+1\.85\s*pts/);
    assert.equal(await evaluate('document.querySelector("#signal-cta").hidden'), true);
    assert.equal(await count('.heat-cell.dim'), 210);
    assert.equal(await count('.donut-seg[opacity="0.18"]'), 7);
  }

  await focus('#service');
  await key('End', 35);
  await key('ArrowUp', 38);
  await checkSearch();
  await reset();

  const donutSearch = '#donut-legend button[data-service="search"]';
  await point('.donut-seg[data-service="search"]', true);
  assert.equal(await focused(donutSearch), true, 'arc click focuses its legend button');
  await checkSearch();
  await reset();

  await focus(donutSearch);
  await key('Enter', 13);
  assert.equal(await focused(donutSearch), true, 'donut focus survives rendering');
  await checkSearch();
  await reset();

  const heatSearch = '.heat-label[data-service="search"]';
  await focus(heatSearch);
  await key('Enter', 13);
  assert.equal(await focused(heatSearch), true, 'heat label focus survives rendering');
  await checkSearch();
  await reset();

  assert.equal(await count('.heat-cell[tabindex="0"]'), 1);
  await focus('.heat-cell[tabindex="0"]');
  const firstCell = await evaluate('document.activeElement.getAttribute("aria-label")');
  await key('ArrowRight', 39);
  assert.equal(await focused('.heat-cell[tabindex="0"]'), true);
  assert.notEqual(await evaluate('document.activeElement.getAttribute("aria-label")'), firstCell);
  const searchCell = '.heat-cell[data-service="search"][data-date="2026-10-30"]';
  await point(searchCell, true);
  assert.equal(await focused(searchCell), true, 'heat cell focus survives rendering');
  await checkSearch();
  await reset();

  await focus('#signal-cta');
  await key('Enter', 13);
  assert.equal(await focused('#records-title'), true, 'finding focuses Daily records');
  await checkSearch();
  await reset();
}

// Probes run 2026-12-03: removing retry focus, retaining only one region per day,
// comparing raw deltas after formatting, and treating fleet coverage as service
// eligibility each failed its named assertion. Healthy startup, a true zero
// rate, and the fleet comparison with complete calendar coverage still pass.
async function checkFailureAndFixtures(client, actions, buildSnapshot, errors, diagnostics) {
  const { evaluate, read, count, focused, key } = actions;
  const apiUrl = new URL('/api/usage', url).href;
  let waiting;
  client.on('Fetch.requestPaused', ({ requestId }) => { waiting = requestId; });
  await client.call('Fetch.enable', { patterns: [{ urlPattern: apiUrl }] });

  async function reply(status, payload) {
    await until(() => waiting, 'intercepted usage fetch');
    const requestId = waiting;
    waiting = undefined;
    await client.call('Fetch.fulfillRequest', {
      requestId, responseCode: status,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify(payload)).toString('base64'),
    });
  }

  await client.call('Page.reload', { ignoreCache: true });
  await until(() => waiting, 'pending usage fetch');
  assert.equal(await evaluate('document.querySelector("#dashboard").hidden'), true);
  assert.match(await read('#load-message'), /Loading/i);
  await reply(503, { error: 'Expected browser test failure' });
  await until(() => focused('#retry'), 'retry focus');
  await until(() => diagnostics.length === 1, 'expected failure diagnostic');
  assert.equal(await evaluate('document.querySelector("#dashboard").hidden'), true);
  assert.match(await read('#load-message'), /could not|unable|couldn.t/i);
  await key('Enter', 13);
  await until(() => waiting, 'retry usage fetch');
  await key('Enter', 13);
  const response = await fetch(apiUrl);
  await reply(200, await response.json());
  await until(() => focused('#service'), 'selector focus after retry');
  assert.equal(await count('#service option'), 9, 'retry populated options once');

  await client.call('Page.reload', { ignoreCache: true });
  await reply(200, buildSnapshot([]));
  await until(() => evaluate('document.querySelector("#dashboard")?.hidden === false'), 'valid empty dashboard');
  assert.equal(await count('#service option'), 1);
  assert.equal(await count('.cct-col'), 0);
  assert.equal(await evaluate('document.querySelector("#no-rows").hidden'), false);
  assert.equal(await read('#stat-rate'), '—');
  assert.equal(await read('#stat-spend'), '—');
  assert.equal(await read('#gauge-value'), '—');
  assert.equal(await evaluate('Boolean(window.smokeIntro)'), false, 'empty reduced-motion snapshot never enters the intro');
  assert.doesNotMatch(await evaluate('document.body.innerText'), /NaN|Invalid Date/);

  const rows = [
    { service: 'multi', region: 'east', requests: 10, errors: 2, p95_ms: 25, cost_usd: null },
    { service: 'multi', region: 'west', requests: 90, errors: 0, p95_ms: null, cost_usd: 0 },
    { service: 'no-traffic', region: 'east', requests: 0, errors: 0, p95_ms: null, cost_usd: null },
    { service: 'quiet', region: 'east', requests: 20, errors: 0, p95_ms: 5, cost_usd: 1 },
    { service: '<b>literal</b>', region: 'east', requests: 5, errors: 0, p95_ms: 3, cost_usd: 0 },
    { service: 'conflicted', region: 'east', requests: 1, errors: 0, p95_ms: null, cost_usd: null },
    { service: 'conflicted', region: 'east', requests: 2, errors: 0, p95_ms: null, cost_usd: null },
  ].map((row) => ({ date: '2026-10-01', ...row }));
  await client.call('Page.reload', { ignoreCache: true });
  await reply(200, buildSnapshot(rows));
  await until(async () => await count('.heat-cell') === 5, 'one-day heatmap');
  const cell = (service) => evaluate('Array.from(document.querySelectorAll(".heat-cell")).find((cell) => cell.dataset.service === '
    + JSON.stringify(service) + ').getAttribute("aria-label")');
  assert.equal(await count('.cct-col'), 1);
  assert.match(await cell('multi'), /2\.00%/, 'heatmap sums both regions before dividing');
  assert.match(await cell('no-traffic'), /unavailable|no requests/i);
  assert.match(await cell('quiet'), /0\.00%/, 'positive traffic with zero errors is a real zero');
  assert.match(await cell('conflicted'), /no usable record/i);
  assert.match(await read('#compare-note'), /unavailable/i);
  assert.equal(await count('#compare-svg rect.cs-window'), 0, 'one-day data has no two-week highlight');
  assert.equal(await count('#donut-legend button b'), 5, 'each service keeps its share label');
  assert.equal(await read('#donut-legend button[data-service="conflicted"] b'), 'Unavailable', 'a withheld service has no share');
  assert.equal(await count('#donut-legend button span b'), 0, 'API text is not parsed as child HTML');
  await evaluate('(() => { const select = document.querySelector("#service"); select.value = "conflicted";'
    + 'select.dispatchEvent(new Event("change")); })()');
  assert.equal(await evaluate('document.querySelector("#no-rows").hidden'), false);
  assert.equal(await count('#daily-rows tr'), 0);
  const weekRows = Array.from({ length: 14 }, (_, index) => {
    const date = '2026-10-' + String(index + 1).padStart(2, '0');
    return [
      { date, service: 'complete', region: 'east', requests: 100, errors: index < 7 ? 1 : 2, cost_usd: index < 7 ? 1 : null },
      { date, service: 'rounding-edge', region: 'east', requests: 50000, errors: index < 7 ? 422 : 423, cost_usd: 1 },
      { date, service: 'zero-week', region: 'east', requests: index < 7 ? 100 : 0, errors: 0, cost_usd: 0 },
      ...(index === 10 ? [] : [{ date, service: 'missing-day', region: 'east', requests: 100, errors: 0, cost_usd: 0 }]),
    ];
  }).flat();
  await client.call('Page.reload', { ignoreCache: true });
  await reply(200, buildSnapshot(weekRows));
  await until(async () => await count('.heat-cell') === 56, 'two weeks of fixture data');

  async function showScope(scope) {
    await evaluate('(() => { const select = document.querySelector("#service"); select.value = '
      + JSON.stringify(scope) + '; select.dispatchEvent(new Event("change")); })()');
  }
  await showScope('complete');
  assert.equal(await read('#val-prev'), '1.00%');
  assert.equal(await read('#val-cur'), '2.00%');
  assert.match(await read('#delta-spend'), /—/, 'a week without usable cost has no spend delta');
  await showScope('rounding-edge');
  assert.match(await read('#compare-note'), /0\.84% to 0\.85%/, 'the comparison explains a visible rounding boundary');
  await showScope('zero-week');
  assert.match(await read('#compare-note'), /unavailable/i, 'a full week with no requests has no rate');
  await showScope('missing-day');
  assert.match(await read('#compare-note'), /unavailable/i, 'an incomplete week has no rate');

  const alternatingRows = Array.from({ length: 14 }, (_, index) => ({
    date: '2026-10-' + String(index + 1).padStart(2, '0'),
    service: index % 2 ? 'odd' : 'even', region: 'east', requests: 100, errors: 1, cost_usd: 1,
  }));
  await client.call('Page.reload', { ignoreCache: true });
  await reply(200, buildSnapshot(alternatingRows));
  await until(async () => await count('.heat-cell') === 28, 'alternating service days');
  assert.equal(await read('#val-prev'), '1.00%', 'fleet has a record on all 14 calendar days');
  assert.match(await read('#signal-title'), /unavailable/i, 'fleet coverage does not imply comparable service histories');
  await client.call('Fetch.disable');

  assert.deepEqual(errors, [], 'no uncaught browser exceptions or console errors');
}

async function main() {
  assert.ok(executable && path.isAbsolute(executable), 'Pass the absolute Chromium executable path as the first argument');
  assert.equal(new URL(url).hostname, '127.0.0.1', 'Use the local app on 127.0.0.1');
  const apiResponse = await fetch(new URL('/api/usage', url));
  assert.equal(apiResponse.status, 200);
  const api = await apiResponse.json();
  assert.equal(api.rows.length, 238, 'baseline API loaded');
  await mkdir(cache, { recursive: true });
  const profile = await mkdtemp(path.join(cache, 'service-health-browser-'));
  let session;
  try {
    session = await launch(profile);
    const { client } = session;
    const actions = browserActions(client);
    const errors = [];
    const diagnostics = [];
    let fetches = 0;
    client.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
      errors.push(exceptionDetails.exception?.description || exceptionDetails.text);
    });
    client.on('Runtime.consoleAPICalled', ({ type, args }) => {
      if (type !== 'error') return;
      const message = args.map((arg) => arg.value ?? arg.description).join(' ');
      // The deliberate 503 fixture is expected to log one diagnostic.
      if (message.includes('Usage API returned 503')) {
        diagnostics.push(message);
        return;
      }
      errors.push(message);
    });
    client.on('Network.requestWillBeSent', ({ request }) => {
      if (request.url === new URL('/api/usage', url).href) fetches++;
    });

    for (const domain of ['Page', 'Runtime', 'Network']) await client.call(domain + '.enable');
    await client.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await client.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `(${watchIntro})(${JSON.stringify(introTargets)}, ${JSON.stringify(headlineIds)})`,
    });
    assert.equal((await client.call('Page.navigate', { url })).errorText, undefined);
    await until(() => actions.evaluate('Boolean(document.querySelector("h1"))'), 'app heading');
    assert.equal(await actions.read('h1'), 'Service health', 'served heading is Service health');
    await checkIntro(actions, 'First load');
    await until(async () => !(await actions.count('#dashboard.is-intro')), 'intro completion');
    assert.ok(await actions.evaluate('window.smokeIntro.intermediateRequests'), 'requests count passes through an intermediate value');
    await checkHeadlines(actions, fleetHeadlines);

    await checkDashboard(client, actions, api);
    assert.equal(fetches, 1, 'filtering stays local after the initial fetch');

    async function refreshDuringIntro(interaction) {
      await actions.evaluate(`sessionStorage.setItem('smokeCancelIntro', ${JSON.stringify(interaction)})`);
      await client.call('Page.reload', { ignoreCache: true });
      await until(() => actions.evaluate('window.smokeIntro?.cancellation'), 'refresh and ' + interaction + ' interaction');
      const cancelled = await checkIntro(actions, 'Refresh with ' + interaction + ' interaction');
      await actions.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      await checkHeadlines(actions, cancelled.headlines);
      return cancelled;
    }

    assert.deepEqual(await refreshDuringIntro('metric'), {
      active: false, headlines: fleetHeadlines, metric: 'Error rate', scope: 'all',
    }, 'a metric click settles the intro and switches the chart');
    assert.deepEqual(await refreshDuringIntro('scope'), {
      active: false, headlines: ['6,930,654', '1.14%', '$3,314.21', '99.2%', '44.1M'], metric: 'Requests', scope: 'search',
    }, 'a scope change settles the intro and shows the new scope immediately');
    await actions.evaluate(`(() => {
      const select = document.querySelector('#service');
      select.value = 'all';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await checkHeadlines(actions, fleetHeadlines);
    assert.equal(fetches, 3, 'each normal refresh fetches once and interactions stay local');

    await actions.evaluate('document.activeElement.blur(); window.scrollTo({top: 0, behavior: "instant"})');
    for (const width of [360, 390, 768, 1280]) {
      await client.call('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 769 });
      assert.equal(await actions.evaluate('window.innerWidth'), width, 'viewport is ' + width + 'px');
      assert.equal(await actions.evaluate('document.documentElement.scrollWidth'),
        await actions.evaluate('document.documentElement.clientWidth'), 'no page overflow at ' + width + 'px');
      if (width <= 390) {
        // RED on 2026-12-03: the longer filter label clipped service names at 360 px.
        assert.equal(await actions.evaluate(`(() => {
          const select = document.querySelector('#service');
          const style = getComputedStyle(select);
          const context = document.createElement('canvas').getContext('2d');
          context.font = style.font;
          const available = select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
          return [...select.options].every(({ text }) => context.measureText(text).width <= available);
        })()`), true, 'service names fit the filter at ' + width + 'px');
        assert.equal(await actions.evaluate(`(() => {
          const ticks = [...document.querySelectorAll('#trend-x > span:not(.cct-pin)')]
            .filter((tick) => tick.getClientRects().length)
            .map((tick) => tick.getBoundingClientRect());
          return ticks.every((tick, index) => !index || ticks[index - 1].right <= tick.left);
        })()`), true, 'visible trend dates fit at ' + width + 'px');
      }
    }
    await client.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await client.call('Page.reload', { ignoreCache: true });
    await until(() => actions.evaluate('document.querySelector("#dashboard")?.hidden === false'), 'reduced motion load');
    await checkHeadlines(actions, fleetHeadlines);
    assert.equal(await actions.evaluate('Boolean(window.smokeIntro)'), false, 'reduced motion never enters the intro');
    assert.equal(await actions.evaluate(`${JSON.stringify(introTargets)}.some((selector) =>
      document.querySelector(selector)?.getAnimations().some((animation) => animation.effect.getComputedTiming().duration > 1))`),
    false, 'reduced motion shows the filled charts immediately');
    assert.equal(await actions.evaluate('getComputedStyle(document.documentElement).scrollBehavior'), 'auto');
    const animationSeconds = Number.parseFloat(await actions.evaluate('getComputedStyle(document.querySelector(".card")).animationDuration'));
    assert.ok(animationSeconds <= 0.001, 'computed animation duration is at most 1 ms');
    assert.equal(fetches, 4, 'one additional fetch on reduced-motion reload');
    await client.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await screenshot(client, 'service-health-desktop.png');
    await client.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await screenshot(client, 'service-health-mobile.png');

    const { buildSnapshot } = await import('../src/data.js');
    await checkFailureAndFixtures(client, actions, buildSnapshot, errors, diagnostics);
    assert.equal(fetches, 10, 'pending failure, one retry, and one fetch per alternate snapshot');
    console.log('Service health browser smoke passed: zero-to-fill intro, refresh, cancellation, exact totals, keyboard and pointer filters, responsive layout, reduced motion, retry, empty, one-day and alternate-week data.');
  } finally {
    session?.client.close();
    if (session) await session.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
