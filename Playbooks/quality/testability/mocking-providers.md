# Faking providers in tests

- **Situation:** testing code that calls a payment gateway, SMS or WhatsApp provider, email, courier, ERP, maps or an LLM API; "how do I mock Paymob", tests that hit the real sandbox and fail at random, an SMS bill from CI, a provider timeout nobody tested.
- **Skip when:** the dependency is ours and can run in the test (Postgres, our own services, pg-boss): use the real one (`quality/testability/integration-db.md`). Contract drift and recorded payload formats: `quality/testability/contract-tests.md`; incoming callbacks: `quality/testability/webhook-replay-tests.md`.
- **Decision:** two layers, never mixed. Services are tested with an in-memory fake of the port (`FakeSmsSender` from `architecture/ports-adapters.md`, or one built the same way for `IChargeCard`) that records calls and can be told to fail; each adapter is tested once against a local stub HTTP server on `127.0.0.1` that serves recorded provider responses, including errors, timeouts and malformed bodies. No test reaches the internet: a preload guard throws on any non-local request. The project's existing fake or stub tooling wins where it already decides this.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any external call: fake port in service tests, network guard |
| Standard | Money or messaging providers: adapter tests against a stub server with every failure mode |
| Advanced | Several providers behind one port: one shared adapter test suite every adapter must pass |

## Rules

### Minimum — always, never cut

- Mock only at the port of a system we do not own (`architecture/ports-adapters.md`); never mock `db`, Drizzle, our services, or the module under test.
- A test preload replaces `fetch` with a guard that allows only `127.0.0.1` and `localhost`; any other host throws `Network call in test: <host>`, so a forgotten real call fails loudly instead of billing or flaking.
- Test configuration holds fake credentials (`test_sk_000…`); real sandbox or live keys never exist in the test environment or CI test job.
- The fake records what it received (`Sent`, `Charges`) and the test asserts on it: recipient, amount in minor units, currency, idempotency key, tenant.
- Every service test that moves money or sends a message also runs with the fake set to fail, and asserts the state after failure (order still `PendingPayment`, message row `Failed`, nothing half-written).
- Provider calls in the code under test run outside any DB transaction; a fake that sleeps 2 s must not hold a row lock (`quality/testability/concurrency-tests.md`).

### Standard — adds

- Each adapter has a test file against a stub server (`Bun.serve({ port: 0 })`), base URL injected from settings, with one test per outcome: success, business decline (mapped to our code, e.g. `PAYMENT_DECLINED`), `401` bad credentials, `429` with `Retry-After`, `5xx`, timeout, invalid JSON, a valid JSON missing a field the adapter reads.
- The stub asserts the request too: method, path, auth header present, body fields, and the same `Idempotency-Key` on a retry.
- Stub responses come from the recorded, scrubbed fixtures of `contract-tests.md`, not hand-typed guesses of the provider's format.
- Timeouts are tested with a stub that never answers and an adapter timeout of 200 ms in the test, never by waiting the production 10 s.
- Assert the adapter's logs: the API key, card data and full phone numbers never appear (`quality/observability/logging.md`).

### Advanced — adds

- One shared suite (`RunChargeCardSuite(Adapter, Stub)`) runs against every adapter of a port, so a second provider proves the same behaviour.
- A nightly, non-blocking job runs the adapter suite against the real sandbox with sandbox keys from the CI secret store; failures alert, never block merges.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider times out after it may have accepted the charge | Adapter returns `Unknown`; the service leaves the payment `Pending` and a reconcile job looks it up; the test asserts no second charge with a new key |
| Retry after a `503` | Same `Idempotency-Key` on both calls (asserted by the stub); one charge recorded |
| Provider answers `200` with an amount different from the order | Service refuses to mark paid; the test with the fake returning `AmountMinor + 1n` asserts the order unchanged and an anomaly logged |
| Provider returns HTML from a proxy error page | Adapter maps the parse failure to `PROVIDER_RESPONSE_INVALID` (retryable); no `SyntaxError` escapes as `500` |
| `429` with `Retry-After: 30` | Adapter surfaces the delay to the job; the job reschedules, it does not loop |
| A test forgets to inject the fake and calls the real adapter | The network guard throws with the host name; the test fails, no message is sent |
| Attacker-shaped input: phone `+2010…` belongs to another tenant's customer id in the request | The service resolves the customer through the tenant filter → `404`; the fake's `Sent` stays empty |
| Secrets: adapter error includes the request it sent | Error and log carry the provider's code and our request id only; the test greps the captured log for the fake key and finds nothing |
| Data at 100×: 2,000 adapter and service tests | One stub server per file (started in `beforeAll`, reset per test), fakes in memory; no test waits on real time; the suite stays under its 2-minute budget |
| Twice / parallel: two test files run the same adapter at once | Each file has its own stub on its own random port; nothing shared |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Real = globalThis.fetch
const LOCAL = new Set(["127.0.0.1", "localhost", "[::1]"])

