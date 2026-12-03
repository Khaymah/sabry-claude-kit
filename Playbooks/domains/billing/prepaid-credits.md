# Prepaid credits for usage

- **Situation:** customers buy credit upfront and usage draws it down: "باقة 5,000 رسالة", "اشحن رصيد API", 1,000 free credits with the plan, credits that expire after a year, "رصيدي خلص والخدمة وقفت", auto top-up when the balance is low, refunding unused credits, two sends at once with one credit left.
- **Skip when:** sessions or visits for a gym, clinic or academy (`domains/memberships/session-credit-packages.md`); shop store credit (`domains/commerce/store-credit.md`); a money wallet with transfers (`domains/fintech/wallets.md`); usage billed afterwards with no prepayment (`domains/billing/usage-invoices.md`). AI-specific credit pricing: `ai/per-tenant-ai-billing.md`.
- **Decision:** credits are integer units of a `CreditType` held in `CreditGrants` rows (source, granted, remaining, expiry, what was paid); each billable action records its `UsageEvents` row and consumes credits in the same transaction, the usage row's unique `EventKey` being the once-only claim, taking grants soonest-expiring first under row locks with a guarded `Remaining` update, and fails with `409 CREDITS_EXHAUSTED` (hard stop) or falls to overage (soft) per plan when not enough remain. Units, expiry, refund formula, auto top-up thresholds and codes are defaults when the project has none; the owner's policy and their accountant's revenue rule win, while the claim, the guarded update and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One credit type, packs bought by invoice, hard stop at zero |
| Standard | Promotional and plan credits beside paid ones, expiry, overage, low-balance alerts, auto top-up, refunds |
| Advanced | Thousands of debits per second per tenant, several credit types per action, credits shared across a group of tenants |

## Rules

### Minimum — always, never cut

- `CreditGrants (TenantId, CreditType, Source, GrantedQuantity, Remaining, ExpiresAt, PaidMinor, Currency, InvoiceId, Status)` with `CHECK ("Remaining" BETWEEN 0 AND "GrantedQuantity")`; quantities are `bigint` units (messages, calls, or piasters for money-denominated credit).
- A purchase is an issued invoice first; the grant is created only when that invoice is `Paid` (verified callback, `domains/payments-egypt/gateway-checkout.md`), unique `(TenantId, InvoiceId)`.
- Consumption runs in the transaction of the action: insert the `UsageEvents` row (`domains/saas/usage-metering.md`) with `ON CONFLICT DO NOTHING`; no row → already counted, stop. Then lock usable grants, take units, and update each grant with `SET "Remaining" = "Remaining" - $n WHERE "Remaining" >= $n`.
- Not enough credits with a hard stop → `409 CREDITS_EXHAUSTED`, the transaction rolls back, and the action (send, call) is not performed.
- Every entry (`CreditEntries`: grant, signed `Delta`, `Reason`, `ReferenceType`, `ReferenceId`) is append-only; the sum per grant equals `GrantedQuantity − Remaining`.
- Grants, balances and refunds are read with the caller's `TenantId`; a foreign grant id → `404 CREDIT_GRANT_NOT_FOUND`. Purchase quantities come from the pack definition, never from the request.

### Standard — adds

- Order of use: soonest `ExpiresAt` first (never-expiring last), then `Promo` before `Purchase` on a tie, then oldest; one action may span several grants.
- Expiry: `ExpiresAt` is the end of the expiry day in Africa/Cairo, stored as `timestamptz`; a daily job writes an `Expired` entry for what remains at the end of the expiry day in Africa/Cairo and sets `Remaining = 0`; validity periods and whether paid credits may expire are the owner's, checked with their lawyer.
- Revenue: the pack invoice is deferred revenue, released as credits are used or expire (`domains/accounting/deferred-revenue-recognition.md`); free credits carry `PaidMinor = 0` and release nothing.
- Action rejected by the provider after consumption (SMS refused): a `Reversal` entry returns the units to the same grants, keyed by the event, once.
- Soft stop: units beyond the credits become overage usage rated on the next invoice (`domains/billing/usage-invoices.md`), up to the spend cap of `domains/saas/usage-alerts-overages.md`.
- Low balance: when total remaining crosses below the threshold, one alert per crossing (marker reset by the next purchase).
- Auto top-up: a `CreditTopUps` row with a partial unique index `(TenantId, CreditType) WHERE "Status" IN ('Requested','Submitted')` is inserted in the crossing transaction, so at most one top-up is in flight; the charge runs after commit with the top-up id as idempotency key (`domains/payments-egypt/saved-cards-tokenization.md`). A declined top-up is not retried automatically; the tenant is told.
- Refund of unused paid credits: `PaidMinor × Remaining / GrantedQuantity` floored, against that grant's invoice payment (`domains/billing/refunds.md`), with an `Refunded` entry zeroing the grant; promotional credits are never refunded.

### Advanced — adds

- Hot tenants (thousands of debits a second): each worker reserves a block (e.g. 100 units) with one `Reserve` entry and spends it in memory, returning the rest on shutdown or after 60 seconds; the shared grant row is touched once per block.
- Group credits: grants owned by a parent account and consumed by child tenants, always checked by the parent's id from the server, never from the request.

## Edge cases

