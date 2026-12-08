# Request or background work

- **Situation:** "should this run in the request or in a job", an endpoint that is slow because it sends email, "the user waits 8 seconds", what to do after saving, `void SendEmail()` without `await`, a webhook handler that times out, "start the payment and redirect".
- **Skip when:** the split is already decided and only the mechanics are open: jobs `backend/reliability/background-jobs.md`, tracked long operations `backend/api/long-running-operations.md`, outbox and handlers `architecture/events-side-effects.md`. This file decides which one.
- **Decision:** the request does only what the user needs to see the result of their action and what must commit with it: validate, authorize, the business writes in one short transaction, and the `Outbox` or job rows for everything else (`EnqueueMany(Tx, TenantId, Jobs)`), then answers. Anything that calls a third party without the user needing its answer, can be retried on its own, or takes more than ~200 ms runs in a job; a third-party answer the user must wait for (a payment URL) is called in the request but outside any transaction, with a timeout and an idempotency key; work the user tracks and that takes seconds or more is a `202` operation. Budgets and codes are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Outbox or transactional enqueue for every side effect; no fire-and-forget |
| Standard | Request budgets per layer, payment-style "pending row then call", re-checks in handlers |
| Advanced | Separate worker processes, queue-depth alerts, `503 OVERLOADED` when intake exceeds capacity |

## Rules

### Minimum — always, never cut

| Work | Where |
|---|---|
| Validation, authorization, business writes, audit row | Request, one transaction |
| Email, SMS, push, outgoing webhooks, search index, read models | Job from an `Outbox` row written in that transaction |
| Provider answer the user needs now (payment URL, address check) | Request, after the transaction, timeout, idempotency key |
| PDF batch, export, import, bulk action the user follows | `202` operation |
| Incoming webhook | Verify, record in `ProcessedWebhooks`, answer `200` fast, process in a job |

- No network call inside a database transaction.
- No fire-and-forget promise (`void Mailer.Send(…)`, `setTimeout`): a deploy or crash loses it and its error is unhandled.
- Enqueue inside the business transaction, never "after commit" from request code: a crash between the two loses the job.

### Standard — adds

- Timeouts nest: provider call (default 10 s) < request handler < Nginx `proxy_read_timeout` (60 s by default).
- Payment-style flows: under the order's row lock reuse the live `Pending` `PaymentAttempts` row or insert one, commit, then call the provider outside the transaction with `MerchantOrderId` as its idempotency key; the callback or the reconcile job completes it (`domains/payments-egypt/gateway-checkout.md`).
- Every job re-loads its rows with the tenant filter and re-checks state: the order may have been cancelled since it was enqueued.
- Messages to the user are honest: "a confirmation email is on its way", not "sent"; a screen that shows delivery reads the job's recorded status.

### Advanced — adds

- Workers run as their own systemd unit (`devops/process-manager-systemd.md`), so job CPU never raises request latency.
- Queue depth and oldest-job age are alerted; heavy intake beyond capacity answers `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order placed while the email provider is down | `201` for the order; the email job retries with backoff; the user sees no error |
| Payment provider takes 25 s to create the payment | Our 10 s timeout ends the call: `503 PROVIDER_UNAVAILABLE`; the retry finds the same `Pending` attempt and calls the gateway again with its `MerchantOrderId` |
| Process killed right after commit | The outbox row is already committed; the worker delivers it after restart |
| `void SendWelcomeEmail()` in a route during a deploy restart | Lost email; replaced by an outbox job |
| 50 MB Excel import uploaded | Request stores the file and an `Operations` row, answers `202` with the operation id; a job parses it |
| Job for an order that was cancelled after enqueue | Handler re-reads, sees `Cancelled`, completes without sending |
| Provider webhook processing takes 20 s | Recorded and answered `200` in under a second; processed by a job; the provider never retries for a timeout |
| Attacker: starts an expensive export 100 times a minute | Rate limit `429` and one active operation per user and type (`409` for a second one) |
| Job payload names a tenant that was deleted or a record of another tenant | Loaded with the payload's `TenantId`; not found → completed as skipped, nothing written |
| Data at 100×: 1,000 orders/min, each with 4 side effects | One multi-row `EnqueueMany` insert per order, not 4 round trips; workers scaled separately from the API |
| Twice / parallel: the user double-clicks "Place order", or presses "Pay" in two tabs | Request idempotency key: one order, one set of jobs (jobs also carry `DedupeKey` `Order:<Id>:Confirmation`); the second "Pay" waits on the order lock and gets the same `Pending` attempt |

## Example — Standard, Bun + Hono + Drizzle

```ts
OrdersRoutes.post("/", Auth, Idempotent, zValidator("json", CreateOrderInput), async (C) => {
  const TenantId = C.get("TenantId")
  const Order = await db.transaction(async (Tx) => {
    const Created = await OrdersService.Create(Tx, TenantId, C.req.valid("json"))
    await EnqueueMany(Tx, TenantId, [
      { Name: "Email.OrderConfirmation", Data: { OrderId: Created.Id }, DedupeKey: `Order:${Created.Id}:Confirmation` },
      { Name: "Notifications.NewOrder", Data: { OrderId: Created.Id }, DedupeKey: `Order:${Created.Id}:Notify` },
    ])
    return Created
  })
  return C.json({ Success: true, Data: Order, Message: "orders.created" }, 201)
})

