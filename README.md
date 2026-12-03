# Fleet Health

[![CI](https://github.com/HailLucifer666/SafeAI-Dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/HailLucifer666/SafeAI-Dashboard/actions/workflows/ci.yml)

- **Live dashboard:** [safeai-dashboard.netlify.app](https://safeai-dashboard.netlify.app)
- **API:** [Usage data](https://safeai-dashboard.netlify.app/api/usage)

Fleet Health turns the October 2026 service usage snapshot into an operational decision about which service to investigate first. Its error rate rose from 0.84% (October 17–23) to 2.70% (October 24–30), an increase of 1.85 percentage points. Search accounts for 28,661 of the fleet's 28,707 net new errors (99.8%). The finding links to the matching service trend; daily records provide the evidence below.

![Fleet Health dashboard](screenshot.png)

## Run and check

Use Node.js 24 or later. Start the API and dashboard with one command.

```sh
npm start
```

Open <http://127.0.0.1:3000>. Run `npm test` for the data and API checks. CI also runs the browser smoke test. To run it locally, keep the server running and pass a Chromium executable to `node scripts/browser-smoke.cjs "<absolute-path>"`.

## Reviewer walkthrough

1. Read the finding, then use its button to select search and inspect the error-rate trend and week-over-week comparison.
2. Check the fleet totals, service coverage, and daily records. The coverage count reflects missing or withheld service-days rather than treating them as zero traffic.
3. **Date range (stretch):** Choose the full snapshot, the last 14 or 7 days, or a custom inclusive range. A seven-day view withholds the two-week comparison because it has no prior week in scope.
4. **Record search (stretch):** Search by service, region, or date. For example, `search ap-southeast-1 2026-10-30` isolates one record. Range, service, and search selections are stored in the URL so a reviewer can reload or share the same view.

## Fixture and data quality

| Scope | Service-days | Requests | Errors | Error rate | Recorded spend |
| --- | ---: | ---: | ---: | ---: | ---: |
| October 1–30, fleet | 238/240 | 44,133,921 | 167,073 | 0.38% | $16,616.27 |
| October 1–30, search | 30/30 | 6,930,654 | 79,002 | 1.14% | $3,314.21 |
| October 17–30, fleet | 110/112 | 20,249,195 | 96,603 | 0.48% | $7,654.44 |
| October 24–30, fleet | 56/56 | 10,454,127 | 62,655 | 0.60% | $3,974.71 |

An identical October 12 payments row is counted once. Two conflicting October 19 payments rows are withheld, and the missing October 19 web-gateway row remains a separate source gap. A negative October 9 search cost is excluded from recorded spend. Missing p95 values display as unavailable. These caveats appear in the dashboard.

## API

`GET /api/usage` returns the full snapshot. `GET /api/usage?from=YYYY-MM-DD&to=YYYY-MM-DD` returns an inclusive range. Both return `range`, full-data `bounds`, `services`, cleaned `rows`, `summaries`, and `quality` caveats. Invalid, repeated, incomplete, reversed, or out-of-bounds dates receive a `400` JSON error. The local server and Netlify Function call the same response builder in `src/handler.js`.

## Upstream improvement

Validate service identifiers and unique date, service, and region keys when usage is exported. The source owner can then resolve duplicate conflicts and gaps while the original records are available, before the dashboard has to withhold or explain them.
