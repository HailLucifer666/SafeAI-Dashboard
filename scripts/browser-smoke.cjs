const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const path = require('node:path');

const [executable, url = 'http://127.0.0.1:3000'] = process.argv.slice(2);
const base = new URL(url);
const apiBase = new URL('/api/usage', base).href;
const cache = path.join(__dirname, '..', '.cache');
// Every /api/usage request the page makes, counted for locality assertions.
let apiFetches = 0;
const apiUrls = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read, label) {
  const deadline = Date.now() + 8000;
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
        }, 8000);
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
  const attr = (selector, name) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').getAttribute(' + JSON.stringify(name) + ')');
  const has = (selector, className) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').classList.contains(' + JSON.stringify(className) + ')');
  async function key(key, code) {
    const payload = { key, code: key, windowsVirtualKeyCode: code };
    if (key === 'Enter') await client.call('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...payload });
    else await client.call('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...payload });
    await client.call('Input.dispatchKeyEvent', { type: 'keyUp', ...payload });
  }
  async function point(selector, click = false) {
    // 'instant' falls back to the stylesheet's smooth scroll in this browser,
    // so the scroll is settled before the box is measured. Measuring first and
    // dispatching later lands the click where the element used to be.
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block: 'center', inline: 'center'})`);
    await settle();
    const { x, y, hit } = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (el.matches('.donut-seg')) {
        const offset = Number(el.getAttribute('stroke-dashoffset'));
        const length = Number.parseFloat(el.getAttribute('stroke-dasharray'));
        const point = el.getPointAtLength(-offset + length / 2).matrixTransform(el.getScreenCTM());
        return { x: point.x, y: point.y, hit: document.elementFromPoint(point.x, point.y) === el };
      }
      const box = el.getBoundingClientRect();
      return { x: box.left + box.width/2, y: box.top + box.height/2, hit: document.elementFromPoint(box.left + box.width/2, box.top + box.height/2) === el };
    })()`);
    assert.equal(hit, true, 'the pointer coordinates land on ' + selector);
    await client.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    if (click) {
      await client.call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
      await client.call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    }
  }
  async function settle() {
    await evaluate(`new Promise((resolve) => {
      let last = -1;
      let still = 0;
      const tick = () => {
        const position = window.scrollY;
        still = position === last ? still + 1 : 0;
        last = position;
        if (still >= 3) resolve(true);
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })`);
  }
  return { evaluate, read, count, focus, focused, attr, has, key, point, settle };
}

// A navigation can commit before the parser has reached the selector, so a
// missing element is 'not yet', not a failed assertion.
async function waitText(actions, selector, expected) {
  const expression = 'document.querySelector(' + JSON.stringify(selector) + ')?.textContent.trim() ?? null';
  await until(async () => await actions.evaluate(expression) === expected, selector + ' to show ' + expected);
}

const introTargets = [
  '.cct-cols', '#bar-prev', '#bar-cur', '.gauge-tick.filled',
  '#compare-svg', '.donut-seg', '.heat-grid',
];
const headlineIds = ['#stat-requests', '#stat-rate', '#stat-spend', '#gauge-value', '#donut-total'];
const fleetHeadlines = ['44,133,921', '0.38%', '$16,616.27', '99.2%', '44.1M'];

// The intro now fills charts only. This watcher records the headline values at
// the first mutation that starts the intro, so a return of the zero-to-value
// count-up fails here rather than being missed between polls.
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
      // The intro animates one element per chart, not every cell. Anything
      // near a thousand here means the per-cell fills came back.
      animatedCount: document.getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming?.().duration > 1).length,
    };
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true });
}

