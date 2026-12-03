# B2B travel agents: credit and commission

- **Situation:** sub-agents and partner agencies (وكلاء / شركات سياحة B2B) book our packages, hotels or Umrah programmes through a portal or API: net rates vs commissionable rates, agency credit limit ("الحد الائتماني للوكيل"), deposits or bank guarantees, booking on credit, overdue agency suspended, commission earned after travel, commission reversed on cancellation, agency statement, "the agent booked above his limit".
- **Skip when:** we sell only to end customers. Trade credit for goods: `domains/commerce/b2b-price-lists-credit-terms.md`; a lending credit line: `domains/fintech/credit-limits.md`; marketplace vendor commissions: `domains/marketplace/commissions.md`.
- **Decision:** agency users act only inside their own agency, see prices resolved on the server from the agency's dated contract (net or commissionable) and never our supplier cost; a booking on credit takes agency credit with one conditional `UPDATE` (`UsedMinor + Amount <= LimitMinor AND Status = 'Active'`) in the booking transaction, released only by payment allocation or cancellation; commission is a row per booking line with the contract rate snapshotted, earned on the service end date and reversed in proportion to any refund. Contract models, rates, grace days and codes the owner or project already uses win; the agency scope, the atomic credit take and snapshotted rates are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A handful of agencies, prepaid bookings, commission paid monthly by hand |
| Standard | Credit limits, overdue suspension, commission accrual and reversal, agency statements |
| Advanced | Hundreds of agencies, agent API with keys, price tiers, several currencies, payouts netted against invoices |

## Rules

### Minimum — always, never cut

- `AgencyId` and `TenantId` come from the agency user's session or API key (`backend/auth/api-keys.md`); every agent query filters both; another agency's booking → `404 BOOKING_NOT_FOUND`.
- Agent responses never include our supplier net, margin or other agencies' prices; a field allow-list per role, not a hidden column in the UI.
- Prices for the agency are resolved on the server from `AgencyContracts (AgencyId, Model Net|Commissionable, MarkupBps, CommissionBps, ValidFrom, ValidTo)`; any price or commission in the request is ignored.
- `AgencyCredit (TenantId, AgencyId, Currency, LimitMinor, UsedMinor, Status)` with `CHECK ("UsedMinor" >= 0)`; the credit take is one conditional `UPDATE … RETURNING` in the booking transaction; no row → `409 CREDIT_LIMIT_EXCEEDED { AvailableMinor }` or, for a suspended agency, `409 CREDIT_HOLD` (the codes of `domains/commerce/b2b-price-lists-credit-terms.md` and `domains/fintech/credit-limits.md`).
- Credit is restored only by money actually allocated to the agency's invoices (`domains/accounting/accounts-receivable.md`) or by cancellation (minus the penalty, which stays as a receivable), each a relative decrement in the same transaction as its cause.
- Commission rows `AgentCommissions (BookingLineId, AgencyId, BaseMinor, RateBps, AmountMinor, EarnOn, Status)` copy the rate at booking; changing the contract never rewrites them (`backend/data/money.md`).
- Booking create carries an `Idempotency-Key` per agency (`backend/reliability/idempotency.md`).

### Standard — adds

- Net model: we invoice the agency the net; their resale price is theirs and not stored unless they send it. Commissionable model: we invoice the gross, and commission = gross × `CommissionBps` half-up per line, settled on the statement.
- Commission is `Accrued` at booking and `Earned` by a daily job on `EarnOn` (service end or return date, contract setting); cancellation before then sets `Reversed`; a refund after earning creates a negative row = commission × refund ÷ line gross, half-up, never more than what was earned.
- Overdue: a job suspends agencies with invoices older than the grace days (contract); a suspended agency can still book prepaid; reactivation is a manager action, audited.
- Limit changes need the credit-approval permission and are audited (`backend/workflows/approvals.md`); lowering below `UsedMinor` is allowed and simply blocks new credit bookings.
- Guarantees (cash deposit or bank guarantee) are recorded with expiry; an expiring guarantee alerts finance before the limit it backs stays in force.
- Agency statement: invoices, payments, credit notes, commissions earned and available credit, as of a date (`domains/accounting/customer-statements.md`). Withholding tax and VAT on commissions follow the accountant's dated rules (`domains/accounting/withholding-tax-egypt.md`).
- Agent API keys are per agency, rate limited, revocable; a key never acts for another agency.

### Advanced — adds

