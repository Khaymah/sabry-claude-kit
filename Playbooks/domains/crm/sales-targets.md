# Sales targets and attribution

- **Situation:** monthly or quarterly targets per rep or team ("التارجت الشهري"), achievement percentage, leaderboards, commission base, who gets credit for a deal, a rep moving teams or a target changed mid-month, refunds after the month closed.
- **Skip when:** targets are a spreadsheet the manager keeps outside the app; or a BI tool computes achievement from raw orders.
- **Decision:** targets are rows per `(RepId, PeriodStart)` with an amount in minor units; achievement is computed from an append-only `SalesCredits` table (one row per credited amount, with the rep and the day the sale counts on in the tenant zone), so reversals are negative rows and closed periods are never recomputed from changed data. Credit rule, period unit and codes below are defaults when the project has none; the owner's commission and attribution rules win. Integer minor units, tenant filter and idempotent credit writes stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One target per rep per month, achievement = sum of won deals in the month |
| Standard | Team targets, attribution rules, refunds and cancellations, target changes mid-period, period close |
| Advanced | Split credit between reps, commission tiers, multi-currency, thousands of reps |

## Rules

### Minimum — always, never cut

- `SalesTargets(TenantId, RepId, PeriodStart date, PeriodEnd date, TargetMinor bigint, Currency)` with unique `(TenantId, RepId, PeriodStart)`; amounts per `backend/data/money.md`.
- Period boundaries are dates in the tenant zone (`Africa/Cairo` by default, `backend/data/time-zones.md`); a sale at 23:30 Cairo on the 31st counts in that month.
- Achievement percentage is computed with integers (`AchievedMinor * 10000 / TargetMinor` in basis points); a zero target shows "no target", never divides by zero.
- Only the rep, their manager and roles with `Reports.Sales` see a rep's numbers (`backend/auth/rbac.md`); every query filters by tenant.

### Standard — adds

- What counts is named once: default = invoice paid, net of VAT and discounts, credited on the paid date. A won deal without payment does not count unless the owner says so.
- Credit goes to the deal owner at the moment the credit event happens, stored on the `SalesCredits` row (`RepId`, `TeamId`, `CreditDate`, `AmountMinor`, `SourceType`, `SourceId`). Later reassignment of the deal does not move past credit.
- Unique `(TenantId, SourceType, SourceId, Kind)` on `SalesCredits`, so a retried payment webhook or job credits once (`backend/reliability/idempotency.md`).
- Refund or cancellation writes a negative credit on its own date to the same rep, by default; the owner can choose "reverse in the original period" only while that period is open.
- Period close: after close (default: day 5 of the next month), credits for that period are frozen; later reversals land in the current open period. Closing is an explicit action recorded with who and when.
- Target change mid-period updates the target row and writes `SalesTargetChanges(Old, New, ChangedBy, Reason)`; achievement always uses the current target unless the owner chose pro-rating.
- A rep who moves teams mid-period keeps their credits; team totals sum credits by the `TeamId` stored on each credit row, so the old team keeps what was earned there.
- A rep who joins mid-month gets a pro-rated target only if the owner asks; default is the target the manager enters.
- Leaderboards and dashboards read pre-aggregated daily totals `(TenantId, RepId, Day)`, refreshed by a job or updated in the same transaction as the credit.

### Advanced — adds

- Split credit: rows per rep with basis-point shares summing to 10,000; amounts allocated with the remainder on the primary rep (`backend/data/money.md` Allocate).
- Commission tiers on achievement, computed only for closed periods, stored as payout lines (`domains/fintech/payouts.md`).
- Multi-currency: credits converted at the rate of the credit date, both amounts stored.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice paid at 23:30 Cairo on Dec 31 (21:30Z) | Credited to December |
| Deal reassigned from rep A to rep B after it was paid | Past credit stays with A; future payments on it credit B |
| Refund in January of a December sale, December closed | Negative credit in January for the same rep; December stays as reported |
| Refund in December of a December sale, before close | Negative credit in December |
| Target raised from 100k to 150k on the 20th | Achievement uses 150k from then on; the change is logged with old and new values |
| Target zero or missing for a rep | Achievement shown as "no target"; no division error, rep still on the leaderboard by amount |
| Partial payment of an invoice | Credit equals the paid amount (net of VAT share), not the full invoice |
| Old won deals from before credits existed | A one-time backfill creates credits for open periods only; closed periods keep their reported numbers |
| Data at 100×: 5,000 reps, 20M credits, dashboard every minute | Reads daily aggregates indexed by `(TenantId, Day, RepId)`, about 150k rows a month; never sums raw invoices or credits per request |
| Rep requests the numbers of a rep id from another tenant, or of a peer | Foreign rep id → `404`; a peer in the same tenant without `Reports.Sales` → `404` too, like every out-of-scope id in the CRM files, so the answer does not reveal which reps exist; the query filters by tenant and the caller's scope first |
| Twice / parallel: the payment webhook arrives twice | The second credit insert hits `(SourceType, SourceId, Kind)` unique; achievement unchanged |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SalesCredits = pgTable("SalesCredits", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  RepId: uuid("RepId").notNull(),
  TeamId: uuid("TeamId"),
  CreditDate: date("CreditDate").notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
  Currency: text("Currency").notNull(),
  SourceType: text("SourceType").notNull(),
  SourceId: uuid("SourceId").notNull(),
  Kind: text("Kind").notNull(),
}, (T) => [
  uniqueIndex("SalesCreditsSource").on(T.TenantId, T.SourceType, T.SourceId, T.Kind),
  index("SalesCreditsRepDay").on(T.TenantId, T.RepId, T.CreditDate),
])

export async function CreditPayment(Tx: TTx, Payment: TPayment, Zone: string) {
  const Deal = await LoadDealForInvoice(Tx, Payment.TenantId, Payment.InvoiceId)
  await Tx.insert(SalesCredits).values({
    TenantId: Payment.TenantId, RepId: Deal.OwnerId, TeamId: Deal.OwnerTeamId,
    CreditDate: LocalDate(Payment.PaidAt, Zone), AmountMinor: NetOfVat(Payment.AmountMinor), Currency: Payment.Currency,
    SourceType: "payment", SourceId: Payment.Id, Kind: "credit",
  }).onConflictDoNothing()
}

export const AchievementBps = (Achieved: bigint, Target: bigint) => (Target > 0n ? (Achieved * 10_000n) / Target : null)
```

## Verify

- [ ] `[M]` A sale at 23:30 Cairo on the last day counts in that month.
- [ ] `[S]` Replaying a payment webhook 3 times leaves one credit.
- [ ] `[S]` Refund after close changes the current month, not the closed one; the closed report is identical before and after.
- [ ] `[S]` Rep moving teams on the 15th: old team's total keeps the first half.
- [ ] `[A]` Split credits always sum to the paid amount exactly.

## Pitfalls

- **Achievement as a live `SUM` over invoices joined to the current deal owner** → numbers change when deals are reassigned or months close → credit rows.
- **Editing last month's credits on refund** → payroll and reports disagree → negative credit in the open period.
- **Month boundaries in UTC** → Cairo evening sales on the last day land in the wrong month → tenant zone.

## Related

`domains/crm/leads-pipeline.md` · `domains/billing/refunds.md` · `domains/fintech/payouts.md` · `backend/data/money.md` · `backend/data/time-zones.md`
