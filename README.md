# Fleet Health

A service health dashboard for the October 2026 usage snapshot. It opens on the fleet and narrows to one service.

![Fleet Health dashboard](screenshot.jpg)

## The one decision

The page answers one question in under a minute: where is the fleet getting worse? The finding card names the service, the size and direction of the change, and links to that service's records. The rest of the page supports the answer: fleet totals, a daily trend, the week-over-week comparison, the request distribution, data quality, the heatmap, and the raw records.

## Run

Use Node.js 24 or later. The app uses the Node standard library and plain HTML, CSS, and JavaScript, with no dependencies to install.

```sh
npm start
```

Open [Fleet Health](http://127.0.0.1:3000). In PowerShell, use `npm.cmd start` and `npm.cmd test` if another launcher intercepts `npm`.

## What the page shows

- Use `Filter by service` to update requests, errors, error rate, recorded spend, and the daily records. Select `All services` to reset. The coverage gauge and the data quality card stay fleet-wide; the topbar status and footer notes follow the selection.
- Switch the daily trend among requests, error rate, p95 latency, and spend. The latency trend is the median of the reported p95 values for each day.
- The request distribution and error-rate heatmap show where traffic and errors concentrate. The heatmap covers all services; each cell divides total errors by total requests across that service's regions for the day. A day with no traffic has an unavailable rate.
- Follow the finding from the fleet view to the service. The card applies a 0.5 percentage-point threshold across two complete weeks. Search is the largest increase in this snapshot: 0.84% for October 17 to 23 to 2.70% for October 24 to 30, 1.85 points before rounding.
- Weekly changes need two consecutive seven-day windows with data on all 14 days and traffic in both. The spend change is unavailable when either window has no usable cost.
- Scope: the core dashboard, service filter, finding, and data tests are built. Date range and free-text search are not.

| Selection | Service-days | Requests | Errors | Error rate | Recorded spend | Rows with usable cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| All services | 238/240 | 44,133,921 | 167,073 | 0.38% | $16,616.27 | 237/238 |
| search | 30/30 | 6,930,654 | 79,002 | 1.14% | $3,314.21 | 29/30 |

The page loads dates, services, and cleaned rows from `GET /api/usage`, then filters them in the browser. Refresh replays the dashboard for the same snapshot. With reduced motion enabled, the final values appear immediately. A failed request shows Try again; a valid empty response shows an empty state.

## What I verified

- The Node suite covers exact duplicates, normalized conflicts, missing values, unequal request volumes, zero-request rates, the weekly investigation, and the supplied totals.
- The browser regression covers the intro, refresh, cancellation, exact totals, keyboard and pointer filters, the 390-pixel layout, reduced motion, retry, empty, one-day, and alternate-week data.
- The fleet and search totals in the table come from the same cleaned snapshot the page receives.

## Data handling

An identical October 12 payments record is counted once. The conflicting October 19 payments records were withheld, and the missing October 19 web-gateway record is a separate source gap. The negative October 9 search cost is excluded from spend. Two missing p95 values appear as unavailable.

## One thing I'd change

Validate service identifiers and unique date, service, and region keys when usage is exported. An owner could then resolve an ambiguous record while its source is still available.

## Checks

```sh
npm test
```

With the app running and a local Chromium executable available, run the browser regression in a second terminal. Quote the executable path if it contains spaces. The URL argument is optional and defaults to `http://127.0.0.1:3000`.

```sh
node scripts/browser-smoke.cjs "<absolute-chromium-executable>"
```

The browser suite writes screenshot evidence under `.cache/`.