globalThis.fetch = Object.assign(async (Input: string | URL | Request, Init?: RequestInit) => {
  const Url = new URL(Input instanceof Request ? Input.url : String(Input))
  if (!LOCAL.has(Url.hostname)) throw new Error(`Network call in test: ${Url.host}`)
  return Real(Input, Init)
}, Real)
```

```ts
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test"

let Reply: () => Response | Promise<Response> = () => new Response(null, { status: 500 })
const Calls: { Path: string; Key: string | null; Body: unknown }[] = []
let Server: ReturnType<typeof Bun.serve>

beforeAll(() => {
  Server = Bun.serve({ port: 0, async fetch(Req) {
    Calls.push({ Path: new URL(Req.url).pathname, Key: Req.headers.get("Idempotency-Key"), Body: await Req.json() })
    return Reply()
  } })
})
beforeEach(() => { Calls.length = 0 })
afterAll(() => Server.stop(true))

const Adapter = () => CreateCourierAdapter({ BaseUrl: `http://127.0.0.1:${Server.port}`, ApiKey: "test_sk_000", TimeoutMs: 200 })

test("retries a 503 with the same idempotency key", async () => {
  let N = 0
  Reply = () => (++N === 1 ? new Response(null, { status: 503 }) : Response.json(Fixture("courier/create-shipment.ok.json")))
  const Result = await Adapter().CreateShipment({ OrderId: "o-1", CodAmountMinor: 25_000n, IdempotencyKey: "k-1" })
  expect(Result.Status).toBe("Created")
  expect(Calls.map((C) => C.Key)).toEqual(["k-1", "k-1"])
})

test("a provider that never answers becomes Unknown, not a crash", async () => {
  Reply = () => new Promise<Response>(() => {})
  const Result = await Adapter().CreateShipment({ OrderId: "o-2", CodAmountMinor: 25_000n, IdempotencyKey: "k-2" })
  expect(Result.Status).toBe("Unknown")
})
```

The guard file is listed in `bunfig.toml` under `[test] preload`. It only sees `fetch`: an SDK that uses `node:http` bypasses it, so inject that SDK's base URL from settings and also run the CI test job with no outbound network. `CreateCourierAdapter` is the project's adapter factory (base URL and timeout from settings in production); `Fixture` reads a recorded, scrubbed file. Service tests never see the stub: they pass `FakeSmsSender().Sender` or the port's fake as a parameter (`architecture/ports-adapters.md`).

Other stacks: Node/Vitest with `msw/node` (`setupServer`, `onUnhandledRequest: "error"`) plays both the stub and the guard; `nock.disableNetConnect()` for older suites; Laravel `Http::fake()` with `Http::preventStrayRequests()`.

## Verify

- [ ] `[M]` Unplugging the network (or pointing DNS nowhere) leaves the suite green.
- [ ] `[M]` Removing a fake injection in one test makes it fail with `Network call in test`.
- [ ] `[S]` Each adapter test file covers success, decline, `401`, `429`, `5xx`, timeout and invalid body.
- [ ] `[S]` `grep -rn "test_sk_\|live_sk\|sk_live" Test/` shows only fake keys.
- [ ] `[A]` A second adapter of the same port passes the shared suite unchanged.

## Pitfalls

- **`spyOn(PaymobAdapter, "Charge")` inside service tests and adapter tests alike** → the adapter's real parsing is never exercised → fake port for services, stub server for adapters.
- **Stubbing only the happy response** → the first provider outage becomes a `500` storm → one test per failure mode.
- **Hand-written provider JSON** → tests pass against a format the provider never sends → recorded fixtures.
- **Tests that call the sandbox in CI** → random failures and rate limits → nightly non-blocking job only.

## Related

`architecture/ports-adapters.md` · `quality/testability/contract-tests.md` · `quality/testability/test-strategy.md` · `backend/reliability/outbound-calls.md` · `quality/reliability/timeouts-retries.md` · `backend/reliability/idempotency.md`