export async function StartPayment(TenantId: string, OrderId: string) {
  const Attempt = await db.transaction(async (Tx) => {
    const Order = await OrdersService.LockPayable(Tx, TenantId, OrderId)
    const [Live] = await Tx.select().from(PaymentAttempts).where(and(eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.OrderId, OrderId),
      eq(PaymentAttempts.Status, "Pending"), eq(PaymentAttempts.AmountMinor, Order.TotalMinor), eq(PaymentAttempts.Currency, Order.Currency))).limit(1)
    if (Live) return Live
    const [Created] = await Tx.insert(PaymentAttempts)
      .values({ TenantId, OrderId, MerchantOrderId: crypto.randomUUID(), Status: "Pending", AmountMinor: Order.TotalMinor, Currency: Order.Currency })
      .returning()
    return Created
  })
  return ActivePaymentProvider().CreateCheckout({ MerchantOrderId: Attempt.MerchantOrderId, AmountMinor: Attempt.AmountMinor, Currency: Attempt.Currency })
}
```

`Idempotent` is the request-idempotency middleware of `backend/reliability/idempotency.md`. `StartPayment` follows `domains/payments-egypt/gateway-checkout.md`: `LockPayable` takes `SELECT … FOR UPDATE` on the order with the tenant filter (`404` for another tenant's order, `409` when it is not payable), so two tabs or a retry find the same `Pending` attempt; the gateway call runs after commit, with `MerchantOrderId` as the provider's idempotency key, so a retry after a timeout does not open a second gateway order.

Other stacks: Laravel queued jobs dispatched `afterCommit` plus an outbox table; NestJS with BullMQ still writes the outbox row in the transaction.

## Verify

- [ ] `[M]` `grep -rnE "void [A-Z][A-Za-z]+\(|setTimeout\(" Src/Modules` finds no side effect started from a request.
- [ ] `[M]` No `fetch`, mailer or provider call inside a `db.transaction` callback.
- [ ] `[S]` With the email provider stubbed to fail, creating an order still returns 201 and the job retries.
- [ ] `[S]` Two parallel `StartPayment` calls for one order create one `PaymentAttempts` row.
- [ ] `[A]` A load test of job intake keeps API p95 unchanged with workers on their own unit.

## Pitfalls

- **Sending email inside the request "because it is quick"** → slow or failing checkouts when the provider is slow → outbox job.
- **Enqueue after commit from the route** → lost jobs on crash → enqueue in the transaction.
- **Provider call inside the transaction** → row locks held for seconds, pool exhaustion → pending row, commit, call.
- **Job trusting the state at enqueue time** → emails for cancelled orders → re-read and re-check.

## Related

`backend/reliability/background-jobs.md` · `backend/api/long-running-operations.md` · `architecture/events-side-effects.md` · `backend/reliability/idempotency.md` · `quality/reliability/backpressure.md` · `security/incoming-webhook-verification.md`
