# Data quality

The supplied fixture has 241 raw rows across October 1–30, 2026 and eight canonical service names. The source file is retained as supplied.

| Finding | Treatment |
| --- | --- |
| October 12 payments-api appears twice with identical values. | Group by date, normalized service, and region. Keep one copy of an exact duplicate. |
| Two October 19 rows resolve to payments-api after case normalization. | Hold both conflicting records out. The mixed-case row resembles web-gateway, which is missing that day. Its identity remains unverified. |
| October 9 search reports a cost of −$130.28. | Treat the cost as unknown. Keep the traffic and latency values. |
| October 5 media-resize and October 15 auth-api have null p95 values. | Show latency as unavailable on those days. |
| The October 25 ledger row appears after October 26 records. | Sort by date after cleaning. |

Coverage compares distinct observed service-days with calendar days multiplied by the number of selected services. Spend sums usable integer cents and lists the count of accepted records contributing cost. Request error rate divides total errors by total requests. Daily p95 measurements are shown individually.

| Scope | Requests | Errors | Error rate | Recorded spend | Cost coverage | Service-days |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| All services | 44,133,921 | 167,073 | 0.38% | $16,616.27 | 237 of 238 | 238 of 240 |
| search | 6,930,654 | 79,002 | 1.14% | $3,314.21 | 29 of 30 | 30 of 30 |

For the investigation callout, compare October 24–30 with October 17–23. The dates come from the latest observation. Only services with coverage on all 14 days and positive traffic in both weeks qualify. The minimum increase is 0.50 percentage points. In the supplied snapshot, search has the largest increase at 1.85 percentage points, calculated before rounding the displayed rates.
