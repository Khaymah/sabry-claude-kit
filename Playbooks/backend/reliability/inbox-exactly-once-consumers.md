# Inbox: exactly-once effects for consumers

- **Situation:** consuming events from a provider or another system (payment webhooks, courier status callbacks, a RabbitMQ or SQS queue fed by another service, a polled provider feed), "the order was marked paid twice", "stock moved twice for one event", "the refund event came before the payment", a crash after processing but before acknowledging.
- **Skip when:** receiving and verifying the HTTP call (signature, raw body, `200` fast) is the whole question: `security/incoming-webhook-verification.md`. Our own outbox events between modules: `ProcessedEvents` in `architecture/events-side-effects.md`. Inbound email has its own table: `domains/messaging/inbound-email.md`.
- **Decision:** delivery is at least once and effects are exactly once: every received message is first a row in the inbox (`ProcessedWebhooks`, unique on `(TenantId, Provider, ConnectionId, EventId)`, also used for broker and polled feeds with `Provider` = the source); the consumer applies its database effects and flips that row from `Received` to `Done` with one conditional `UPDATE` in the same transaction, and anything external is an `Outbox` row in that transaction, called after commit with an idempotency key derived from the event id. Status names and limits are defaults when the project has none; the inbox claim in the effect's transaction, the tenant taken from the connection and validation of the payload are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider's webhooks changing our rows |
| Standard | Money or stock effects, several sources, broker consumers, out-of-order events |
| Advanced | High volume, replay tooling, per-source lag metrics, payload retention rules |

## Rules

### Minimum — always, never cut