| Case | Expected behaviour |
|---|---|
| One credit left, two sends at the same moment | Grant row lock: the first takes it, the second gets `409 CREDITS_EXHAUSTED` and is not sent |
| Send of 5 messages: grant A has 3 (expires sooner), grant B has 10 | 3 from A and 2 from B in one transaction; two entries |
| Producer retries the same send after a timeout | Same `EventKey`: the usage insert conflicts, no second debit |
| Provider rejects the SMS after the debit | `Reversal` entry restores the units to the same grants, once |
| Grant expires on 31 March, use at 23:30 Cairo that day | Still usable; the expiry job runs after the Cairo day ends |
| Card declined on auto top-up | Top-up `Failed`, tenant notified, no automatic retry; the next crossing or a manual purchase tries again |
| Refund of a 1,000.00 pack of 5,000 credits with 1,250 left | 250.00 refunded; grant `Remaining` 0 with a `Refunded` entry |
| Tenant posts another tenant's grant id to refund | `404 CREDIT_GRANT_NOT_FOUND`; nothing refunded |
| Old balances stored as a single counter column | Migration creates one `Opening` grant per tenant with that quantity and no expiry; the counter is dropped after the switch |
| Data at 100×: 5,000 debits per second for one tenant | Block reservations (Advanced) keep the grant row at a few updates per second; grants read by index `(TenantId, CreditType, ExpiresAt) WHERE "Remaining" > 0` |
| Twice / parallel: two workers cross the low threshold together | Partial unique on in-flight `CreditTopUps`: one top-up row, one charge |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConsumeCredits(Tx: TTx, TenantId: string, CreditType: string, Quantity: bigint, EventKey: string, OccurredAt: Date) {
  if (Quantity <= 0n || Quantity > 1_000_000n) throw new AppError("VALIDATION_FAILED", 400)
  const [Usage] = await Tx.insert(UsageEvents).values({ TenantId, Meter: CreditType, Quantity, OccurredAt, EventKey })
    .onConflictDoNothing().returning({ Id: UsageEvents.Id })
  if (!Usage) return "AlreadyCounted"
  const Grants = await Tx.select({ Id: CreditGrants.Id, Remaining: CreditGrants.Remaining }).from(CreditGrants)
    .where(and(eq(CreditGrants.TenantId, TenantId), eq(CreditGrants.CreditType, CreditType), eq(CreditGrants.Status, "Active"),
      gt(CreditGrants.Remaining, 0n), or(isNull(CreditGrants.ExpiresAt), gt(CreditGrants.ExpiresAt, sql`now()`))))
    .orderBy(sql`${CreditGrants.ExpiresAt} ASC NULLS LAST`, sql`${CreditGrants.Source} = 'Promo' DESC`, asc(CreditGrants.CreatedAt), asc(CreditGrants.Id))
    .for("update")
  let Left = Quantity
  const Takes: { GrantId: string; Units: bigint }[] = []
  for (const G of Grants) {
    if (Left === 0n) break
    const Units = G.Remaining < Left ? G.Remaining : Left
    Takes.push({ GrantId: G.Id, Units })
    Left -= Units
  }
  if (Left > 0n) throw new AppError("CREDITS_EXHAUSTED", 409)
  for (const T of Takes) {
    await Tx.update(CreditGrants).set({ Remaining: sql`${CreditGrants.Remaining} - ${T.Units}` })
      .where(and(eq(CreditGrants.Id, T.GrantId), eq(CreditGrants.TenantId, TenantId), gte(CreditGrants.Remaining, T.Units)))
  }
  await Tx.insert(CreditEntries).values(Takes.map((T) => ({
    TenantId, CreditType, GrantId: T.GrantId, Delta: -T.Units, Reason: "Usage", ReferenceType: "UsageEvent", ReferenceId: Usage.Id,
  })))
  return "Consumed"
}
```

`OccurredAt` is the fact's own time, identical on every retry (`domains/saas/usage-metering.md`). The `AppError` rolls back the usage row too, so a refused send leaves nothing counted. For soft-stop plans the caller catches `CREDITS_EXHAUSTED`, consumes what is left, and records the rest as overage usage on its own meter in a new transaction. Grants are locked in one fixed order, so two consumers cannot deadlock.

## Verify

- [ ] `[M]` 100 parallel sends against 50 credits: exactly 50 succeed, the rest get `409`, and `Remaining` is 0.
- [ ] `[M]` The same `EventKey` sent 5 times debits once.
- [ ] `[S]` A 5-unit action spanning two grants takes the soonest-expiring first.
- [ ] `[S]` The expiry job run twice writes one `Expired` entry per grant.
- [ ] `[S]` Two threshold crossings at once create one top-up charge.

## Pitfalls

- **Check balance, then debit in a second statement** → two sends spend the last credit → lock, then guarded update in one transaction.
- **Debit keyed by a fresh id per retry** → retries drain credits → the usage `EventKey` is the claim.
- **Granting credits on the redirect after purchase** → free credits from a forged return URL → grant on the verified paid invoice.
- **Recognising the whole pack as revenue at sale** → revenue overstated → deferred, released on use or expiry.

## Related

`domains/saas/usage-metering.md` · `domains/billing/usage-invoices.md` · `domains/memberships/session-credit-packages.md` · `domains/accounting/deferred-revenue-recognition.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `backend/data/concurrency.md`