async function checkIntro(actions, label) {
  const intro = await until(() => actions.evaluate('window.smokeIntro'), label + ' chart fill');
  assert.deepEqual(intro.headlines, fleetHeadlines, label + ' paints exact headlines immediately');
  assert.deepEqual(intro.counts, ['167,073 failed requests', '237 of 238 rows usable', '2', '99.2%']);
  assert.equal(intro.rows, 238, 'records are ready as the intro starts');
  for (const [index, active] of intro.animations.entries()) {
    assert.equal(active, true, introTargets[index] + ' has an active fill animation');
  }
  assert.equal(intro.missingCellsAnimate, false, 'unavailable heatmap cells stay steady');
  // 592 individual cell animations were replaced by one per chart (30 trend
  // columns, 8 donut arcs, 23 gauge ticks, 2 bars, 1 spark, 1 heat grid).
  assert.ok(intro.animatedCount > 5 && intro.animatedCount <= 72,
    'the intro animates charts, not every cell (' + intro.animatedCount + ' animations)');
  return intro;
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
  const { evaluate, read, count, focus, focused, key, point, has, attr } = actions;
  await waitText(actions, '#stat-requests', '44,133,921');
  assert.equal(await focused('body'), true, 'normal initial load leaves focus on the page');
  assert.equal(await read('#stat-rate'), '0.38%');
  assert.equal(await read('#stat-spend'), '$16,616.27');
  assert.equal(await read('#note-rate'), '167,073 failed requests');
  assert.equal(await read('#note-spend'), '237 of 238 rows usable');
  assert.match(await read('#status-chip'), /238\s*\/\s*240/);
  assert.equal(await attr('#status-chip', 'aria-controls'), 'quality-block');
  assert.equal(await read('#note-missing'), '2');
  assert.equal(await read('#note-cost'), '237');
  assert.equal(await read('#note-rows'), '238');
  assert.equal(await read('#note-coverage'), '99.2%');
  assert.match(await read('#quality-notes'), /Conflicting source records.*payments-api/);
  assert.match(await read('#quality-notes'), /No source record.*web-gateway/);
  assert.equal(await read('#duplicate-note'), 'Exact duplicates are counted once.');
  assert.equal(await read('#data-through'), 'Snapshot through Oct 30, 2026');
  assert.match(await read('#range-pill'), /Oct 1-30, 2026/);

  // The finding leads the page and carries its own attribution.
  assert.match(await read('#finding-title'), /Search error rate is rising/);
  assert.match(await read('#finding-copy'), /0\.84%.*2\.70%/);
  assert.match(await read('#finding-delta'), /\+1\.85\s*points/);
  assert.match(await read('#finding-weeks'), /Oct 17.*23.*Oct 24.*30/);
  assert.match(await read('#finding-attribution'), /28,661.*28,707/);
  assert.match(await read('#finding-attribution'), /99\.8%/);
  assert.equal(await has('#finding', 'neutral'), false);
  assert.equal(await count('#signal'), 0, 'the duplicate lower finding card is gone');

  assert.equal(await evaluate(`(() => {
    const label = document.querySelector('#service').labels[0].cloneNode(true);
    label.querySelector('select')?.remove();
    return label.textContent.trim();
  })()`), 'Filter by service');
  assert.equal(await read('#range-label'), 'Date range');
  assert.match(await read('#week-prev-range'), /Oct\s*17\D+23/);
  assert.match(await read('#week-cur-range'), /Oct\s*24\D+30/);
  assert.equal(api.summaries.search.investigation.previous.from, '2026-10-17');
  assert.equal(api.summaries.search.investigation.current.to, '2026-10-30');
  for (const [selector, expected] of Object.entries({
    '#service option': 9, '#daily-rows tr': 238, '.heat-cell': 240, '.donut-seg': 8,
    '.gauge-tick.filled': 23, '.cct-tab': 4, '.cct-col': 30, '.cct-cell': 360,
  })) {
    assert.equal(await count(selector), expected, selector + ' count');
  }
  assert.equal(await count('#snapshot'), 0, 'snapshot comes from the API');

  // The coverage chip opens the footer explanation the counts now live in.
  await focus('#status-chip');
  await key('Enter', 13);
  assert.equal(await evaluate('document.querySelector("#quality-block").open'), true, 'coverage chip opens the quality details');
  assert.equal(await focused('#quality-block > summary'), true, 'coverage chip focuses the explanation');
  // A details element fires toggle asynchronously, so the attribute lands a task
  // after the click rather than inside the handler.
  await until(async () => await attr('#status-chip', 'aria-expanded') === 'true', 'coverage chip expanded state');
  await actionScrollTop(evaluate);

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
    await waitText(actions, '#stat-requests', '44,133,921');
  }
  async function checkSearch() {
    assert.equal(await select(), 'search');
    await waitText(actions, '#stat-requests', '6,930,654');
    assert.equal(await read('#stat-rate'), '1.14%');
    assert.equal(await read('#stat-spend'), '$3,314.21');
    assert.equal(await read('#note-rate'), '79,002 failed requests');
    assert.equal(await read('#note-spend'), '29 of 30 rows usable');
    assert.match(await read('#status-chip'), /30\s*\/\s*30/);
    assert.equal(await count('#daily-rows tr'), 30);
    assert.equal(await read('#val-prev'), '0.84%');
    assert.equal(await read('#val-cur'), '2.70%');
    assert.match(await read('#compare-delta'), /\+1\.85\s*pts/);
    assert.match(await read('#finding-title'), /Search error rate is rising/);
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

  // The finding CTA lands on the error rate trend, the highlighted comparison
  // week and a real focus target, not on the records heading.
  await evaluate('window.scrollTo({top: 0, behavior: "instant"})');
  await focus('#finding-cta');
  await key('Enter', 13);
  assert.equal(await focused('#trend-title'), true, 'finding CTA focuses the trend heading');
  assert.equal(await read('#trend-badge'), 'Error rate');
  assert.equal(await has('#comparison', 'is-highlighted'), true, 'comparison card is highlighted');
  assert.equal(await has('#week-current', 'is-highlighted'), true, 'the latest comparison week is highlighted');
  assert.equal(await read('#finding-cta'), 'Show the search error rate trend');
  await checkSearch();
  await reset();
  assert.equal(await has('#comparison', 'is-highlighted'), false, 'a new selection clears the highlight');

  await client.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await evaluate('window.scrollTo({top: 0, behavior: "instant"})');
}

