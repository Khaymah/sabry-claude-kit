# Rent collection

- **Situation:** managing rented units: leases (عقد ايجار), monthly or quarterly rent, partial payments, tenants paying in advance, late fees, renewals with an increase, security deposits (تامين), move-out deductions, "المستاجر دافع نص الشهر".
- **Skip when:** short stays by the night (hotel, Airbnb-style): that is `domains/booking/availability.md` and `domains/booking/double-booking.md`.
- **Decision:** a lease is a fixed record with a `[StartDate, EndDate)` date range that the database keeps from overlapping on one unit; a job generates one `RentCharges` row per period under a unique key, payments are allocated oldest charge first, and the deposit is a held liability, never income. A renewal is a new lease linked to the old one. Due day, proration, increase and late-fee rules the owner or the lease states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A landlord with a few units, rent recorded by hand |
| Standard | A property manager: many leases, partial payments, late fees, renewals, deposits |
| Advanced | Thousands of units, online collection, owner statements and payouts per landlord |

## Rules

### Minimum — always, never cut

- `Leases (TenantId, UnitId, RenterId, StartDate date, EndDate date, RentMinor, Frequency, DueDay, DepositMinor, Status)`; dates are `date`, the range is end-exclusive `[Start, End)`.
- No two active leases on one unit overlap (`btree_gist` enabled, hand-written migration): `EXCLUDE USING gist ("TenantId" WITH =, "UnitId" WITH =, daterange("StartDate", "EndDate", '[)') WITH &&) WHERE ("Status" IN ('Active','Upcoming'))`.
- Rent is `bigint` piasters; a lease's rent never changes in place: an increase is a `RentSteps (LeaseId, FromDate, RentMinor)` row agreed in the lease or a new lease.
- Every query, update and delete filters `TenantId`; a renter sees only his own leases and charges. A recorded payment is a positive integer amount; recording one needs the collector or manager role.

### Standard — adds

- A daily job (Africa/Cairo) creates `RentCharges (LeaseId, PeriodStart, PeriodEnd, DueDate, AmountMinor, PaidMinor)` for periods starting within the next N days, with unique `(TenantId, LeaseId, PeriodStart)`. Charges are rows, not computed on each read.
- First and last partial periods are prorated by days in that month (default; the lease or owner may use 30-day months instead), computed with integers and rounded half-up once (`backend/data/money.md`).
- Payments allocate to the oldest open charge first in one transaction with the lease's charges locked in `DueDate` order; allocations are rows (`domains/fintech/installments.md`). A payment larger than all open charges stays as `CreditMinor` on the lease and is applied when the next charge is generated, in that job's transaction.
- Late fee: one `Fees` row per charge per rule, unique `(TenantId, ChargeId, FeeType)`, after the grace days; never added into the charge amount.
- Deposit: received into a `Deposits` ledger account per lease; at move-out, deductions are itemized rows (unpaid rent, damage with photos), the rest is refunded; deductions never exceed the deposit without a separate invoice.
- Renewal creates a new `Leases` row with `PreviousLeaseId`, the new rent and dates starting exactly at the old `EndDate`; the deposit is carried over by a transfer entry, not copied.
- Early termination sets `EndDate` through a termination record; charges for periods after it are voided, not deleted, and the termination fee is a row.

### Advanced — adds

- Owner statements: collected rent minus management fee per landlord per month, paid out through `domains/fintech/payouts.md`.
- Online rent links (Fawry, wallets, cards) carry the charge id as the provider reference (`domains/payments-egypt/fawry-reference-pay.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Lease starts on the 31st, due day 31 | Due on the month's last day in shorter months |
| Move-in on March 10, monthly rent 9,300.00 | First charge prorated 22/31 days = 6,600.00, rounded once |
| Renter pays 5,000.00 of a 9,300.00 charge | Charge stays open with `PaidMinor` 500000; late fee runs on the unpaid part per the rule |
| Renter pays 3 months in advance before charges exist | Stored as lease credit; each generated charge is paid from it in the generating transaction |
| Renewal starting the day the old lease ends | No overlap with `[)` ranges; the constraint accepts it |
| New lease entered overlapping an active one by one day | Database rejects it (`23P01`) → `409 LEASE_OVERLAP` |
| Charge job runs twice the same day | Unique `(TenantId, LeaseId, PeriodStart)`: no duplicate charge |
| Old leases imported with rent but no charges | A backfill job generates past charges marked `Imported`; no late fees on them |
| Deposit 20,000.00, damages 25,000.00 | Deposit fully applied; 5,000.00 invoiced separately, never a negative deposit |
| Data at 100×: 50,000 leases on the 1st of the month | Job pages 1,000 leases by id per `INSERT … ON CONFLICT DO NOTHING`; open-charge scans use partial index `("TenantId", "LeaseId", "DueDate") WHERE "PaidMinor" < "AmountMinor"` |
| Renter opens another renter's lease or charge id | Query filters by tenant and his `RenterId`: `404` |
| Twice / parallel: a cash payment and an online payment for the same charge at once | Both lock the lease's charges in the same order; the second allocates to the next charge or to credit, never above `AmountMinor` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GenerateCharges(Tx: TTx, TenantId: string, Today: string, AfterLeaseId: string) {
  await Tx.execute(sql`
    INSERT INTO "RentCharges" ("TenantId", "LeaseId", "PeriodStart", "PeriodEnd", "DueDate", "AmountMinor", "PaidMinor")
    SELECT L."TenantId", L."Id", P."PeriodStart", P."PeriodEnd", P."DueDate", P."AmountMinor", 0
    FROM (
      SELECT "Id", "TenantId" FROM "Leases"
      WHERE "TenantId" = ${TenantId} AND "Status" IN ('Active', 'Upcoming') AND "Id" > ${AfterLeaseId}
      ORDER BY "Id" LIMIT 1000
    ) L
    CROSS JOIN LATERAL "NextRentPeriods"(L."Id", ${Today}::date, 7) P
    ON CONFLICT ("TenantId", "LeaseId", "PeriodStart") DO NOTHING`)
}

export function Prorate(MonthlyRent: bigint, DaysUsed: number, DaysInMonth: number) {
  return (MonthlyRent * BigInt(DaysUsed) * 2n + BigInt(DaysInMonth)) / (BigInt(DaysInMonth) * 2n)
}
```

The job calls it page by page, passing the last lease id of the previous page, so no transaction holds 50,000 leases. `NextRentPeriods` is a SQL function that applies `RentSteps` and the due-day clamp; keeping it in one place keeps the job and the preview identical. Credit is applied by the allocation function right after insertion, in the same transaction.

## Verify

- [ ] `[M]` Inserting an overlapping active lease on the same unit fails at the database.
- [ ] `[S]` The charge job run twice creates each period once.
- [ ] `[S]` A payment of 2.5 months closes two charges and partly pays the third.
- [ ] `[S]` Move-out with deductions above the deposit leaves deposit 0 and creates an invoice for the rest.
- [ ] `[A]` Owner statement equals collected rent minus fees for the month, to the piaster.

## Pitfalls

- **Rent due computed on the fly from the lease** → history changes when the rent changes → charge rows.
- **Deposit counted as income** → wrong revenue and nothing to refund → separate liability account.
- **Renewal by extending `EndDate`** → the rent increase rewrites past periods → new linked lease.
- **Inclusive end dates** → one-day overlaps between renewals → `[)` ranges.

## Related

`domains/fintech/installments.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/reliability/background-jobs.md` · `domains/real-estate/maintenance-requests.md` · `domains/booking/double-booking.md`
