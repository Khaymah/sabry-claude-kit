# Webhook replay tests

- **Situation:** testing payment, courier or WhatsApp callbacks; "the provider sent the same webhook three times", "paid" arriving after "failed", forged or old callbacks, re-processing a day of webhooks after a bug fix, a provider outage that dumps thousands of queued events at once.
- **Skip when:** no third party calls us. How the endpoint must behave: `security/incoming-webhook-verification.md`; recorded payload formats: `quality/testability/contract-tests.md`; dedupe and jobs: `backend/reliability/idempotency.md`.
- **Decision:** every incoming webhook has a replay suite that sends recorded, scrubbed provider events re-signed with a test secret through the real HTTP route and job: the same event repeated and in parallel produces one `ProcessedWebhooks` row, one job and one business effect; tampered, stale, foreign-connection and unknown-connection events change nothing; events arriving out of order never move a record backwards; and the operator's replay command, run twice over the same range, adds no second effect. The project's existing route, table and job names win where they already decide this; once-only effects and signature checks before any write are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any incoming webhook: duplicate, tampered and stale events |
| Standard | Money or several tenants' connections: parallel duplicates, cross-connection, out-of-order sequences, job retried after a crash |
| Advanced | High volume: burst replay at outage scale, replay command over a date range, nightly replay of the fixture library |

## Rules

### Minimum — always, never cut

- Fixtures are recorded provider payloads scrubbed of card data, phones, names and live secrets, re-signed in the test with the connection's test secret by the same scheme the provider uses (`contract-tests.md`).
- Tests go through the HTTP route with raw bytes (`App.request` with the exact body string), so the raw-body verification is exercised; never by calling the job with a parsed object only.
- The same valid event sent three times answers `200` three times and leaves one `ProcessedWebhooks` row, one job and one effect (one payment row, one ledger entry, one status change, one customer message).
- A one-byte change in the body, a missing or wrong-length signature header → `401 WEBHOOK_SIGNATURE_INVALID`, no row, no job.
- Every test asserts the business tables, not only the HTTP status: order status, payments, ledger, outbox.

### Standard — adds

- Ten copies of one event sent in parallel: one row, one job, one effect (`quality/testability/concurrency-tests.md`).
- Stale timestamp (outside the 5-minute tolerance) → `401`; an event signed with tenant B's connection secret sent to A's connection URL → `401`; an unknown `ConnectionId` → `404`.
- A correctly signed event for connection A that references tenant B's order: `200`, no change to B's order, an anomaly recorded.
- Out-of-order sequences from the provider's real flows: `failed` after `paid` does not unpay; `refunded` before `paid` is parked or retried later, never applied to an unpaid order; a later duplicate of `paid` is a no-op (`backend/workflows/state-machines.md`).
- The job is run twice for the same row (crash after effect, before marking `Processed`): the effect stays single because the business write is guarded by its own unique key.
- A verified but malformed event is answered `200`, dead-lettered, and never retried forever.

### Advanced — adds

- Burst test: 5,000 distinct events posted at 500 per second; handler p95 under 50 ms, queue drains at its own concurrency, no event lost (`ProcessedWebhooks` count equals sent).
- The replay command (`ReplayWebhooks({ Provider, ConnectionId, From, To })`) re-enqueues recorded events in pages; run twice over the same range, the second run changes nothing; it requires an admin permission and is audit-logged.
- Nightly: the whole fixture library replays against a fresh database and asserts final states.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same `paid` event three times, seconds apart | Three `200`s; one payment row; order `Paid` once; one receipt message queued |
| Same event ten times in parallel | `ON CONFLICT DO NOTHING` on `(Provider, ConnectionId, EventId)`: one row, one job |
| Body re-serialised by a middleware before the route | Signature fails → `401`; the test sends exact bytes, so a parser added before the route breaks this test |
| Event timestamp 2 hours old, valid signature | `401` (stale); without a signed timestamp, the unique event id makes it a `200` no-op |
| `failed` arrives after `paid` for the same order | Order stays `Paid`; the late event is recorded and ignored |
| Attacker: tenant B signs an event with B's secret using an event id A will receive, posted to B's connection | Stored under B's `ConnectionId`; A's real event still inserts and runs |
| Signed event on connection A naming tenant B's order | `200`; B's order unchanged; anomaly event raised |
| Job crashes after inserting the payment but before marking the webhook processed | Retry hits the payment's own unique key (`(TenantId, Provider, ProviderTransactionId)`, the project's if it has one) and skips; no second payment, no second receipt |
| Replay command run twice over yesterday after a bug fix | First run applies the missing effects; second run changes nothing; both audit-logged with counts |
| Data at 100×: 50,000 events replayed after an outage | Paged by `(ReceivedAt, Id)` 1,000 at a time into the queue; one insert per event, no `Promise.all` over all rows; user traffic p95 unchanged |
| Twice / parallel: provider retries while our job is still running | The second delivery hits the unique key and returns `200`; the running job finishes once |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createHmac } from "node:crypto"
import { expect, test } from "bun:test"

