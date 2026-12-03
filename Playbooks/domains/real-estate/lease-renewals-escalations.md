# Lease renewals and escalations

- **Situation:** rent increases during a lease (الزيادة السنوية: fixed %, fixed amount, stepped, or tied to an inflation index with a cap), renewal offers before the lease ends, notice periods, auto-renewal clauses, the deposit top-up on renewal, a renter who stays after the end date (hold-over), and old-rent units (الايجار القديم) under their own law; "الزيادة ١٠٪ تراكمي ولا على الاساس؟", "العقد خلص والمستاجر لسه قاعد".
- **Skip when:** short leases that are never renewed or escalated; rent charging, payments and deposits themselves are `domains/real-estate/rent-collection.md`.
- **Decision:** the escalation clause is snapshotted on the lease and, for fixed and stepped clauses, turned at signing into the lease's `RentSteps` rows, each step computed from the previous **rounded** step by the clause's rule (compounding or on the base) and rounded once; index-linked steps are created only when the index value is published, with a catch-up charge for periods already billed, never an edit of past charges. A renewal is an offer with its own state machine and expiry; accepting it creates the next lease in one transaction. Rounding unit, notice days, hold-over terms and codes the lease or owner states win over these defaults; integer money, immutable past charges, the legal regime check and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed yearly increases written into the lease and generated as steps |
| Standard | Renewal offers with notice and expiry, deposit top-up, hold-over, reminders |
| Advanced | Index-linked escalation with caps and catch-ups, auto-renewal clauses, portfolios of thousands of leases |

## Rules

### Minimum — always, never cut

- `EscalationClauses (TenantId, LeaseId, Kind, EveryMonths, Bps, AmountMinor, Compounding, RoundToMinor, IndexName, CapBps, FloorBps, FirstOn date)`, one per lease, snapshotted at signing; `Kind` in `FixedPercent`, `FixedAmount`, `Stepped`, `Index`, `None`.
- Fixed and stepped clauses generate every `RentSteps (LeaseId, FromDate, RentMinor)` row for the whole term in the signing transaction (`domains/real-estate/rent-collection.md`); each step = previous step's stored rent × (1 + Bps) when compounding, base rent × (1 + n × Bps) when not, rounded half-up once to `RoundToMinor` (1 piaster by default; 100 when the lease rounds to whole pounds).
- Anniversary dates are anchored to the lease start (Feb 29 start → Feb 28 in common years), stored as `date`.
- Charges already generated are never changed by a new step; any difference is a separate charge or credit row.
- `Leases.Regime` is `Free` or `OldRent`; free-market escalation and renewal offers on an `OldRent` lease are `409 ESCALATION_NOT_ALLOWED`. Statutory increases and transition periods for old-rent units are dated rows confirmed with the owner's lawyer, never defaults in code.
- Every query filters `TenantId`; a renter reads only his own leases and offers.

### Standard — adds

- `RenewalOffers (TenantId, LeaseId, RenterId, OfferedRentMinor, NewEndDate, TermsSnapshot, ValidUntil, Status, Version)`, `Draft → Sent → Accepted | Declined | Expired | Withdrawn`; one open offer per lease (partial unique on `(TenantId, LeaseId) WHERE "Status" IN ('Draft','Sent')`) → `409 OFFER_EXISTS`.
- Sending is allowed until `EndDate − NoticeDays` (from the lease); later needs a manager's override with a reason, else `409 NOTICE_PERIOD_PASSED`. Reminders fire at the owner's offsets before that date.
- Accepting is a guarded `UPDATE … WHERE "Status" = 'Sent' AND "ValidUntil" >= <today in Cairo>`; after expiry → `409 OFFER_EXPIRED`. In the same transaction: the new lease starts exactly at the old `EndDate` with `PreviousLeaseId`, its own escalation clause and steps, and the deposit carried over plus a top-up charge when the lease fixes the deposit as N months of rent.
- A daily job expires offers past `ValidUntil` and flags leases ending within 60 days with no open offer.
- Hold-over: a lease past `EndDate` with no renewal and no move-out record becomes `HoldOver`; charges continue at the hold-over rent or daily rate the lease states (default: last rent, monthly), each a normal charge row; the legal steps to recover the unit are the owner's lawyer's.

### Advanced — adds

