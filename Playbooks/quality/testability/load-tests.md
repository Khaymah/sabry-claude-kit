# Load tests

- **Situation:** "will it handle the launch / Black Friday / Ramadan traffic?", load testing before go-live, k6 scripts, "how many users can the server take?", a release that got slower, performance budgets per endpoint.
- **Skip when:** a prototype or internal tool with a handful of users; measure production metrics instead (`quality/observability/metrics.md`).
- **Decision:** k6 scripts of the top 3–5 money journeys run with an arrival-rate (open) model against a production-sized environment seeded to realistic volume, at expected peak × 2 (× 3 for sale events), and fail on budgets written before the run: p95 and p99 per endpoint, error rate, and no saturation of database connections, CPU, memory or event loop. Never against production, never against an empty database, never against live third-party providers.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Before launch: one peak test of the main journey, budgets as k6 thresholds |
| Standard | Before releases touching hot paths: average, peak, spike and soak scenarios; results compared per release |
| Advanced | SLA or sale events: distributed generators, failure injection during load, a recorded capacity model |

## Rules

### Minimum — always, never cut

- Budgets are written before the test, per endpoint (defaults when the owner has none: reads p95 ≤ 300 ms, writes p95 ≤ 800 ms, checkout p99 ≤ 2 s, errors < 0.1%), and enforced by k6 `thresholds` so the run fails.
- Data volume is realistic: the volume generator (`quality/testability/test-data.md` Advanced) seeds the expected 12-month size with skew (a few large tenants, many small); the script asserts row counts before starting.
- The target is a copy of production's shape (same instance size, Postgres version and settings, worker processes running), never production itself.
- Payment, SMS, email and other providers are replaced by stubs with realistic latency (300–800 ms) and a small failure rate (1% timeouts); no real messages or charges.
- Open model (`constant-arrival-rate`, `ramping-arrival-rate`), so a slow server receives more concurrent requests instead of fewer (no coordinated omission).
- Each virtual user has its own account, token and data drawn from a pool; nobody hits one row unless the hotspot is the thing under test.
- Expected business errors (`409 OUT_OF_STOCK`) are declared expected, so they don't count as failures and real failures aren't hidden.
- The seeded tokens in `users.json` are valid only on the load-test environment, expire within 24 hours, and the file is generated per run and git-ignored; the environment holds no copy of production personal data.
- Rate limits stay on during capacity runs except for the generator's allow-listed IPs, and one scenario runs from an unlisted IP to prove the limiter still answers `429` cheaply under load.
- Server metrics are captured for the run: DB pool waits, slow queries (`pg_stat_statements`), CPU, memory, event-loop lag, queue depth; a result without them is incomplete.

### Standard — adds

- Scenarios: average day, peak (× 2), spike (× 5 for one minute), soak (2–4 h at average) for leaks.
- Journey mix and think times from analytics (e.g. 80% browse, 15% cart, 5% checkout), not one endpoint hammered.
- Invariants checked after the run: stock never negative, no duplicate orders per idempotency key, ledger sums match (`quality/testability/concurrency-tests.md`).
- Results (RPS, p95, p99, errors per endpoint) stored per release; a regression over 20% blocks the release until explained.
- The load generator runs on a separate machine and stays under 80% CPU; warm-up is excluded from thresholds.
- Rate limits in the test environment are configured for the generator's IPs, or tested on purpose in a separate scenario.
- Background workers run during the test, and the queue must drain within 5 minutes after load stops.

### Advanced — adds

