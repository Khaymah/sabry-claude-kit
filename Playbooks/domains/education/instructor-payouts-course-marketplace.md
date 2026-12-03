# Instructor payouts on a course marketplace

- **Situation:** a platform where teachers sell recorded courses (منصة كورسات، المدرس بياخد نسبة), the platform's cut, a higher share when the instructor brought the student with their own coupon or link, co-instructors splitting a course, bundles of several instructors' courses, refunds within the refund window, monthly payouts to instructors by bank, InstaPay or wallet, "why is my balance negative".
- **Skip when:** one academy sells its own courses with salaried teachers; there is no one to pay out (teacher pay per session is `domains/education/teacher-session-payroll.md`).
- **Decision:** instructors are vendors in `domains/marketplace/vendor-payouts.md` terms: each paid course line is split once at purchase by the share rule of its sale channel, stored on the line with the rule id, and written as pending ledger entries per instructor with a unique key per line, instructor and kind; entries become payable after the refund window, refunds write reversing entries at once (a negative balance carries forward), and payouts follow `domains/fintech/payouts.md`. Shares, refund windows, thresholds and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few instructors, one platform share, monthly manual payouts from a ledger |
| Standard | Shares by sale channel, co-instructors, bundles, refund window before release, negative balances, instructor statements, KYC before the first payout |
| Advanced | Subscription revenue pool split by watched minutes, rolling reserve for new instructors, self-purchase and fake-student fraud checks, tax withholding on payouts |

## Rules

### Minimum — always, never cut

