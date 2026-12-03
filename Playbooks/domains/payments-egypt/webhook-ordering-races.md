# Payment webhooks out of order

- **Situation:** payment callbacks that arrive in the wrong order or race each other: "refund came before the payment", "failed" after "paid", two partial refunds in reverse order, a chargeback before we marked the order paid, the callback beating our own database commit, the redirect racing the callback, a replay of a day of events after an outage, "the order went back to pending".
- **Skip when:** receiving, verifying and deduplicating the HTTP call (`security/incoming-webhook-verification.md`); the generic inbox and exactly-once consumer (`backend/reliability/inbox-exactly-once-consumers.md`), which this file applies to payment states; the checkout flow itself (`domains/payments-egypt/gateway-checkout.md`).
- **Decision:** payment records move only forward on a fixed ladder, where each event names the states it may move from in a conditional `UPDATE … WHERE "Status" IN (…)` (a verified `Paid` may overtake `Pending`, `Failed`, `Expired` and `CreateFailed`; nothing moves a `Paid` attempt back), cumulative figures such as the refunded total only grow (`GREATEST`), an event that needs a state we have not reached yet (refund before paid) is retried with backoff and then settled by a status inquiry, and an event that does not apply is stored `Stale` and, for money, triggers an inquiry whose answer is the truth; provider timestamps and arrival order are never used to decide the final state. Status names and retry counts are defaults when the project has none; forward-only transitions, conditional updates and inquiry over guessing are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One gateway, pay and fail events only |
| Standard | Refunds, partial refunds, voids and chargebacks by webhook; replays after outages |
| Advanced | Several gateways, high volume, an event log per payment and replay tooling |

## Rules

### Minimum — always, never cut

- Transitions are a table in code, one entry per target state with its allowed source states; every write is `UPDATE … WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" IN (<sources>) RETURNING`. No read-then-write.
- Ladder for `PaymentAttempts` (statuses: `domains/payments-egypt/gateway-checkout.md`): `Pending`/`Submitted` → `Paid`; `Pending`/`Submitted` → `Failed`; `Pending` → `Expired`; `Failed`/`Expired`/`CreateFailed` → `Paid` (a verified success always wins, including a late one on an attempt given up after a failover, `multi-gateway-routing.md`); `Paid` never goes back. Refund, void and dispute effects live in their own rows (`Refunds`, `Chargebacks`), never as a status that hides `Paid`.
- Events for one attempt are applied one at a time: the job locks the attempt row (`FOR UPDATE`) before deciding (`domains/payments-egypt/gateway-checkout.md` `ApplyPaymentResult`).
- An event for a record we do not have yet (callback before our commit, refund before the payment event) is retried with backoff, never dropped and never applied to "something close".
- Amounts and currency are compared with our row before any money state changes; a mismatch is flagged, not applied (`backend/data/money.md`).
- `TenantId` comes from the connection that verified the event; a reference to another tenant's record is an anomaly, never a write (`security/incoming-webhook-verification.md`).

### Standard — adds

