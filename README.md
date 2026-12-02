# Morning Brief

Morning Brief is a service-usage dashboard for an operations lead reviewing the supplied 30-day snapshot.

## Run locally

Run this from the project directory with Node.js 24 and npm installed.

```sh
npm start
```

Open [Morning Brief](http://localhost:3000). Run `npm test` to verify data handling. There is no dependency installation step.

In PowerShell, use `npm.cmd start` and `npm.cmd test` if a different launcher intercepts `npm`.

## What shipped

The dashboard starts with fleet totals and filters down to any of the eight services. It flags `search` because its weighted request error rate rose from 0.84% to 2.70% across consecutive seven-day windows. **Investigate search** opens that service’s daily records.

The October snapshot contains 238 of 240 expected service-days after cleanup. Recorded spend excludes an unexplained negative cost. The dashboard shows the cost coverage and explains the two October 19 gaps alongside the table.

## Project notes

- [Product requirements and MVP](docs/PRD.md)
- [Technical design and stack decision](docs/TECHNICAL-DESIGN.md)
- [Data quality](docs/DATA-QUALITY.md)
- [Build and test plan](docs/BUILD-PLAN.md)

## One thing I’d change

Validate service identifiers and unique date, service, and region keys when usage is exported. An owner could then resolve an ambiguous record while its source is still available.