function Signed(Secret: string, Body: string, At = Math.floor(Date.now() / 1000)) {
  const V1 = createHmac("sha256", Secret).update(`${At}.${Body}`).digest("hex")
  return { "Content-Type": "application/json", "Webhook-Signature": `t=${At},v1=${V1}` }
}

const Post = (ConnectionId: string, Body: string, Headers: Record<string, string>) =>
  App.request(`/webhooks/acme/${ConnectionId}`, { method: "POST", body: Body, headers: Headers })

test("one paid event, ten parallel deliveries, one payment", async () => {
  const { Connection, Order } = await CreatePaidFlowFixture({ TotalMinor: 15_050n })
  const Body = FixtureText("acme/payment-succeeded.json", { OrderId: Order.Id, AmountMinor: "15050", EventId: crypto.randomUUID() })
  const Results = await Promise.all(Array.from({ length: 10 }, () => Post(Connection.Id, Body, Signed(Connection.TestSecret, Body))))
  expect(Results.map((R) => R.status)).toEqual(Array(10).fill(200))
  await DrainJobs("Webhooks.Process")
  expect(await CountRows(Payments, Order.TenantId, Order.Id)).toBe(1)
  expect(await OrderStatus(Order.TenantId, Order.Id)).toBe("Paid")
})

test("tampered and stale events change nothing", async () => {
  const { Connection, Order } = await CreatePaidFlowFixture({ TotalMinor: 15_050n })
  const Body = FixtureText("acme/payment-succeeded.json", { OrderId: Order.Id, AmountMinor: "15050", EventId: crypto.randomUUID() })
  const Tampered = await Post(Connection.Id, Body.replace("15050", "15051"), Signed(Connection.TestSecret, Body))
  const Stale = await Post(Connection.Id, Body, Signed(Connection.TestSecret, Body, Math.floor(Date.now() / 1000) - 600))
  expect([Tampered.status, Stale.status]).toEqual([401, 401])
  expect(await CountRows(ProcessedWebhooks, Order.TenantId)).toBe(0)
  expect(await OrderStatus(Order.TenantId, Order.Id)).toBe("PendingPayment")
})
```

The signing scheme matches the timestamp + HMAC-SHA256 example in `security/incoming-webhook-verification.md`; for Paymob, build the signed string from its documented fields with HMAC-SHA512 instead. `FixtureText` returns the recorded JSON as a string with the named fields replaced; `DrainJobs` runs the queue's handler for pending jobs in the test; `CountRows` and `OrderStatus` read through the tenant filter. The order fixture's totals satisfy the `CHECK`.

Other stacks: Stripe's `stripe.webhooks.generateTestHeaderString` signs test payloads; Laravel and Express tests post the raw string the same way.

## Verify

- [ ] `[M]` Three identical deliveries leave one effect row in every business table the job writes.
- [ ] `[M]` A one-byte body change returns `401` and writes nothing.
- [ ] `[S]` Ten parallel deliveries leave one `ProcessedWebhooks` row and one job.
- [ ] `[S]` `failed` after `paid` leaves the order `Paid`.
- [ ] `[A]` Running the replay command twice over one day changes nothing the second time.

## Pitfalls

- **Testing the job with a parsed object only** → raw-body and signature bugs ship → post exact bytes through the route.
- **Asserting `200` only** → duplicate payments hidden behind correct statuses → count business rows.
- **Hand-written provider payloads** → the real provider format breaks parsing → recorded, scrubbed fixtures.
- **Replay over all rows with `Promise.all`** → connection pool exhausted, user traffic stalls → paged enqueue.

## Related

`security/incoming-webhook-verification.md` · `backend/reliability/idempotency.md` · `quality/testability/contract-tests.md` · `quality/testability/concurrency-tests.md` · `domains/payments-egypt/gateway-checkout.md` · `backend/reliability/retries-dead-letters.md`