- An instructor reads only their own ledger, statements, payouts and course sales (`VendorId` from the session, with `TenantId`); another instructor's id or another platform tenant's is `404`.
- Instructors never receive buyer identities from sales: a sale row shows course, date, amount, channel and coupon, not the student's name, email or phone (buyers are often minors). Their student list for teaching shows display names only, and contact goes through platform messaging.
- Money in integer piasters (`backend/data/money.md`); the split is computed once at purchase and stored on the order line (`CommissionBaseMinor`, `InstructorShareBps`, `ShareRuleId`, `Channel`); later rule or price changes never touch it (`domains/marketplace/commissions.md`).
- Ledger entries are unique on `(TenantId, VendorId, ReferenceType, ReferenceId, Kind)`: `VendorId` is in the key because co-instructors each get an entry for the same line, so this replaces the narrower `(TenantId, ReferenceType, ReferenceId, Kind)` index of `domains/marketplace/vendor-payouts.md` in a migration (with the old index the second co-instructor's row conflicts, and `ON CONFLICT` on the new target fails until the index exists). A replayed payment event writes nothing new.
- Before the first payout the instructor passes KYC (`domains/fintech/kyc-onboarding.md`) and the payout account is in their own name.

### Standard — adds

- Share by channel, decided at checkout from the attribution the platform recorded (`domains/growth/referrals-affiliates.md`): example rates only, set by the owner: instructor's own coupon or link 97%, organic platform search 50%, paid platform ads 25%. The instructor amount is `(Base × Bps + 5000) / 10000` (half-up); the platform keeps the rest.
- Base is the line price after discounts, excluding VAT; whether gateway fees come off before the split is the owner's rule, stored per line. Platform-funded coupons do not lower the instructor's base; instructor-funded ones do.
- Co-instructors: `CourseShares(CourseId, InstructorId, Position, ShareBps, ValidFrom, ValidTo)` summing to 10,000 on any date; each non-lead part is floored and the lead (position 1) gets the remainder, so parts sum exactly to the instructor amount.
- Bundles: the bundle price is allocated across courses in proportion to their list prices, remainder on the last line (`backend/data/money.md`), then each line is split as above.
- Release: entries carry `ReleaseOn` = Cairo date of `PaidAt` + `RefundWindowDays` (default 14); the daily release job of `domains/marketplace/vendor-payouts.md` moves them to available.
- Refund within the window (the owner's rule may also require less than a set share of the course consumed, read from `domains/education/lms-courses-lessons.md` progress): reversing entries for each part in proportion to the refunded amount; after release they hit the available balance, which may go negative and is recovered from later earnings, never debited from the instructor's bank.
- Payout run: monthly by default, only available balance at the cutoff above the minimum (default 500.00 EGP), through bank transfer, InstaPay or wallet (`domains/fintech/payouts.md`); one payout per instructor and period (unique key).
- Statements per month from the ledger: sales by channel, platform share, refunds, payouts, opening and closing balance.

### Advanced — adds

- Subscription pool: after a month closes, the pool (subscription revenue minus platform share) is split by server-credited watched minutes per course (`domains/education/lms-courses-lessons.md`), each subscriber's minutes per course capped per day, so a looping player cannot farm the pool.
- Rolling reserve for new instructors (a share of each sale held N days) as reserve entries visible on the statement.
- Fraud signals: purchases of an instructor's course paid by the instructor's own cards or phone, or many sales from one payer, hold that instructor's payout for review.
- Tax: VAT on the platform's share and any withholding on payments to individuals come from dated rate rows confirmed by the owner's accountant (`domains/billing/vat-egypt.md`, `domains/accounting/withholding-tax-egypt.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 499.00 EGP course sold through the instructor's own coupon at 97% | Instructor 484.03, platform 14.97, both stored on the line |
| Same course found through platform search at 50% | Instructor 249.50, platform 249.50 |
| Co-instructors 60/40 on an instructor amount of 100.01 EGP | Second instructor floor(4,000.4) = 4,000 piasters; lead 6,001; total 10,001 |
| Bundle at 1,000.00 of three courses listed 300 each | 333.33, 333.33, 333.34, then each split by its own rule |
| Refund on day 10 of a 14-day window | Reversing entries against pending; nothing was payable yet |
| Chargeback on day 40 after the instructor was paid | Reversing entries against available; balance −120.00 shown as debt and netted from next month's releases |
| Instructor opens another instructor's statement, or asks for buyer emails of a sale | `404` for the statement; sale rows have no buyer contact fields at all |
| Shares changed from 60/40 to 50/50 on 1 March | Sales from 1 March split 50/50; February's entries unchanged |
| Data at 100×: 50,000 course sales on a sale day | Split computed in the payment's transaction per line (a few inserts each); the release job reads the partial index on unreleased entries by `ReleaseOn`; statements read `(VendorId, CreatedAt)` |
| Twice / parallel: the gateway's paid webhook delivered twice, or the payout run started twice | Ledger unique key writes each part once; the payout's unique `(TenantId, VendorId, Period)` creates one payout |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SplitCourseLine(BaseMinor: bigint, InstructorShareBps: bigint, Shares: { InstructorId: string; ShareBps: bigint }[]) {
  if (BaseMinor < 0n || Shares.length === 0 || Shares.reduce((A, S) => A + S.ShareBps, 0n) !== 10000n) throw new AppError("SHARES_INVALID", 409)
  const InstructorMinor = (BaseMinor * InstructorShareBps + 5000n) / 10000n
  const [Lead, ...Others] = Shares
  const OtherParts = Others.map((S) => ({ InstructorId: S.InstructorId, AmountMinor: (InstructorMinor * S.ShareBps) / 10000n }))
  const LeadMinor = InstructorMinor - OtherParts.reduce((A, P) => A + P.AmountMinor, 0n)
  return { PlatformMinor: BaseMinor - InstructorMinor, Parts: [{ InstructorId: Lead.InstructorId, AmountMinor: LeadMinor }, ...OtherParts] }
}

export async function RecordCourseSale(Tx: TTx, TenantId: string, Line: { Id: string; BaseMinor: bigint; InstructorShareBps: bigint; ReleaseOn: string }, Shares: { InstructorId: string; ShareBps: bigint }[]) {
  const Split = SplitCourseLine(Line.BaseMinor, Line.InstructorShareBps, Shares)
  await Tx.insert(VendorLedgerEntries).values(Split.Parts.map((P) => ({
    TenantId, VendorId: P.InstructorId, ReferenceType: "OrderLine", ReferenceId: Line.Id, Kind: "Sale",
    AmountMinor: P.AmountMinor, Bucket: "Pending", ReleaseOn: Line.ReleaseOn,
  }))).onConflictDoNothing({ target: [VendorLedgerEntries.TenantId, VendorLedgerEntries.VendorId, VendorLedgerEntries.ReferenceType, VendorLedgerEntries.ReferenceId, VendorLedgerEntries.Kind] })
  return Split
}
```

Entries here are net (`Sale` = the instructor's part); a project that already writes `Sale` (+ base) and `Commission` (−) pairs per `domains/marketplace/vendor-payouts.md` keeps that pair per part instead. The pending balance cache is updated from the rows actually inserted, in the same transaction, as in `domains/marketplace/vendor-payouts.md`. Shares come from `CourseShares` valid on the sale date, ordered by `Position`. Typechecked against drizzle-orm 0.45, and `SplitCourseLine` was run under Bun on the rows above (48,403 / 1,497; 6,001 / 4,000).

Other stacks: the same integer split and unique ledger key; never store only a percentage and recompute earnings at payout time.

## Verify

- [ ] `[M]` Parts plus platform share equal the line base for random amounts and shares (property test).
- [ ] `[M]` An instructor gets 404 for another instructor's ledger and sees no buyer contact data anywhere.
- [ ] `[S]` A replayed payment event adds no ledger rows.
- [ ] `[S]` Nothing is payable before `ReleaseOn`; a refund after payout leaves a negative balance netted next month.
- [ ] `[S]` A share change applies only to sales after its date.
- [ ] `[A]` Pool minutes beyond the daily cap per subscriber and course earn nothing.

## Pitfalls

- **Earnings computed from today's share at payout** → instructors paid at rates that did not apply → split stored at purchase.
- **Paying on purchase** → refunds after payout become bad debt → refund window before release.
- **Buyer emails in the instructor dashboard** → instructors market to minors off-platform → no buyer contact data.
- **Percent split with floats per co-instructor** → parts off by a piaster → floor the others, remainder to the lead.

## Related

`domains/marketplace/vendor-payouts.md` · `domains/marketplace/commissions.md` · `domains/fintech/payouts.md` · `domains/education/lms-courses-lessons.md` · `domains/growth/referrals-affiliates.md` · `domains/fintech/kyc-onboarding.md` · `backend/data/money.md`
