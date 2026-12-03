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
- Payment-style flows: insert `Payments` as `Pending` with the idempotency key and commit, call the provider outside the transaction, then update conditionally; if that update never happens, the webhook or a reconcile job completes it (`backend/reliability/idempotency.md`).
- Every job re-loads its rows with the tenant filter and re-checks state: the order may have been cancelled since it was enqueued.
- Messages to the user are honest: "a confirmation email is on its way", not "sent"; a screen that shows delivery reads the job's recorded status.

### Advanced — adds

- Workers run as their own systemd unit (`devops/process-manager-systemd.md`), so job CPU never raises request latency.
- Queue depth and oldest-job age are alerted; heavy intake beyond capacity answers `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order placed while the email provider is down | `201` for the order; the email job retries with backoff; the user sees no error |
| Payment provider takes 25 s to create the payment | Our 10 s timeout ends the call: `503 PROVIDER_UNAVAILABLE`; the client retries with the same idempotency key and reuses the `Pending` payment row |
| Process killed right after commit | The outbox row is already committed; the worker delivers it after restart |
| `void SendWelcomeEmail()` in a route during a deploy restart | Lost email; replaced by an outbox job |
| 50 MB Excel import uploaded | Request stores the file and an `Operations` row, answers `202` with the operation id; a job parses it |
| Job for an order that was cancelled after enqueue | Handler re-reads, sees `Cancelled`, completes without sending |
| Provider webhook processing takes 20 s | Recorded and answered `200` in under a second; processed by a job; the provider never retries for a timeout |
| Attacker: starts an expensive export 100 times a minute | Rate limit `429` and one active operation per user and type (`409` for a second one) |
| Job payload names a tenant that was deleted or a record of another tenant | Loaded with the payload's `TenantId`; not found → completed as skipped, nothing written |
| Data at 100×: 1,000 orders/min, each with 4 side effects | One multi-row `EnqueueMany` insert per order, not 4 round trips; workers scaled separately from the API |
| Twice / parallel: the user double-clicks "Place order" | Request idempotency key: one order, one set of jobs; jobs also carry `DedupeKey` `Order:<Id>:Confirmation` |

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

export async function StartPayment(TenantId: string, OrderId: string, IdempotencyKey: string) {
  const Payment = await db.transaction(async (Tx) => {
    const Order = await OrdersService.GetPayable(Tx, TenantId, OrderId)
    const [Row] = await Tx.insert(Payments)
      .values({ TenantId, OrderId, AmountMinor: Order.TotalMinor, Currency: Order.Currency, Status: "Pending", IdempotencyKey })
      .onConflictDoUpdate({ target: [Payments.TenantId, Payments.IdempotencyKey], set: { IdempotencyKey: sql`excluded."IdempotencyKey"` } })
      .returning()
    if (Row.OrderId !== OrderId) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
    return Row
  })
  if (Payment.ProviderUrl) return Payment.ProviderUrl
  const Intent = await ActivePaymentProvider().CreateIntent({ PaymentId: Payment.Id, AmountMinor: Payment.AmountMinor, Currency: Payment.Currency, IdempotencyKey })
  await db.update(Payments).set({ ProviderRef: Intent.Ref, ProviderUrl: Intent.Url })
    .where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, Payment.Id), eq(Payments.Status, "Pending")))
  return Intent.Url
}
```

`Idempotent` is the request-idempotency middleware of `backend/reliability/idempotency.md`. The no-op `DO UPDATE` returns the existing payment for a repeated key, so a retry reuses it, and the same key sent for another order is refused with `422`; the provider receives the same key and returns the same intent. `GetPayable` throws `404` for another tenant's order.

Other stacks: Laravel queued jobs dispatched `afterCommit` plus an outbox table; NestJS with BullMQ still writes the outbox row in the transaction.

## Verify

- [ ] `[M]` `grep -rnE "void [A-Z][A-Za-z]+\(|setTimeout\(" Src/Modules` finds no side effect started from a request.
- [ ] `[M]` No `fetch`, mailer or provider call inside a `db.transaction` callback.
- [ ] `[S]` With the email provider stubbed to fail, creating an order still returns 201 and the job retries.
- [ ] `[S]` Repeating `StartPayment` with the same key creates one payment row and one provider intent.
- [ ] `[A]` A load test of job intake keeps API p95 unchanged with workers on their own unit.

## Pitfalls

- **Sending email inside the request "because it is quick"** → slow or failing checkouts when the provider is slow → outbox job.
- **Enqueue after commit from the route** → lost jobs on crash → enqueue in the transaction.
- **Provider call inside the transaction** → row locks held for seconds, pool exhaustion → pending row, commit, call.
- **Job trusting the state at enqueue time** → emails for cancelled orders → re-read and re-check.

## Related

`backend/reliability/background-jobs.md` · `backend/api/long-running-operations.md` · `architecture/events-side-effects.md` · `backend/reliability/idempotency.md` · `quality/reliability/backpressure.md` · `security/incoming-webhook-verification.md`
