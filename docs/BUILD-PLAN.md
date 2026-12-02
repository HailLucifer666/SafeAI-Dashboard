# Build and test plan

| Minutes | Deliverable |
| --- | --- |
| 0–8 | Draft the product requirements, technical design, data-quality notes, build plan, and README. |
| 8–25 | Write and run the failing regression, implement the data logic and API, then reconcile against the fixture. |
| 25–45 | Build the dashboard and exercise the service selector in a browser. |
| 45–52 | Add the investigation callout only after the core works and the tests pass. |
| 52–60 | Recheck startup and test commands, update the README with results, and inspect the submission files. |

## Verification

The data regression covers exact duplicates, normalized conflicts, missing values, uneven request volumes, and a zero-request denominator. The fixture check pins fleet and search totals. The browser check covers the service selector, the corresponding table and cards, and API failure recovery. If the investigation ships, check that incomplete comparison windows are excluded and the callout selects search.

## Observed results

Five Node tests passed on December 2, 2026. The tests caught the cleanup before it was implemented and failed again when conflicting rows were allowed back in. The comparison test failed before the rule was implemented and now verifies complete weeks, the exact threshold, and the tie break.

The Chromium check exercised keyboard service selection, reset, the investigation action, scoped data-quality notes, a mobile viewport, and successful retry after a blocked API request.

Create the implementation on a dedicated feature branch. Public publication requires the operator’s go-ahead.
