# Quotes, approvals and conversion

- **Situation:** sales quotes or price offers (عرض سعر) to a customer, quote versions ("send v2 with the new discount"), discount above a limit needs a manager's approval, quote validity and expiry, "convert the accepted quote to an order or invoice".
- **Skip when:** prices are fixed and customers buy through a cart (`domains/commerce/cart-checkout.md`); or the quote is a PDF typed by hand with no data behind it.
- **Decision:** a quote is an immutable numbered version once sent: editing a sent quote creates the next version; discounts above the role's threshold put the version in `pending_approval` and it cannot be sent until approved; conversion to an order happens once per quote, guarded by a unique constraint, using the accepted version's stored lines and amounts, never today's prices. Statuses, thresholds and codes below are defaults when the project has none; the owner's rules and existing code win. Integer minor units, tenant filter, atomic transitions and idempotent conversion stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Quotes as documents with lines and totals, no approvals |
| Standard | Discount approval thresholds, versions, expiry, convert to order or invoice |
| Advanced | Multi-level approvals, multi-currency quotes, e-signature acceptance, price books per customer |

## Rules

### Minimum — always, never cut

- Amounts follow `backend/data/money.md`: `bigint` minor units with currency, lines store unit price and quantity, header stores `SubtotalMinor`, `DiscountMinor`, `TaxMinor` (rate and rounding from the tax table per `domains/billing/vat-egypt.md`, never a literal), `TotalMinor`, with a `CHECK` that they add up.
- Totals are computed on the server from the lines; a client-sent total is ignored or must match (`422 TOTAL_MISMATCH`). Lines are validated at the edge: 1 to 200 per version, integer `Quantity` 1 to 1,000,000, unit price and discount non-negative integers below 10^12 minor units, discount never above the line amount; anything else → `400`.
- Quote number is per tenant and sequential (`QuoteNumber` unique per `(TenantId, QuoteNumber)`), allocated by an atomic counter, never `MAX()+1`.
- Every read and write filters by tenant; a quote for another tenant's contact → `404`.

### Standard — adds

- `Quotes` (the thread: `ContactId`, `DealId`, `Number`, `CurrentVersion`, `Status`) and `QuoteVersions` (`Version`, lines, totals, `ValidUntil`, `Status`). A version is editable only in `draft`; once `sent`, `PATCH` → `409 QUOTE_LOCKED` and the user creates version N+1 from it.
- Version statuses: `draft → pending_approval → approved → sent → accepted | rejected | expired`, plus `superseded` when a newer version is sent. Transitions through one function with `UPDATE … WHERE "Status" = $from RETURNING`.
- Approval threshold: the discount in basis points of the subtotal (per line and overall, the larger counts) is compared to the sender's role limit from `TenantSettings` (default: rep 1000 = 10%, manager 2500, above that the owner). Over the limit → `pending_approval`, approvers notified.
- Approval is bound to the exact version: any change after approval creates a new draft version that needs approval again. Who may approve, self-approval (`403 SELF_APPROVAL_FORBIDDEN`), the version check, delegation and parallel decisions follow `backend/workflows/approvals.md`; this file only decides when a version needs approval.
- Approval stores `ApprovedBy`, `ApprovedAt`, the threshold that applied and a reason when rejected; audit row per decision (`backend/data/audit-log.md`).
- `ValidUntil` is a `date` in the tenant zone (`backend/data/time-zones.md`), end of that day in `Africa/Cairo`; a job marks versions `expired` after it; accepting an expired version → `409 QUOTE_EXPIRED`.
- Sending version N marks every earlier `sent` version `superseded`; accepting a superseded version → `409 QUOTE_SUPERSEDED`.
- Convert to order: one transaction that locks the quote, checks the version is `accepted`, inserts the order with a unique `(TenantId, SourceQuoteId)`, copies lines and amounts from the version as stored, and sets the quote `converted`. A second conversion hits the unique index and returns the existing order.
- Products deleted or repriced after the quote do not change it; conversion uses the version's lines (stock checks happen in the order flow).

### Advanced — adds

