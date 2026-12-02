# Morning Brief

Morning Brief is a service health dashboard for an operations lead reviewing the supplied October 2026 usage snapshot. It opens on the fleet and lets you select a service to inspect its metrics and daily records.

## Run locally

From the project directory, use Node.js 24 or later and npm. The app uses the Node standard library and plain HTML, CSS, and JavaScript. It requires no dependency installation.

```sh
npm start
```

Open [Morning Brief](http://127.0.0.1:3000). In PowerShell, use `npm.cmd start` and `npm.cmd test` if a different launcher intercepts `npm`.

## Read the dashboard

- Use **Filter by service** to update requests, errors, error rate, recorded spend, and the daily records. Select **All services** to reset. Coverage and data quality are labeled fleet-wide where shown across all services.
- Switch the daily trend among requests, error rate, p95 latency, and spend. The latency trend shows the median of the available reported p95 values for each day.
- Use the request distribution and daily error-rate heatmap to see where traffic and errors are concentrated. The heatmap covers all services. Each rate divides total errors by total requests across that service's regions for that day. A day with zero requests has an unavailable rate.
- Follow the search investigation from the fleet view to the service. Its weighted request error rate increased from 0.84% on October 17–23 to 2.70% on October 24–30, a 1.85 percentage-point increase calculated before rounding.
- Weekly changes require two consecutive seven-day windows with data on all 14 days and positive traffic in both windows. The spend change is unavailable when either window has no usable cost.

| Selection | Service-days | Requests | Errors | Error rate | Recorded spend | Rows with usable cost |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| All services | 238/240 | 44,133,921 | 167,073 | 0.38% | $16,616.27 | 237/238 |
| search | 30/30 | 6,930,654 | 79,002 | 1.14% | $3,314.21 | 29/30 |

The page loads dates, services, and cleaned rows from `GET /api/usage` and filters the received data in the browser. Refresh replays the dashboard for the same saved snapshot. With reduced motion enabled, the final values appear immediately. It offers a retry after a failed request and an empty state when there are no usable records.

## Data handling

An identical October 12 payments record is counted once. The conflicting October 19 payments records were withheld and the missing October 19 web-gateway record is a separate source gap. The negative October 9 search cost is excluded from spend. Two missing p95 values appear as unavailable.

## Checks

Run the Node suite from the project directory. It covers data cleanup, fixture totals, the weekly investigation, and the API response.

```sh
npm test
```

With the app running and a local Chromium executable available, run the browser regression in a second terminal. Quote the executable path if it contains spaces. The URL argument is optional and defaults to `http://127.0.0.1:3000`.

```sh
node scripts/browser-smoke.cjs "<absolute-chromium-executable>"
```

The browser suite checks the fixture display, request counts, loading and retry, empty and one-day snapshots, keyboard and pointer interactions, a 390-pixel viewport, and reduced motion. It writes screenshot evidence under `.cache/`.

## One thing I’d change

Validate service identifiers and unique date, service, and region keys when usage is exported. An owner could then resolve an ambiguous record while its source is still available.