- Each refund event is keyed by the provider's refund id (`Refunds.ProviderRefundId` unique per connection), so two partial refunds in any order become two rows; the payment's `RefundedMinor` is `GREATEST(current, provider's cumulative)` when the provider sends a cumulative figure, or the sum of our `Succeeded` refund rows when it does not.
- A refund or void event for an attempt that is not `Paid` yet: retried up to 10 times over about 30 minutes; then the job inquires the payment at the provider and applies the payment result first, then the refund.
- A chargeback event before `Paid`: the `Chargebacks` row is stored at once (deadlines run from the provider's date, `domains/fintech/chargebacks.md`), and the payment is linked when it arrives.
- `Stale` events (a `failed` after `Paid`, a `pending` after `Failed`) are recorded on the inbox row with `Outcome = 'Stale'`; a stale event that disagrees on money (provider says refunded, we say paid with no refund row) enqueues a status inquiry through the outbox.
- When the provider gives a sequence or version on the object, store it (`LastEventSeq`) and ignore lower ones; event creation time is only a tie-breaker for display, never a decision.
- The browser redirect never writes state; it reads our status (`frontend/payment-return-ui.md`).

### Advanced — adds

- Append-only `ProviderEvents` per attempt (verified payloads, our received time); the attempt's state can be rebuilt as the highest reachable state of its events, and a nightly check compares it with the stored state.
- Replays after an outage are processed per attempt in provider order where available; a property test feeds random permutations of a recorded event set and asserts the same final state (`quality/testability/webhook-replay-tests.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `refund.succeeded` arrives before `payment.succeeded` | Refund job retries; the payment applies, then the refund; final: `Paid` with `RefundedMinor` set |
| Refund event retried 10 times, payment event never came | Inquiry at the provider; its payment result is applied, then the refund |
| `failed` arrives after `paid` for the same attempt | Conditional update matches nothing; `Stale`; status stays `Paid` |
| `failed` first, then `paid` (customer retried on the gateway page) | `Failed` → `Paid` is allowed; order paid once |
| Partial refunds of 100 and 200 arrive in reverse order | Two rows by provider refund id; refunded total 300 either way |
| Cumulative "amount_refunded" events 300 then a delayed 100 | `GREATEST` keeps 300; the total never decreases |
| Chargeback opened before our order is marked paid | `Chargebacks` row stored with its deadline; linked when the payment lands; alert to finance |
| Callback arrives before the attempt row commits | "Not found yet", retried with backoff; applied on the second try |
| Event for an attempt on connection A naming tenant B's order | Loaded with A's tenant → not found → anomaly, no write |
| Old attempts whose status was overwritten backwards by earlier code | A one-time job inquires attempts with a success event but a non-`Paid` status and repairs them through the transition function, with an audit row |
| Data at 100×: 50k queued events replayed after a 2-hour outage | Jobs per attempt serialise on the attempt row lock; different attempts run in parallel; the final state equals in-order processing; index on `(TenantId, MerchantOrderId)` keeps lookups single-row |
| Twice / parallel: `paid` and `refund` for one attempt processed at the same moment | The attempt row lock orders them; the refund waits, then sees `Paid` and applies |

## Example — Standard, Bun + Hono + Drizzle

```ts
const AllowedFrom: Record<string, string[]> = {
  Paid: ["Pending", "Submitted", "Failed", "Expired", "CreateFailed"],
  Failed: ["Pending", "Submitted"],
  Expired: ["Pending"],
}

export async function MoveAttempt(Tx: TTx, TenantId: string, AttemptId: string, To: "Paid" | "Failed" | "Expired", Fields: Partial<typeof PaymentAttempts.$inferInsert>) {
  const Moved = await Tx.update(PaymentAttempts).set({ ...Fields, Status: To })
    .where(and(eq(PaymentAttempts.Id, AttemptId), eq(PaymentAttempts.TenantId, TenantId), inArray(PaymentAttempts.Status, AllowedFrom[To])))
    .returning({ Id: PaymentAttempts.Id })
  return Moved.length === 1 ? "Applied" : "Stale"
}

export async function ApplyRefundTotal(Tx: TTx, TenantId: string, MerchantOrderId: string, CumulativeMinor: bigint, Attempt: number) {
  const [Row] = await Tx.update(PaymentAttempts)
    .set({ RefundedMinor: sql`GREATEST(${PaymentAttempts.RefundedMinor}, ${CumulativeMinor})` })
    .where(and(eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.MerchantOrderId, MerchantOrderId),
      eq(PaymentAttempts.Status, "Paid"), gte(PaymentAttempts.AmountMinor, CumulativeMinor)))
    .returning({ Id: PaymentAttempts.Id })
  if (Row) return "Applied"
  if (Attempt < 10) throw new RetryableError("PAYMENT_NOT_PAID_YET")
  await Enqueue(Tx, TenantId, "InquirePayment", { MerchantOrderId })
  return "Deferred"
}
```

Both run inside the consumer transaction that flips the inbox row from `Received` to `Done` (`inbox-exactly-once-consumers.md`); the returned value is stored as its `Outcome`. `InquirePayment` applies the provider's answer through the same two functions, payment state first, then the refunded total. A cumulative figure above the paid amount matches no row and ends as an inquiry plus an alert, never a write. `inArray` builds the `IN` list safely (never `= ANY(${Array})`).

## Verify

- [ ] `[M]` `failed` after `paid` leaves the attempt `Paid` and the inbox row `Stale`.
- [ ] `[M]` A refund event before the payment event ends, after retries, with the payment paid and the refund applied.
- [ ] `[S]` Partial refund events in reverse order give the same refunded total.
- [ ] `[S]` A cumulative refunded figure never decreases.
- [ ] `[A]` 1,000 random permutations of a recorded event set all end in the same final state.

## Pitfalls

- **`UPDATE … SET "Status" = $new` without a `WHERE` on the source state** → a late event moves money backwards → allowed-from list in the `WHERE`.
- **Deciding order by the provider's event timestamp** → clock skew and batching reorder events → ladder plus inquiry.
- **Dropping events for unknown records** → refunds and chargebacks vanish → retry, then inquire.
- **Overwriting the refunded total with the latest event** → totals shrink when an old event arrives late → `GREATEST` or sum of rows.

## Related

`backend/reliability/inbox-exactly-once-consumers.md` · `security/incoming-webhook-verification.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/fintech/chargebacks.md` · `quality/testability/webhook-replay-tests.md`