- Multi-level approval chains by amount and discount, as materialised steps per `backend/workflows/approvals.md`; all required before `approved`.
- Customer acceptance through a signed, expiring public link (token hashed, as in `backend/auth/password-reset.md`), recording IP and time.
- Price books per customer or tier with `EffectiveFrom`; the version records which price book it used.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rep edits a quote already sent | `409 QUOTE_LOCKED`; the UI offers "new version" copying the lines |
| Discount 9.99% for a rep whose limit is 10% | Sent without approval; exactly 10% also passes; 10.001% goes to `pending_approval` (compared by cross-multiplying integers, `Discount × 10000 > Limit × Subtotal`, never a truncated percentage) |
| Line discount 30% hidden inside an overall discount of 5% | The larger of line and overall discount decides; goes to approval |
| Approved version edited afterwards | A new draft version is created; the approval does not carry over |
| Customer accepts on `ValidUntil` at 23:30 Cairo | Accepted; at 00:01 Cairo the next day it is `409 QUOTE_EXPIRED` |
| Customer accepts v1 after v2 was sent | `409 QUOTE_SUPERSEDED`; the response names the current version |
| Product price raised after the quote was accepted | The order uses the quote's stored prices |
| Old quotes from before versions existed | Migration wraps each as version 1 with its current status; none is left without a version |
| Data at 100×: 5M quote versions, nightly expiry job | Expiry is a batched `UPDATE … WHERE "Status" = 'sent' AND "ValidUntil" < $today`, 1,000 rows per statement, on a partial index `(ValidUntil) WHERE "Status" = 'sent'` |
| Rep opens or converts a quote id from another tenant, or a customer uses an acceptance token for a different quote | `404 NOT_FOUND`; the quote is loaded with `TenantId`, the token's hash is matched together with the quote id |
| Twice / parallel: two clicks on "Convert to order" | One order; the second returns the same order id (unique `SourceQuoteId`) |
| Twice / parallel: two managers approve and reject at once | The first transition wins; the second gets `409` with the current status |

## Example — Standard, Bun + Hono + Drizzle

```ts
const OverLimit = (DiscountMinor: bigint, GrossMinor: bigint, LimitBps: bigint) =>
  GrossMinor > 0n && DiscountMinor * 10_000n > LimitBps * GrossMinor

export function NeedsApproval(Version: TQuoteVersion, LimitBps: bigint): boolean {
  if (OverLimit(Version.DiscountMinor, Version.SubtotalMinor, LimitBps)) return true
  return Version.Lines.some((L) => OverLimit(L.DiscountMinor, L.UnitPriceMinor * BigInt(L.Quantity), LimitBps))
}

export async function ConvertQuote(Tx: TTx, QuoteId: string) {
  const [Quote] = await Tx.select().from(Quotes).where(and(eq(Quotes.Id, QuoteId), ForTenant(Quotes))).for("update")
  if (!Quote) throw new AppError("NOT_FOUND", 404)
  const [Existing] = await Tx.select({ Id: Orders.Id }).from(Orders).where(and(eq(Orders.SourceQuoteId, QuoteId), ForTenant(Orders)))
  if (Existing) return Existing
  const Version = await LoadVersion(Tx, QuoteId, Quote.CurrentVersion)
  if (Version.Status !== "accepted") throw new AppError("QUOTE_NOT_ACCEPTED", 409)
  const [Order] = await Tx.insert(Orders).values(OrderFromVersion(Quote, Version)).returning({ Id: Orders.Id })
  await Tx.update(Quotes).set({ Status: "converted" }).where(and(eq(Quotes.Id, QuoteId), ForTenant(Quotes)))
  return Order
}
```

The `FOR UPDATE` serialises conversions; the unique index on `Orders.SourceQuoteId` is the guard if another path ever skips the lock.

## Verify

- [ ] `[M]` Totals sent by the client are recomputed; `CHECK` rejects a quote whose parts do not add up.
- [ ] `[S]` A sent version cannot be patched; a discount over the limit cannot be sent before approval.
- [ ] `[S]` 10 parallel conversions create one order.
- [ ] `[S]` A version valid until today expires at Cairo midnight, not UTC midnight.
- [ ] `[A]` Every approval step is recorded; skipping one leaves the version `pending_approval`.

## Pitfalls

- **Editing the sent quote in place** → the customer's PDF and our data disagree → versions.
- **Discount percent as a float** → 10% limit fails at 10.000000001 → basis points in integers.
- **Conversion re-reading product prices** → the order differs from what the customer accepted → copy the version's lines.

## Related

`backend/workflows/approvals.md` · `backend/data/money.md` · `domains/billing/vat-egypt.md` · `domains/commerce/order-state-machine.md` · `backend/data/concurrency.md` · `backend/auth/rbac.md` · `domains/crm/leads-pipeline.md`
