# Technical design

Node.js 24 serves a single page and a JSON snapshot from one process. The server reads the supplied file once at startup and computes summaries from accepted rows. The page fetches once and filters locally, so switching services updates the cards and table together without extra network requests.

| Stack | Setup | Trade-off |
| --- | --- | --- |
| Node.js standard library | One runtime and no packages | A small route map is enough for this project. |
| Express | One runtime and a dependency install | Routing helpers add little for four fixed routes. |
| Python standard library | One server runtime and no packages | The browser still needs JavaScript, so the project spans two languages. |

## API

`GET /api/usage` returns `range` (`from`, `to`), `services`, `rows`, `summaries` keyed by `all` and service name, and `quality`. Each row has `date`, `service`, `region`, `requests`, `errors`, `p95Ms`, and `costCents`. Missing latency and unknown costs are null.

Each summary has `requests`, `errors`, `errorRate`, `recordedSpendCents`, `observedServiceDays`, `expectedServiceDays`, `costRows`, and `acceptedRows`. The API reports rates as fractions and returns null when a metric is unavailable. An optional `investigation` contains `service`, `previous`, `current`, and `difference`. Both comparison ranges contain `from`, `to`, and `errorRate`.

`quality.conflicts` lists the date, service, and region of every withheld key. `quality.sourceGaps` lists dates and services with no source row. The browser scopes these notes with the same selector as the totals and displays them beside the daily table.

Usage logic runs in pure functions. HTTP serves a fixed set of assets and the snapshot. An unreadable or invalid dataset fails startup with a diagnostic. The browser presents a retry state when the request fails.