async function actionScrollTop(evaluate) {
  await evaluate('document.activeElement.blur(); window.scrollTo({top: 0, behavior: "instant"})');
}

async function checkRanges(client, actions) {
  const { evaluate, read, count, focus, focused, key, attr } = actions;
  const chooseRange = (value) => evaluate(`(() => {
    const select = document.querySelector('#range');
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const setCustom = (from, to) => evaluate(`(() => {
    const fromInput = document.querySelector('#range-from');
    const toInput = document.querySelector('#range-to');
    fromInput.value = ${JSON.stringify(from)};
    toInput.value = ${JSON.stringify(to)};
    toInput.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  await chooseRange('14');
  await waitText(actions, '#stat-requests', '20,249,195');
  assert.deepEqual(await Promise.all(headlineIds.map(read)), ['20,249,195', '0.48%', '$7,654.44', '98.2%', '20.2M']);
  assert.match(await read('#range-pill'), /Oct 17-30, 2026/);
  assert.match(await read('#status-chip'), /110\s*\/\s*112/);
  assert.equal(await count('#daily-rows tr'), 110);
  assert.equal(await count('.cct-col'), 14);
  assert.equal(await count('.heat-cell'), 112);
  assert.match(await read('#finding-copy'), /0\.84%.*2\.70%/);
  assert.match(await read('#finding-attribution'), /28,661.*28,707/);
  assert.equal(await evaluate('location.search.includes("from=2026-10-17")'), true, 'range is in the URL');
  assert.equal(await evaluate('document.querySelector("#range").value'), '14');

  await chooseRange('7');
  await waitText(actions, '#stat-requests', '10,454,127');
  assert.deepEqual(await Promise.all(headlineIds.map(read)), ['10,454,127', '0.60%', '$3,974.71', '100.0%', '10.5M']);
  assert.match(await read('#status-chip'), /56\s*\/\s*56/);
  assert.equal(await count('#daily-rows tr'), 56);
  assert.equal(await count('.cct-col'), 7);
  assert.equal(await count('.heat-cell'), 56);
  assert.equal(await evaluate('document.querySelector("#finding").classList.contains("neutral")'), true);
  assert.match(await read('#finding-title'), /Comparison unavailable/i);
  assert.equal(await evaluate('document.querySelector("#finding-cta").hidden'), true);
  assert.match(await read('#compare-note'), /unavailable/i);

  // Custom is inclusive at both ends and keeps the bounds on the inputs.
  await chooseRange('custom');
  assert.equal(await evaluate('document.querySelector("#custom-range").hidden'), false);
  assert.equal(await attr('#range-from', 'min'), '2026-10-01');
  assert.equal(await attr('#range-to', 'max'), '2026-10-30');
  await setCustom('2026-10-19', '2026-10-19');
  await waitText(actions, '#stat-requests', '953,777');
  assert.equal(await read('#stat-rate'), '0.36%');
  assert.match(await read('#status-chip'), /6\s*\/\s*8/);
  assert.equal(await count('#daily-rows tr'), 6);
  assert.equal(await count('.heat-cell'), 8);
  assert.equal(await count('.heat-cell.none'), 2, 'the conflict and the gap are both hatched');
  assert.match(await read('#quality-notes'), /Conflicting source records.*payments-api/);
  assert.match(await read('#quality-notes'), /No source record.*web-gateway/);

  // A reversed range typed into the inputs is repaired before it is sent.
  await setCustom('2026-10-30', '2026-10-20');
  await waitText(actions, '#stat-requests', '1,693,167');
  assert.equal(await evaluate('document.querySelector("#range-to").value'), '2026-10-30');

  // Back and forward navigate the range history.
  await chooseRange('14');
  await waitText(actions, '#stat-requests', '20,249,195');
  await evaluate('history.back()');
  await waitText(actions, '#stat-requests', '1,693,167');
  assert.equal(await evaluate('document.querySelector("#range-from").value'), '2026-10-30');
  await evaluate('history.forward()');
  await waitText(actions, '#stat-requests', '20,249,195');

  await focus('#range');
  await key('Home', 36);
  await waitText(actions, '#stat-requests', '44,133,921');
  assert.equal(await evaluate('location.search'), '', 'the full snapshot clears the URL');
  assert.equal(await count('.cct-col'), 30);
}

async function checkSearchAndUrl(client, actions) {
  const { evaluate, read, count, focus, focused, key, attr } = actions;
  const setSearch = (value) => evaluate(`(() => {
    const input = document.querySelector('#record-search');
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await setSearch('ap-south-1');
  assert.match(await read('#row-count'), /^148 of 238 records match/);
  const regionRows = await count('#daily-rows tr');
  assert.equal(regionRows, 148, 'a region search narrows the records');
  assert.equal(await evaluate('document.querySelector("#record-search-clear").hidden'), false);
  assert.equal(await evaluate('location.search.includes("q=ap-south-1")'), true, 'the search is in the URL');

  await setSearch('2026-10-19');
  assert.ok(await count('#daily-rows tr') >= 1, 'an ISO date narrows the records');

  await setSearch('nothing-matches-this');
  assert.equal(await count('#daily-rows tr'), 0);
  assert.equal(await evaluate('document.querySelector("#no-rows").hidden'), false);
  assert.match(await read('#no-rows'), /No records match/);

  await focus('#record-search-clear');
  await key('Enter', 13);
  assert.equal(await count('#daily-rows tr'), 238);
  assert.equal(await focused('#record-search'), true, 'clearing returns focus to the search box');
  assert.equal(await evaluate('location.search'), '');

  // Search combines with the service filter. Search is single-region in this
  // snapshot, so the date prefix is what proves the two filters compose.
  await evaluate('(() => { const select = document.querySelector("#service"); select.value = "search"; select.dispatchEvent(new Event("change")); })()');
  await waitText(actions, '#stat-requests', '6,930,654');
  await setSearch('2026-10-2');
  assert.equal(await count('#daily-rows tr'), 10, 'search narrows within the selected service');
  assert.match(await read('#row-count'), /10 of 30 records match “2026-10-2”/);
  await setSearch('');
  assert.equal(await count('#daily-rows tr'), 30);

  // A shared URL restores the range, the service and the search together.
  await client.call('Page.navigate', { url: `${base.href}?from=2026-10-17&to=2026-10-30&service=search&q=2026-10-2` });
  await waitText(actions, '#stat-requests', '3,169,750');
  assert.equal(await evaluate('document.querySelector("#service").value'), 'search');
  assert.equal(await evaluate('document.querySelector("#record-search").value'), '2026-10-2');
  // Oct 17-30 IS the last 14 days, so the control names it that way rather
  // than claiming a custom range.
  assert.equal(await evaluate('document.querySelector("#range").value'), '14');
  assert.match(await read('#row-count'), /10 of 14 records match “2026-10-2”/);

  // A range outside the data is refused with an explanation, then the page
  // falls back to the snapshot it can honestly show.
  await client.call('Page.navigate', { url: `${base.href}?from=2026-09-01&to=2026-09-14` });
  await waitText(actions, '#stat-requests', '44,133,921');
  assert.match(await read('#range-status'), /invalid|within/i);
  assert.equal(await evaluate('location.search'), '', 'the invalid range is dropped from the URL');
  assert.equal(await focused('body'), true);
}

// Probes run 2026-12-03: removing retry focus, retaining only one region per day,
// comparing raw deltas after formatting, and treating fleet coverage as service
// eligibility each failed its named assertion. Healthy startup, a true zero
// rate, and the fleet comparison with complete calendar coverage still pass.
async function checkFailureAndFixtures(client, actions, buildSnapshot, errors, diagnostics) {
  const { evaluate, read, count, focused, key, has } = actions;
  // Prefix wildcard: a range change adds a query string the old exact pattern
  // would no longer match.
  let waiting;
  client.on('Fetch.requestPaused', ({ requestId }) => { waiting = requestId; });
  await client.call('Fetch.enable', { patterns: [{ urlPattern: '*api/usage*' }] });

  async function reply(status, payload) {
    const requestId = await until(() => waiting, 'intercepted usage fetch');
    waiting = undefined;
    await client.call('Fetch.fulfillRequest', {
      requestId, responseCode: status,
      responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify(payload)).toString('base64'),
    });
  }
  const real = await (await fetch(new URL('/api/usage?from=2026-10-24&to=2026-10-30', base))).json();

  // A failed range keeps the dashboard and the previous range on screen and
  // offers a retry instead of blanking the page.
  await evaluate('(() => { const select = document.querySelector("#range"); select.value = "7"; select.dispatchEvent(new Event("change")); })()');
  await until(() => waiting, 'range request to intercept');
  await reply(503, { error: 'Expected browser test failure' });
  await until(() => focused('#range-retry'), 'range retry focus');
  assert.equal(await evaluate('document.querySelector("#dashboard").hidden'), false, 'the previous range stays visible');
  assert.equal(await read('#stat-requests'), '44,133,921', 'the previous totals stay visible');
  assert.match(await read('#tools-note'), /could not/i);
  await until(() => diagnostics.some((message) => message.includes('range failed to load')), 'range failure diagnostic');
  await key('Enter', 13);
  await until(() => waiting, 'range retry request');
  await reply(200, real);
  await waitText(actions, '#stat-requests', '10,454,127');
  assert.equal(await evaluate('document.querySelector("#range").disabled'), false, 'range controls re-enable');
  assert.equal(await evaluate('document.querySelector("#range-retry").hidden'), true);

  // The initial load still has its own blocking failure and retry.
  await client.call('Page.navigate', { url });
  await until(() => waiting, 'pending usage fetch');
  assert.equal(await evaluate('document.querySelector("#dashboard").hidden'), true);
  assert.match(await read('#load-message'), /Loading/i);
  await reply(503, { error: 'Expected browser test failure' });
  await until(() => focused('#retry'), 'retry focus');
  assert.equal(await evaluate('document.querySelector("#dashboard").hidden'), true);
  assert.match(await read('#load-message'), /could not|unable|couldn.t/i);
  await key('Enter', 13);
  await until(() => waiting, 'retry usage fetch');
  await key('Enter', 13);
  const response = await fetch(apiBase);
  await reply(200, await response.json());
  await until(() => focused('#service'), 'selector focus after retry');
  assert.equal(await count('#service option'), 9, 'retry populated options once');

  await client.call('Page.navigate', { url });
  await reply(200, buildSnapshot([]));
  await until(() => evaluate('document.querySelector("#dashboard")?.hidden === false'), 'valid empty dashboard');
  assert.equal(await count('#service option'), 1);
  assert.equal(await count('.cct-col'), 0);
  assert.equal(await evaluate('document.querySelector("#no-rows").hidden'), false);
  assert.equal(await read('#stat-rate'), '—');
  assert.equal(await read('#stat-spend'), '—');
  assert.equal(await read('#gauge-value'), '—');
  assert.equal(await read('#finding-title'), 'Comparison unavailable');
  assert.equal(await has('#finding', 'neutral'), true);
  assert.equal(await evaluate('Boolean(window.smokeIntro)'), false, 'empty snapshot never enters the intro');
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
  await client.call('Page.navigate', { url });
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
  await client.call('Page.navigate', { url });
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
  await client.call('Page.navigate', { url });
  await reply(200, buildSnapshot(alternatingRows));
  await until(async () => await count('.heat-cell') === 28, 'alternating service days');
  assert.equal(await read('#val-prev'), '1.00%', 'fleet has a record on all 14 calendar days');
  assert.match(await read('#finding-title'), /unavailable/i, 'fleet coverage does not imply comparable service histories');
  await client.call('Fetch.disable');

  assert.deepEqual(errors, [], 'no uncaught browser exceptions or console errors');
}

// A scripted keyboard walk: every stop from the top of the document is
// recorded so the recorded walkthrough in the README is something that ran.
async function checkKeyboardWalk(actions) {
  const { evaluate, key } = actions;
  // Blur alone leaves the sequential-focus starting point where the previous
  // element was. Focusing the body explicitly restarts the walk at the top.
  await evaluate('document.body.tabIndex = -1; document.body.focus(); window.scrollTo({top: 0, behavior: "instant"});');
  const describe = `(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return 'body';
    if (el.classList.contains('skip-link')) return 'skip-link';
    if (el.id) return el.id;
    if (el.dataset.service) return 'donut:' + el.dataset.service;
    if (el.matches('.heat-cell')) return 'heat-cell';
    if (el.classList.contains('navpill')) return 'nav:' + el.textContent.trim();
    if (el.classList.contains('kpi-arrow')) return 'kpi-arrow';
    return el.tagName.toLowerCase() + (el.className ? '.' + String(el.className).split(' ')[0] : '');
  })()`;
  const visited = [];
  for (let press = 0; press < 140; press += 1) {
    await key('Tab', 9);
    const stop = await evaluate(describe);
    visited.push(stop);
    if (stop === 'record-search') break;
  }
  assert.equal(visited[0], 'skip-link', 'the skip link is the first Tab stop');
  for (const required of ['service', 'status-chip', 'copy-brief', 'range', 'finding-cta',
    'globe-toggle', 'replay-play', 'replay-step', 'replay-restart', 'record-search']) {
    assert.ok(visited.includes(required), 'Tab reaches ' + required + ' (reached: ' + visited.join(', ') + ')');
  }
  assert.ok(visited.length <= 140, 'the whole page is reachable in a bounded number of Tab presses');

  // Activating the skip link must move focus into the content, not just scroll.
  await evaluate('document.activeElement.blur(); document.querySelector(".skip-link").focus()');
  await key('Enter', 13);
  await until(() => evaluate('location.hash === "#main"'), 'skip link target');
  assert.equal(await evaluate('document.activeElement.id'), 'main', 'the skip link focuses the main region');
  await evaluate('document.body.removeAttribute("tabindex"); window.scrollTo({top: 0, behavior: "instant"})');
}

async function checkCopyBrief(actions) {
  const { evaluate, read, focus, key, attr } = actions;
  const stubbed = await evaluate(`(() => {
    try {
      navigator.clipboard.writeText = (text) => { window.smokeCopied = text; return Promise.resolve(); };
      return typeof navigator.clipboard.writeText === 'function';
    } catch (error) { return false; }
  })()`);
  assert.equal(stubbed, true, 'the clipboard stub took effect');

  await focus('#copy-brief');
  await key('Enter', 13);
  const copied = await until(() => evaluate('window.smokeCopied'), 'brief copied to the clipboard');
  for (const fragment of [
    'Fleet Health · Oct 1-30, 2026',
    'Scope: all services',
    'Requests: 44,133,921',
    'Error rate: 0.38%',
    'Recorded spend: $16,616.27',
    'Finding: search error rate rose from 0.84%',
    '+1.85 points',
    "28,661 of the fleet's 28,707",
    'Coverage: 238 of 240 service-days',
    'Caveats: Conflicting source records withheld for payments-api',
    'Link: http://127.0.0.1:3000',
  ]) {
    assert.ok(copied.includes(fragment), 'the brief carries: ' + fragment);
  }
  assert.equal(await read('#copy-brief'), 'Copied', 'the button confirms visually');
  assert.match(await read('#range-status'), /copied to the clipboard/i);

  // A refused clipboard must hand over selectable text, not fail silently.
  await evaluate('navigator.clipboard.writeText = () => Promise.reject(new Error("blocked by policy"))');
  await focus('#copy-brief');
  await key('Enter', 13);
  await until(async () => await evaluate('document.querySelector("#brief-fallback").hidden === false'), 'brief fallback');
  const selected = await until(() => evaluate(`(() => {
    const field = document.querySelector('#brief-text');
    return field.selectionStart === 0 && field.selectionEnd === field.value.length && field.value.length > 0;
  })()`), 'brief text selected');
  assert.equal(selected, true, 'the fallback text is selected for copying');
  assert.equal(await evaluate('document.activeElement.id'), 'brief-text', 'the fallback takes focus');
  assert.ok((await evaluate('document.querySelector("#brief-text").value')).includes('Fleet Health'), 'the fallback carries the same brief');
  assert.match(await read('#range-status'), /clipboard is unavailable/i);

  await focus('#brief-close');
  await key('Enter', 13);
  assert.equal(await evaluate('document.querySelector("#brief-fallback").hidden'), true, 'close hides the fallback');
  assert.equal(await evaluate('document.activeElement.id'), 'copy-brief', 'close returns focus to the button');
}

async function checkReplayAndGlobe(client, actions) {
  const { evaluate, read, count, focus, focused, key, attr } = actions;

  // ---- globe ----
  await evaluate('document.querySelector("#globe-wrap").scrollIntoView({block: "center", behavior: "instant"})');
  await until(async () => await actions.evaluate('document.querySelector("#globe").width > 0'), 'globe canvas sized');
  assert.equal(await attr('#globe', 'aria-hidden'), 'true', 'the canvas is decorative; the list carries the numbers');
  assert.equal(await count('#region-list .region-row'), 4);
  const singapore = '#region-list .region-row:nth-child(2)';
  assert.match(await read(singapore + ' .rl-name'), /Singapore/);
  assert.match(await read(singapore + ' .rl-rate'), /3\.59%/, 'Oct 30 is the highest regional rate');
  assert.equal(await evaluate(`document.querySelector('${singapore}').classList.contains('hot')`), true);
  assert.equal(await attr(singapore, 'aria-label') === '', false, 'each region row is named for assistive tech');
  assert.equal(await evaluate(`document.querySelector('#globe').toDataURL().length > 4000`), true, 'the map actually drew');

  assert.equal(await attr('#globe-toggle', 'aria-pressed'), 'false');
  await focus('#globe-toggle');
  await key('Enter', 13);
  assert.equal(await attr('#globe-toggle', 'aria-pressed'), 'true');
  assert.equal(await read('#globe-toggle'), 'Resume rotation');
  await key('Enter', 13);
  assert.equal(await read('#globe-toggle'), 'Pause rotation');

  // ---- replay defaults ----
  await evaluate('document.querySelector("#replay").scrollIntoView({block: "center", behavior: "instant"})');
  assert.equal(await count('#replay-track .replay-day'), 7, 'the replay covers seven days');
  const currentDay = () => evaluate('document.querySelector(".replay-day[aria-current=\\"true\\"]").textContent.trim()');
  assert.equal(await currentDay(), 'Oct 30', 'the replay opens on the latest day');
  assert.match(await read('#replay-date'), /Oct 30, 2026 · 1,693,167 requests · highest 3\.59% in search ap-southeast-1/);
  assert.equal(await count('#replay-list .replay-row'), 8, 'every service-region row for the day is listed');
  assert.match(await read('#replay-list .replay-row:first-child .rl-service'), /^search$/);
  assert.match(await read('#replay-list .replay-row:first-child .rl-rate'), /3\.59%/);
  assert.equal(await evaluate('document.querySelector("#replay-list .replay-row:first-child").classList.contains("hot")'), true);
  assert.equal(await read('#replay-count'), '5', 'all five qualifying events are kept');
  assert.equal(await count('#replay-events li'), 5);
  assert.match(await read('#replay-alert'), /Highest service-region rate this day: search in ap-southeast-1 at 3\.59%/);
  assert.match(await read('#replay-alert'), /9,911 of 276,439/);

  // ---- step through, dismiss, and return ----
  await focus('#replay-restart');
  await key('Enter', 13);
  await focus('#replay-play');
  await key('Enter', 13);
  assert.equal(await read('#replay-play'), 'Play', 'restart begins playing and the same button pauses');
  assert.equal(await currentDay(), 'Oct 24');
  assert.equal(await evaluate('document.querySelector("#replay-alert").hidden'), true, 'no alert before Oct 26');
  assert.match(await read('#replay-date'), /no service-region at or above 2%/);

  await focus('#replay-step');
  await key('Enter', 13);
  await key('Enter', 13);
  assert.equal(await currentDay(), 'Oct 26');
  assert.match(await read('#replay-alert'), /2\.28%/);

  await focus('#replay-alert button:last-of-type');
  await key('Enter', 13);
  assert.equal(await evaluate('document.querySelector("#replay-alert").hidden'), true, 'dismiss hides the alert');
  await focus('#replay-step');
  await key('Enter', 13);
  await focus('.replay-day[data-index="2"]');
  await key('Enter', 13);
  assert.equal(await currentDay(), 'Oct 26');
  assert.equal(await evaluate('document.querySelector("#replay-alert").hidden'), true, 'dismissal survives returning to the day');

  // ---- evidence link lands on exactly one record ----
  await focus('.replay-day[data-index="6"]');
  await key('Enter', 13);
  await focus('#replay-alert button:first-of-type');
  await key('Enter', 13);
  assert.equal(await evaluate('document.querySelector("#record-search").value'), 'search ap-southeast-1 2026-10-30');
  assert.equal(await count('#daily-rows tr'), 1, 'the evidence link isolates the record');
  assert.equal(await focused('#records-title'), true, 'the records heading takes focus');
  assert.equal(await evaluate('new URLSearchParams(location.search).get("q")'), 'search ap-southeast-1 2026-10-30', 'the evidence query is in the URL');

  // ---- playback advances one day per six seconds ----
  await evaluate('document.querySelector("#replay").scrollIntoView({block: "center", behavior: "instant"})');
  await focus('.replay-day[data-index="0"]');
  await key('Enter', 13);
  await focus('#replay-play');
  await key('Enter', 13);
  await until(async () => await currentDay() === 'Oct 25', 'playback to advance one day');
  await focus('#replay-play');
  await key('Enter', 13);
  assert.equal(await read('#replay-play'), 'Play', 'pause stops the timer');

  // Leave the page in its default state for the range checks.
  await evaluate('(() => { const input = document.querySelector("#record-search"); input.value = ""; input.dispatchEvent(new Event("input")); })()');
  await evaluate('(() => { const select = document.querySelector("#service"); select.value = "all"; select.dispatchEvent(new Event("change")); })()');
  await waitText(actions, '#stat-requests', '44,133,921');
  await evaluate('window.scrollTo({top: 0, behavior: "instant"})');
}

async function checkAccessibility(client) {
  try { await client.call('Accessibility.enable'); } catch { /* the domain may already be live */ }
  const { nodes } = await client.call('Accessibility.getFullAXTree');
  const exposed = nodes.filter((node) => !node.ignored).map((node) => ({
    role: node.role?.value ?? '',
    name: node.name?.value ?? '',
    selected: node.properties?.find((property) => property.name === 'selected')?.value?.value,
    focusable: node.properties?.find((property) => property.name === 'focusable')?.value?.value,
  }));
  const find = (role, name) => exposed.find((node) => node.role === role
    && (name instanceof RegExp ? name.test(node.name) : node.name === name));

  assert.ok(find('link', 'Skip to content'), 'skip link is exposed');
  assert.ok(find('heading', 'Service health'), 'the page heading is exposed');
  assert.equal(find('combobox', 'Filter by service')?.focusable, true, 'service filter is a named, focusable combobox');
  assert.equal(find('combobox', 'Date range')?.focusable, true, 'range control is a named, focusable combobox');
  assert.equal(find('searchbox', 'Search records')?.focusable, true, 'records search is a named, focusable searchbox');
  assert.ok(find('heading', 'Search error rate is rising'), 'the finding is a labelled region with a heading');
  assert.equal(find('button', 'Show the search error rate trend')?.focusable, true, 'the finding CTA is a named button');

  const tabs = exposed.filter((node) => node.role === 'tab');
  assert.equal(tabs.length, 4, 'four trend tabs are exposed');
  for (const label of ['Requests', 'Error rate', 'p95 latency', 'Recorded spend']) {
    assert.ok(tabs.some((tab) => tab.name.startsWith(label)), label + ' tab is named');
  }
  assert.equal(tabs.filter((tab) => tab.selected === true).length, 1, 'exactly one tab is selected');

  assert.ok(find('group', 'Daily error rate heatmap'), 'the heatmap is a labelled group');
  assert.ok(find('button', /^search Oct 30, 2026: .*error rate$/), 'a heat cell is labelled with service, date and rate');
  assert.ok(find('button', /^search\s*\d+\.\d%/), 'a donut legend button is named with its share');
  assert.ok(find('list', 'Regional activity for the selected day'), 'the region list is a labelled list');

  const regions = exposed.filter((node) => node.role === 'listitem'
    && /^(Mumbai|Singapore|Ireland|N\. Virginia) \(/.test(node.name));
  assert.equal(regions.length, 4, 'each region row is named with its city, region and numbers');
  assert.equal(find('button', 'Pause rotation')?.focusable, true, 'the rotation control is named');

  assert.ok(find('group', 'Replay controls'), 'replay controls are a labelled group');
  for (const label of ['Play', 'Step', 'Restart']) {
    assert.equal(find('button', label)?.focusable, true, label + ' control is named and focusable');
  }
  // Column headers are styled `text-transform: uppercase`, and Chrome computes
  // the accessible name from rendered text, so the names really are uppercase.
  const headers = exposed.filter((node) => node.role === 'columnheader').map((node) => node.name);
  assert.deepEqual(headers, ['DATE', 'SERVICE', 'REGION', 'REQUESTS', 'ERRORS', 'P95 LATENCY', 'RECORDED SPEND']);
  assert.ok(exposed.filter((node) => node.role === 'status').length >= 2, 'live regions are exposed');
}

async function main() {
  assert.ok(executable && path.isAbsolute(executable), 'Pass the absolute Chromium executable path as the first argument');
  assert.equal(base.hostname, '127.0.0.1', 'Use the local app on 127.0.0.1');
  const apiResponse = await fetch(apiBase);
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
      // Only the deliberate fixture is excused, identified by its own payload.
      // A real load failure carries a different message and still fails here.
      if (message.includes('Expected browser test failure')) {
        diagnostics.push(message);
        return;
      }
      errors.push(message);
    });
    client.on('Network.requestWillBeSent', ({ request }) => {
      if (request.url.startsWith(apiBase)) { apiFetches++; apiUrls.push(request.url); }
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
    await checkHeadlines(actions, fleetHeadlines);

    await checkDashboard(client, actions, api);
    assert.equal(apiFetches, 1, 'the initial load fetches once and the service filter stays local');

    await checkAccessibility(client);
    await checkKeyboardWalk(actions);
    await checkCopyBrief(actions);
    await checkReplayAndGlobe(client, actions);
    assert.equal(apiFetches, 1, 'replay, globe, evidence links and hash navigation never refetch the snapshot: ' + apiUrls.join(' | '));

    await checkRanges(client, actions);
    assert.equal(apiFetches, 9, 'eight range requests on top of the initial load');

    await checkSearchAndUrl(client, actions);
    assert.equal(apiFetches, 12, 'the shared link, the refused range, and its fallback');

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
    await client.call('Page.navigate', { url });
    await until(() => actions.evaluate('document.querySelector("#dashboard")?.hidden === false'), 'reduced motion load');
    await checkHeadlines(actions, fleetHeadlines);
    assert.equal(await actions.evaluate('Boolean(window.smokeIntro)'), false, 'reduced motion never enters the intro');
    assert.equal(await actions.evaluate(`${JSON.stringify(introTargets)}.some((selector) =>
      document.querySelector(selector)?.getAnimations().some((animation) => animation.effect.getComputedTiming().duration > 1))`),
    false, 'reduced motion shows the filled charts immediately');
    assert.equal(await actions.evaluate('getComputedStyle(document.documentElement).scrollBehavior'), 'auto');
    const animationSeconds = Number.parseFloat(await actions.evaluate('getComputedStyle(document.querySelector(".card")).animationDuration'));
    assert.ok(animationSeconds <= 0.001, 'computed animation duration is at most 1 ms');
    await client.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await screenshot(client, 'service-health-desktop.png');
    await client.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await screenshot(client, 'service-health-mobile.png');

    const { buildSnapshot } = await import('../src/data.js');
    await checkFailureAndFixtures(client, actions, buildSnapshot, errors, diagnostics);
    console.log('Service health browser smoke passed: exact first paint, finding banner and CTA, coverage details, '
      + 'date ranges, inclusive custom range, range retry, shared URL state, records search, copy brief, '
      + 'snapshot replay with alerts and evidence links, regional globe, accessibility tree, keyboard walkthrough, '
      + 'pointer and keyboard filters, responsive layout, reduced motion, retry, empty, one-day and alternate-week data.');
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