- Index-linked: `IndexValues (IndexName, Period, ValueMilli, PublishedOn)` entered from the official publication; when the reference value arrives, the new step is `Rent + Rent × clamp(New ÷ Old − 1, Floor, Cap)`, computed in basis points with integers and rounded once, and a catch-up charge covers periods billed at the old rent since the step's `FromDate`.
- Auto-renewal clauses: at `EndDate − NoticeDays`, if no non-renewal notice row exists, the job creates the next lease with the escalated rent, idempotent per lease.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10,000.00 monthly, 10% yearly compounding, 3 years | Steps 10,000.00, 11,000.00, 12,100.00; on the base: 10,000.00, 11,000.00, 12,000.00 |
| 9,750.00 at 7.5% compounding, rounding to whole pounds | Year 2 10,481.00 (from 10,481.25), year 3 11,267.00 (from 10,481.00 × 1.075 = 11,267.075) |
| Lease starts Feb 29, 2028, yearly escalation | Steps on Feb 28, 2029 and Feb 28, 2030 |
| Index for March published on April 20 | April charged at the old rent; the step is created on publication with `FromDate` per clause, and a catch-up charge bills April's difference |
| Index rises 30% with a 15% cap | 15% applied |
| Renter accepts on the day after `ValidUntil` | `409 OFFER_EXPIRED` |
| Deposit fixed at 2 months: old 20,000.00, new rent 12,100.00 | Top-up charge 4,200.00 in the acceptance transaction |
| Offer created 20 days before end with 60 notice days, no override | `409 NOTICE_PERIOD_PASSED` |
| Escalation on an old-rent lease | `409 ESCALATION_NOT_ALLOWED` |
| Renter opens another renter's offer id | `404 OFFER_NOT_FOUND` |
| Data at 100×: 50,000 leases, daily renewal scan | Partial index `("TenantId", "EndDate") WHERE "Status" = 'Active'`; the job pages by id and enqueues reminders in batches |
| Twice / parallel: renter accepts while the manager withdraws | Both guarded on `Status = 'Sent'`: one wins; the other gets `409 OFFER_NOT_OPEN`; at most one new lease (the `btree_gist` exclusion constraint on the unit's `[Start, End)` lease ranges of `domains/real-estate/rent-collection.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function EscalationSteps(Base: bigint, Bps: bigint, Years: number, Compounding: boolean, RoundTo: bigint) {
  if (!Number.isInteger(Years) || Years < 1 || Years > 30 || Bps < 0n || Bps > 10_000n || RoundTo < 1n) throw new AppError("VALIDATION_FAILED", 400)
  const Round = (Num: bigint, Den: bigint) => ((Num * 2n + Den * RoundTo) / (Den * RoundTo * 2n)) * RoundTo
  const Steps = [Base]
  for (let Y = 1; Y < Years; Y++) {
    const Prev = Steps[Y - 1]
    Steps.push(Compounding ? Round(Prev * (10_000n + Bps), 10_000n) : Round(Base * (10_000n + Bps * BigInt(Y)), 10_000n))
  }
  return Steps
}

export async function AcceptOffer(TenantId: string, OfferId: string, RenterId: string, TodayCairo: string) {
  return db.transaction(async (Tx) => {
    const [Offer] = await Tx.update(RenewalOffers).set({ Status: "Accepted", Version: sql`${RenewalOffers.Version} + 1` })
      .where(and(eq(RenewalOffers.TenantId, TenantId), eq(RenewalOffers.Id, OfferId), eq(RenewalOffers.RenterId, RenterId), eq(RenewalOffers.Status, "Sent"), gte(RenewalOffers.ValidUntil, TodayCairo)))
      .returning()
    if (!Offer) throw await OfferRejection(Tx, TenantId, OfferId, RenterId, TodayCairo)
    return CreateRenewalLease(Tx, TenantId, Offer)
  })
}
```

`Round` rounds half-up once, straight to `RoundTo` (never piaster first, then pound: 10,480.495 would become 10,481 instead of 10,480), so whole-pound leases round 10,481.25 to 10,481.00. `OfferRejection` returns `404 OFFER_NOT_FOUND` for another renter's or tenant's id, `409 OFFER_EXPIRED` past `ValidUntil`, else `409 OFFER_NOT_OPEN`. `CreateRenewalLease` inserts the lease (the unit's exclusion constraint rejects an overlap), its steps and the deposit top-up.

## Verify

- [ ] `[M]` Steps for compounding and on-base clauses match the 10,000.00 and 9,750.00 rows exactly.
- [ ] `[M]` A new step never changes an existing charge; differences appear as separate rows.
- [ ] `[S]` Accepting after `ValidUntil` fails; accepting twice yields one new lease.
- [ ] `[S]` Hold-over leases keep generating charges at the stated rent.
- [ ] `[A]` A late index publication creates one step and one catch-up charge per billed period.

## Pitfalls

- **Escalating from the unrounded previous value** → the contract table and the system differ by pounds after a few years → step from the stored rounded rent.
- **Updating the lease rent on the anniversary** → past periods re-priced → `RentSteps` rows.
- **Applying market increases to old-rent units** → unlawful demands → regime check and dated statutory rows.

## Related

`domains/real-estate/rent-collection.md` · `backend/data/effective-dating.md` · `backend/workflows/reminders-escalations.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `domains/real-estate/contracts.md`