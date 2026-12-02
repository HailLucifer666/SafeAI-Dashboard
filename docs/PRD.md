# Product requirements

An operations lead has ten minutes each morning. Morning Brief should answer how much traffic the fleet handled, how often requests failed, and how much spend was recorded. The date shown reflects the latest day in the supplied snapshot.

## MVP

- Open on all eight services for October 1–30, 2026. Show requests, request error rate, and recorded spend for the current selection.
- Provide a labeled service selector. The metrics, coverage, and daily records update together.
- Show date, service, region, requests, errors, p95 latency, and recorded spend in descending date order.
- Show unavailable values and coverage gaps. Provide loading, retry, and empty states.
- Start the app and API together with `npm start`.

## Stretch and cut line

After the core passes, add one investigation callout that opens the service with the strongest qualifying increase in error rate. Date controls, text search, and charts are outside this build.

## Acceptance

The reviewer can start the app from a clean copy, change the selection with a keyboard, reconcile the figures with the cleaned records, and run a regression test that catches double-counted traffic.