- Record before acting: the receiver inserts the inbox row (`INSERT … ON CONFLICT DO NOTHING`) and only then acknowledges (HTTP `200`, broker `ack`); a duplicate hits the unique key and is acknowledged without a job.
- The consumer's transaction starts with `UPDATE "ProcessedWebhooks" SET "Status" = 'Done' … WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Received' RETURNING`; no row → already handled, return. Its business writes follow in the same transaction, so a crash rolls both back and a retry finds `Received` again.
- `TenantId` comes from the connection the message arrived on, never from the payload; business rows are loaded with that tenant.
- No provider, email or HTTP call inside that transaction: external effects are `Outbox` rows written with `Enqueue` / `EnqueueMany(Tx, TenantId, Jobs)` (`backend/reliability/background-jobs.md`) and their key is `<Provider>:<EventId>:<Effect>`, passed to the provider as its idempotency key.
- The payload is validated with a schema before the effect (amounts as integer minor units, `backend/data/money.md`); a verified but malformed message goes to `Dead`, not into retries.

### Standard — adds

- The row keeps `Type` (the provider's event type) and `ObjectId` (the provider object the event is about, used to re-fetch it, as in `integrations/stripe.md`), `Payload` (validated JSON, at most 1 MB), `Attempts`, `LastError`, `CreatedAt` (the receive time), `ProcessedAt`, `Outcome`, all in the one shared definition of `ProcessedWebhooks` in `security/incoming-webhook-verification.md`; a sweeper re-enqueues rows still `Received` after 1 minute.
- Out-of-order events: each effect is a state transition guarded in its `WHERE` (`"Status" IN ('Pending','Authorized')` for "paid") or by the provider's sequence or event time (`"LastEventAt" < $1`); an event that does not apply is recorded as `Done` with `Outcome = 'Stale'`, never re-applied over newer state.
- An event for a record not committed yet (`order not found`) is retried with backoff up to 10 attempts, then `Dead` and alerted; never silently dropped.
- Retries and dead letters follow `backend/reliability/retries-dead-letters.md`; replay is for `Dead` rows only.
- Rows are kept longer than the source's longest redelivery window (default 30 days); payloads may be cleared earlier, the dedupe key never is.

### Advanced — adds

- Per-source metrics: received/s, `Received` age p95, `Dead` count; alert when the oldest `Received` row is older than 5 minutes.
- A "re-run Done event" operation exists only for handlers whose effects are themselves keyed (natural unique keys), and is audited.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Twice / parallel: the same event delivered twice at the same moment | One insert wins on the unique key; the other gets no row, is acknowledged `200`, enqueues nothing |
| Two jobs for one inbox row run in parallel (sweeper and original) | The second's conditional `UPDATE` waits on the first's row lock, then matches no `Received` row and returns; one effect |
| Crash after the business commit, before the queue marked the job done | The job is retried, finds the row `Done`, returns; no second stock move |
| Effect commits, then the provider call in the outbox fails | The outbox job retries with the same `<Provider>:<EventId>:<Effect>` key; the provider sees one request per key |
| `payment.refunded` arrives before `payment.succeeded` | Refund needs status `Paid`: no match → retried with backoff until the payment event lands, then applied; after 10 attempts `Dead` and alerted |
| `order.shipped` (provider time 10:05) arrives after `order.delivered` (10:20) | The guarded update `"LastEventAt" < '10:05'` matches nothing; row `Done` with `Outcome = 'Stale'`; status stays `Delivered` |
| Verified event for connection A naming an order of tenant B | The order is loaded with A's tenant only → not found → retried like an early event, then `Dead` after 10 attempts with an alert; B's order is never read or changed |
| Amount `"150.5"` (major units) where minor units are expected, or a negative amount | Fails the payload schema → `Dead` with `Outcome = 'Invalid'`, never applied |
| Broker message acknowledged before the inbox insert committed, then the process dies | Never done: `ack` happens after commit, so the broker redelivers and the insert dedupes it |
| Data at 100×: 500 events/s, 40M inbox rows | Unique index serves the insert; the sweeper reads a partial index `("CreatedAt") WHERE "Status" = 'Received'`; `Done` rows older than the retention are deleted in batches of 10,000 |
| Old rows: events received before `Payload` was stored | A job re-fetches each from the provider API by id, outside any transaction, and stores `Payload`; the consumer never calls the provider inside its transaction |

## Example — Standard, Bun + Drizzle

```ts
export async function ConsumePaymentEvent(InboxId: string, TenantId: string) {
  await db.transaction(async (Tx) => {
    const [Row] = await Tx.update(ProcessedWebhooks)
      .set({ Status: "Done", ProcessedAt: sql`now()` })
      .where(and(eq(ProcessedWebhooks.Id, InboxId), eq(ProcessedWebhooks.TenantId, TenantId), eq(ProcessedWebhooks.Status, "Received")))
      .returning({ EventId: ProcessedWebhooks.EventId, Provider: ProcessedWebhooks.Provider, Payload: ProcessedWebhooks.Payload })
    if (!Row) return
    const Event = PaymentEventSchema.parse(Row.Payload)
    const [Order] = await Tx.update(Orders)
      .set({ Status: "Paid", PaidMinor: Event.AmountMinor, LastEventAt: Event.OccurredAt })
      .where(and(
        eq(Orders.TenantId, TenantId), eq(Orders.Id, Event.OrderId),
        inArray(Orders.Status, ["Pending", "Authorized"]), eq(Orders.TotalMinor, Event.AmountMinor), eq(Orders.Currency, Event.Currency),
      ))
      .returning({ Id: Orders.Id })
    if (!Order) return MarkUnapplied(Tx, TenantId, InboxId, Event)
    await EnqueueMany(Tx, TenantId, [
      { Name: "Email.PaymentReceipt", Data: { OrderId: Order.Id }, DedupeKey: `${Row.Provider}:${Row.EventId}:Receipt` },
    ])
  })
}
```

`MarkUnapplied` loads the order (same tenant) to decide the outcome inside the transaction: missing → throws `ORDER_NOT_FOUND_YET` (the transaction rolls back, the row stays `Received`, the job retries); already `Paid` or later → `Outcome = 'Stale'`; amount or currency mismatch → `Outcome = 'AmountMismatch'` and an alert. A `ZodError` from `parse` is caught by the job wrapper, which sets the row `Dead` in a separate statement; the wrapper also increments `Attempts` and stores `LastError` after any rollback: the error code only (`AppError` code or `PgCode(Err)`, `backend/data/advisory-locks.md`), never the raw Drizzle error, whose message carries the SQL and every parameter. The `DedupeKey` makes a second outbox row for the same event impossible.

Other stacks: Laravel `DB::transaction` with `where('Status', 'Received')->update()` and the affected-row count; MassTransit/NServiceBus inbox features where the project already uses them.

## Verify

- [ ] `[M]` Delivering one signed event three times produces one status change and one receipt email.
- [ ] `[M]` Throwing after the business write but before commit leaves the row `Received` and the order unchanged.
- [ ] `[S]` Refund-before-payment test: refund applied once after the payment event, in that order.
- [ ] `[S]` An older event after a newer one leaves the newer state and records `Stale`.
- [ ] `[A]` The oldest-`Received`-age alert fires when the consumer is stopped for 6 minutes.

## Pitfalls

- **Check "processed?" with a `SELECT`, then act, then mark** → two workers both act → conditional `UPDATE` as the first statement of the effect's transaction.
- **Marking `Done` in a separate transaction after the effect** → crash in between repeats the effect → same transaction.
- **Calling the provider inside the consumer transaction** → locks held during the call, and a rollback cannot undo the call → outbox with a derived key.
- **Deleting inbox rows after a day** → the provider's redelivery on day 3 is processed again → retention longer than the redelivery window.

## Related

`security/incoming-webhook-verification.md` · `architecture/events-side-effects.md` · `backend/reliability/idempotency.md` · `backend/reliability/retries-dead-letters.md` · `backend/reliability/background-jobs.md`
