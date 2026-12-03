# Fleet Health

[![CI](https://github.com/HailLucifer666/SafeAI-Dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/HailLucifer666/SafeAI-Dashboard/actions/workflows/ci.yml)

A service health dashboard for the October 2026 usage snapshot. It answers one
question before the reader scrolls: where is the fleet getting worse, when did
it start, and where in the world is it happening?

![Fleet Health](screenshot.png)

## The one decision

The finding is the first thing on the page, not a card in the third column.
For this snapshot it reads: search's error rate rose from 0.84% (Oct 17-23) to
2.70% (Oct 24-30), +1.85 points, and search added 28,661 of the fleet's 28,707
net new errors (99.8%). Its single button selects search, switches the trend to
error rate, focuses the trend heading and outlines the latest comparison week.

Everything below supports that answer: fleet totals, a daily trend, the
week-over-week comparison, the request distribution, a regional globe, a
seven-day replay, the error-rate heatmap, the records, and the data-quality
caveats in the footer.

## Run

Node.js 24 or later. No dependencies to install.

```sh
npm start
```

Open <http://127.0.0.1:3000>. In PowerShell use `npm.cmd start` and
`npm.cmd test` if a launcher intercepts `npm`.

`HOST` and `PORT` are validated at startup, so a typo stops the server with a
sentence instead of binding somewhere unexpected:

```sh
HOST=0.0.0.0 PORT=8080 npm start
```

## One-minute walkthrough

1. **Read the banner.** Search, 0.84% to 2.70%, +1.85 points, two complete
   weeks, and the attribution computed from the rows.
2. **Press its button.** The service filter becomes search, the trend switches
   to error rate, the trend heading takes focus, and the latest comparison week
   is outlined.
3. **Change the date range.** Full snapshot, last 14 days, last 7 days, or a
   custom inclusive range with bounded inputs. Every panel rescopes. Chosen
   with the last 7 days, the page says the comparison is unavailable rather
   than inventing one: a single complete week cannot be compared with a second.
4. **Search the records.** Service, region or ISO date; whitespace-separated
   terms all have to match, so `search ap-southeast-1 2026-10-30` isolates one
   record. The count updates and the empty state tells you how to undo it.
5. **Play the replay.** It walks Oct 24 to Oct 30, six seconds a day. The worst
   day is the last: search in ap-southeast-1 at 3.59% (9,911 of 276,439
   requests). The alert history keeps all five days at or above 2%, not just
   the ones you visited.
6. **Open the evidence.** "Open the matching records" jumps to the records
   table filtered to exactly that row, focused and in the URL.
7. **Copy the brief.** Scope, headline metrics, finding, attribution, coverage,
   caveats and the URL that restores this exact view, as plain text.

The range, the service and the search live in the URL (`service`, `from`, `to`,
`q`). Reload restores the view, and Back and Forward walk the ranges you used.

## Totals

| Range | Service-days | Requests | Errors | Error rate | Recorded spend |
| --- | ---: | ---: | ---: | ---: | ---: |
| Oct 1-30, all services | 238/240 | 44,133,921 | 167,073 | 0.38% | $16,616.27 |
| Oct 1-30, search | 30/30 | 6,930,654 | 79,002 | 1.14% | $3,314.21 |
| Oct 17-30 | 110/112 | 20,249,195 | 96,603 | 0.48% | $7,654.44 |
| Oct 24-30 | 56/56 | 10,454,127 | 62,655 | 0.60% | $3,974.71 |
| Oct 19 only | 6/8 | 953,777 | 3,404 | 0.36% | $386.58 |

The coverage gauge is always fleet-wide. The topbar chip, the footer and the
records follow the selection.

## API

`GET /api/usage` and `GET /api/usage?from=YYYY-MM-DD&to=YYYY-MM-DD`, both
inclusive, both answering:

```json
{ "range": { "from": "…", "to": "…" }, "bounds": { "from": "…", "to": "…" },
  "services": [], "rows": [], "summaries": {}, "quality": {} }
```

- `bounds` is the whole dataset's extent, so the date inputs stay inside it.
- Every range keeps all eight services. A service with no rows in the window is
  present with zero counts, a null rate, and its full expected service-days.
- One-sided, malformed, repeated, reversed and out-of-bounds ranges get a `400`
  with `{ "error": "…" }`. A malformed *source* record still throws, so a data
  fault never renders as the caller's bad request.
- Responses carry `Cache-Control: no-store` and the security headers below.

`src/handler.js` is the one request handler both deployments call: the Node
server in `src/server.js` and the Netlify Function in
`netlify/functions/usage.mjs`. They cannot answer the same URL differently.

## Data handling

The snapshot is used as supplied, with four documented interventions. An
identical October 12 payments record is counted once. The two conflicting
October 19 payments records are withheld as a conflict (not averaged, not
picked). The missing October 19 web-gateway record is a separate source gap.
The negative October 9 search cost is excluded from spend, and two missing p95
values read as unavailable rather than zero. All four are visible in the page,
not only in this file.

## Checks

```sh
npm test
```

25 tests: the exact fixture totals, range clipping, the 6-of-8 day, the finding
window, duplicates, normalized conflicts, negative cost, zero traffic, a
service with no rows in the window, every rejected range shape, HTTP status and
headers, the HOST/PORT validator, and the Netlify Function against the same
contract.

The browser regression needs a Chromium-based executable and a running app:

```sh
node scripts/browser-smoke.cjs "<absolute-chromium-executable>"
```

It covers exact first paint, the finding and its destination, the coverage
chip, every range, the inclusive custom range, a failed range, URL history, the
records search, the copy brief (clipboard and refused clipboard), the replay
including a real six-second advance, the globe, the accessibility tree, a
keyboard walkthrough, pointer and keyboard filters, 360/390/768/1280 px,
reduced motion, retry, empty, one-day and alternate-week fixtures. Screenshots
land in `.cache/`. Chrome and Brave both work; Brave is what this machine has.

`.github/workflows/ci.yml` runs the suite and the browser regression on Node 24
for every push and pull request, and uploads the screenshots.

## Accessibility

Verified by execution, in the browser regression:

- **Accessibility tree**: the skip link, the page heading, the finding heading
  and CTA, the service and date-range comboboxes, the records searchbox, four
  trend tabs with exactly one selected, the heatmap group and a labelled cell,
  a donut legend button, the region list with four named rows, the rotation
  control, the replay controls and day pills, and all seven column headers.
- **Keyboard walkthrough**: Tab from the top of the document reaches the skip
  link first, then the service filter, coverage chip, copy brief, date range,
  finding CTA, globe rotation, all three replay controls and the records
  search, in a bounded number of presses. Enter on the skip link moves focus to
  `main` rather than only scrolling.
- **Live regions**: range updates, replay day changes, copy confirmation and
  the failed-range notice all announce through `role="status"`. The replay
  alert is dismissible and its dismissal survives returning to that day.
- **Reduced motion**: no intro, no globe rotation, no autoplay, no smooth
  scrolling.
- **Canvas**: the globe is `aria-hidden`; the region list beneath it carries
  every number the canvas shows.

Two accessible-name defects were found and fixed this way: `listitem` takes no
name from its contents, so the four region rows were unnamed until each got an
`aria-label`; and uppercase styling leaks into computed names, so the five
form controls carry sentence-case `aria-label`s over their uppercase labels.
Static headings and column headers keep uppercase names, which is cosmetic.

**Narrator was not run.** I have no way to drive it here, so this README does
not claim it. The accessible names and roles above are what a screen reader
reads; how a specific one pronounces them was not verified.

## Deploy

`netlify.toml` publishes `public/`, bundles `netlify/functions/usage.mjs` with
esbuild, ships `service-usage.json` via `included_files`, and sets the security
headers on static responses. The function sets the same headers and
`no-store` on its own responses, because function responses do not inherit
`netlify.toml` header rules.

**The published site is still the previous manual upload.** At the time of
writing, <https://safeai-dashboard.netlify.app/> serves the earlier
self-contained build and `/api/usage` answers `404` there. Connecting that site
to this repository and merging to `main` replaces it; the previous deploy stays
in Netlify's deploy history, and `good-2026-12-03` is the matching git tag, so
the rollback is one click and one checkout away.

Security headers on every response, static and API:

```
Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
  connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none';
  form-action 'none'; object-src 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()
X-Frame-Options: DENY
```

## World map

`public/world.json` is Natural Earth 110m land (public domain,
<https://www.naturalearthdata.com/>), simplified to 89 rings and about 24 KB.
`scripts/build-world.mjs` reproduces it: it drops rings below 0.8 square
degrees, runs Ramer-Douglas-Peucker at a 0.35-degree tolerance, and rounds to a
tenth of a degree, which is finer than one pixel at the size the globe draws.

## One thing I'd change

Validate service identifiers and unique date, service and region keys when
usage is exported. The dashboard then displays a settled record instead of
deciding what to do about an ambiguous one — and the owner resolves it while
the source is still available. That is the upstream fix for the conflict and
the gap this page has to explain.

## Known debt

`public/app.js` (1759 lines) and `scripts/browser-smoke.cjs` (974) are over the
800-line house guideline. The app is one dependency-free IIFE so the script
order stays trivial; splitting it into ES modules is a behaviour-free refactor
that was not worth doing at the end of this build. The smoke's phases are
separate functions and split cleanly if it grows again.