- Price tiers (Gold, Silver) as contract rows per agency group; the agency's tier is resolved once per request.
- Commission payouts netted against open invoices by an allocation document, never by editing amounts (`domains/fintech/payouts.md` for cash payouts).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two users of one agency book 30,000.00 each with 50,000.00 available | Row lock serialises the conditional updates: one succeeds, the other `409 CREDIT_LIMIT_EXCEEDED { AvailableMinor: "2000000" }` |
| Finance lowers the limit from 200,000 to 100,000 with 150,000 used | Allowed; existing bookings untouched; `AvailableMinor` shows `"0"` (never negative); a credit booking needs `UsedMinor + amount <= LimitMinor` again |
| Agency has an invoice 20 days overdue, grace 15 | Job sets `Suspended`; credit booking → `409 CREDIT_HOLD`; prepaid booking works |
| Booking cancelled before travel, penalty 10% | Commission `Reversed`; credit released by the net amount minus the penalty, which stays on the statement |
| Partial refund of 1,000.00 on a 4,000.00 line whose 400.00 commission was earned | Negative commission row of 100.00 |
| Contract commission changed from 10% to 8% mid-month | Bookings before the change keep 10%; new bookings 8% |
| Agent sends `PriceMinor`, `CommissionBps` or another agency's booking id; scrapes for cost fields | Price and rate ignored; foreign booking `404`; no response contains supplier net |
| Data at 100×: 800 agencies, 20,000 bookings a month | Statement and lists by `(TenantId, AgencyId, CreatedAt)`; the credit row is one conditional update per booking; the earn job updates by `(Status, EarnOn)` index in batches |
| Twice / parallel: an agent's booking request retried after a timeout | The idempotency key returns the first booking; credit taken once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const AgencyCredit = pgTable("AgencyCredit", {
  TenantId: uuid("TenantId").notNull(), AgencyId: uuid("AgencyId").notNull(), Currency: text("Currency").notNull(), Status: text("Status").notNull(),
  LimitMinor: bigint("LimitMinor", { mode: "bigint" }).notNull(), UsedMinor: bigint("UsedMinor", { mode: "bigint" }).notNull().default(0n),
}, (T) => [primaryKey({ columns: [T.TenantId, T.AgencyId, T.Currency] }), check("AgencyCreditUsed", sql`${T.UsedMinor} >= 0`)])

export async function TakeAgencyCredit(Tx: TTx, TenantId: string, AgencyId: string, Currency: string, AmountMinor: bigint) {
  const C = AgencyCredit
  const Amount = sql`${String(AmountMinor)}::bigint`
  const [Row] = await Tx.update(C).set({ UsedMinor: sql`${C.UsedMinor} + ${Amount}` })
    .where(and(eq(C.TenantId, TenantId), eq(C.AgencyId, AgencyId), eq(C.Currency, Currency), eq(C.Status, "Active"), sql`${C.UsedMinor} + ${Amount} <= ${C.LimitMinor}`))
    .returning({ UsedMinor: C.UsedMinor })
  if (Row) return
  const [Now] = await Tx.select({ Status: C.Status, Available: sql<string>`GREATEST(${C.LimitMinor} - ${C.UsedMinor}, 0)` }).from(C)
    .where(and(eq(C.TenantId, TenantId), eq(C.AgencyId, AgencyId), eq(C.Currency, Currency)))
  if (!Now) throw new AppError("CREDIT_LIMIT_EXCEEDED", 409, { AvailableMinor: "0" })
  if (Now.Status !== "Active") throw new AppError("CREDIT_HOLD", 409)
  throw new AppError("CREDIT_LIMIT_EXCEEDED", 409, { AvailableMinor: Now.Available })
}

export const CommissionFor = (GrossMinor: bigint, RateBps: bigint) => (GrossMinor * RateBps + 5_000n) / 10_000n

export function CommissionReversal(EarnedMinor: bigint, AlreadyReversedMinor: bigint, RefundMinor: bigint, RefundedBeforeMinor: bigint, LineGrossMinor: bigint) {
  if (RefundMinor <= 0n || LineGrossMinor <= 0n) return 0n
  const Left = EarnedMinor - AlreadyReversedMinor
  if (RefundedBeforeMinor + RefundMinor >= LineGrossMinor) return Left
  const Share = (EarnedMinor * RefundMinor * 2n + LineGrossMinor) / (2n * LineGrossMinor)
  return Share > Left ? Left : Share
}
```

`AvailableMinor` is sent as a string, the default for new APIs in `backend/data/money.md`. An agency with no credit row at all is treated as prepaid only. `CommissionReversal` caps at what is still unreversed and gives the full remainder on the refund that completes the line, so several partial refunds reverse exactly what was earned, never more.

## Verify

- [ ] `[M]` 20 parallel credit bookings that together exceed the limit: the accepted ones sum to at most the limit.
- [ ] `[M]` An agency user's token cannot read another agency's booking (`404`) or any supplier cost field (response snapshot).
- [ ] `[S]` `CommissionReversal(40000n, 0n, 100000n, 0n, 400000n)` is `10000n`; three refunds of a third reverse 13,333 + 13,333 + 13,334 = 40,000 piastres exactly.
- [ ] `[S]` Suspension blocks credit bookings and still allows prepaid ones.
- [ ] `[S]` A contract change leaves existing commission rows unchanged.
- [ ] `[A]` Netting commissions against invoices leaves both statements balanced.

## Pitfalls

- **Checking available credit with a `SELECT` before booking** → two users exceed the limit together → conditional update.
- **Commission paid at booking time** → paid on trips that are later cancelled → earn on the service end date.
- **Agent screens hiding cost columns in the UI only** → the API leaks supplier nets → server-side field allow-list.

## Related

`domains/accounting/accounts-receivable.md` · `domains/commerce/b2b-price-lists-credit-terms.md` · `domains/fintech/credit-limits.md` · `domains/marketplace/commissions.md` · `backend/auth/api-keys.md` · `backend/data/money.md` · `domains/accounting/withholding-tax-egypt.md`