- Distributed k6 for loads one machine can't generate; failure injection (kill a worker, restart Postgres replica) during peak.
- A capacity model: maximum RPS before a budget breaks, per instance size, feeding infra sizing.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Database almost empty | The pre-run row-count check fails the test; results from an empty database are never reported |
| All virtual users log in as one account, or send only short Latin test strings | Rejected by review; per-VU accounts from a pool, and the request pool includes Arabic text and maximum-length fields |
| p95 within budget, p99 at 10 s on checkout | Fails: checkout has a p99 budget |
| Our own rate limiter returns `429` | Counted separately and fixed in configuration, not reported as capacity |
| Provider stub answers in 1 ms | Invalid: stubs carry latency and timeouts, so connection pools and timeouts are exercised |
| Load generator at 100% CPU | Run invalid; scale out the generator |
| Soak: memory grows 50 MB an hour | Fails as a leak (`quality/performance/memory.md`) |
| DB pool wait time above zero at peak | Investigate queries and pool size before adding instances (`quality/performance/query-performance.md`) |
| Cold cache right after a deploy | A separate first-minute scenario with empty caches |
| Old rows: years of history in large tenants | Seeded, so list and report endpoints are measured with real index depth |
| Data at 100×: future growth run (for example 20M orders, 40 checkouts/s) | Seeded to 100× today's volume; query plans compared with the 1× run; any seq scan on a hot path fails review; p95 budgets unchanged |
| Attacker-shaped traffic: 500 requests/s of failed logins from one IP during the peak | The limiter answers `429` in under 10 ms; checkout p95 for real users stays within budget |
| Twice / parallel: the script retries a timed-out order with the same idempotency key | One order per key after the run; duplicates fail the test |

## Example — Standard, k6

```js
import http from "k6/http"
import { check } from "k6"
import { SharedArray } from "k6/data"
import { uuidv4 } from "https://jslib.k6.io/k6-utils/1.4.0/index.js"

const Users = new SharedArray("Users", () => JSON.parse(open("./users.json")))
http.setResponseCallback(http.expectedStatuses({ min: 200, max: 299 }, 409))

export const options = {
  scenarios: {
    Checkout: {
      executor: "ramping-arrival-rate", startRate: 5, timeUnit: "1s", preAllocatedVUs: 200, maxVUs: 1000,
      stages: [{ target: 20, duration: "2m" }, { target: 40, duration: "10m" }, { target: 0, duration: "1m" }],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.001"],
    "http_req_duration{Name:ListProducts}": ["p(95)<300"],
    "http_req_duration{Name:CreateOrder}": ["p(95)<800", "p(99)<2000"],
  },
}

export default function () {
  const User = Users[(__VU * 7919 + __ITER) % Users.length]
  const Headers = { Authorization: `Bearer ${User.Token}`, "Content-Type": "application/json" }
  const List = http.get(`${__ENV.BASE_URL}/api/v1/products?Limit=20`, { headers: Headers, tags: { Name: "ListProducts" } })
  check(List, { "products 200": (R) => R.status === 200 })
  const ProductId = List.json("Data.0.Id")
  const Key = uuidv4()
  const Body = JSON.stringify({ Items: [{ ProductId, Quantity: 1 }] })
  const Order = http.post(`${__ENV.BASE_URL}/api/v1/orders`, Body, { headers: { ...Headers, "Idempotency-Key": Key }, tags: { Name: "CreateOrder" } })
  check(Order, { "order created or out of stock": (R) => R.status === 201 || R.status === 409 })
}
```

`users.json` is produced by the seed step with one token per seeded user; `options` is the name k6 requires. Run with `k6 run -e BASE_URL=https://staging.example.com checkout.js` from a separate machine.

Other stacks: Artillery or Locust follow the same rules (open model, seeded volume, thresholds that fail the run).

## Verify

- [ ] `[M]` The run fails when a threshold is exceeded (try a deliberately low budget once).
- [ ] `[M]` The pre-run check confirms seeded volume; no real provider was called.
- [ ] `[S]` After the peak run: no negative stock, no duplicate orders, queue drained within 5 minutes.
- [ ] `[S]` Results stored next to the previous release's for comparison.
- [ ] `[A]` The capacity model states max RPS per instance size.

## Pitfalls

- **Closed VU loops only** → a slow server gets less load and looks fine → arrival-rate executors.
- **Testing on an empty database** → every query is fast → seeded realistic volume.
- **Calling real providers** → SMS bills and blocked merchant accounts → stubs with latency.
- **Only client-side numbers** → no idea what saturated → server metrics in the same run.

## Related

`quality/testability/test-strategy.md` · `quality/testability/concurrency-tests.md` · `quality/testability/test-data.md` · `quality/performance/query-performance.md` · `quality/performance/memory.md` · `quality/reliability/backpressure.md`
