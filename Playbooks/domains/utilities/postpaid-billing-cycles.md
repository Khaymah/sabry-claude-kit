# Postpaid billing cycles

- **Situation:** a water, electricity, gas or internet operator bills customers monthly after use: accounts grouped into billing cycles by reading route or area (دورة الفاتورة), a bill run per cycle, a statement with previous balance, payments and new charges, due date, late fee, disconnection notice and cut-off (قطع), reconnection fee, security deposit, final bill on move-out, "الفاتورة فيها متاخرات اتدفعت".
- **Skip when:** consumption math, tariffs, estimates and roll-over (`domains/utilities/meter-readings-tariffs.md`, `domains/real-estate/utility-meter-billing.md`); flat SaaS-style plans renewed per subscription (`domains/billing/subscriptions.md`); prepaid service topped up before use (`domains/utilities/prepaid-recharge-vouchers.md`).
- **Decision:** an account belongs to one `BillCycles` row; a `CycleRuns` row per `(CycleId, PeriodKey)` fixes a cut instant, a bill date and a due date, and the run writes one `BillStatements` row per account under unique `(TenantId, AccountId, PeriodKey)` whose previous balance, payments and new charges are sums over half-open time ranges ending at the cut and must equal all charges minus all payments before the cut; charges are `AccountCharges` rows (consumption, fixed, late fee, reconnection) allocated oldest due first, and disconnection is a dated workflow (notice, waiting period, re-check of the live balance at the door), never an automatic switch-off. Fee values, notice periods, protected customers and no-disconnection days are dated rows confirmed with the regulator or the owner; names and codes are defaults when the project has none; integer money, the tenant filter, one statement per period and the live re-check before cut-off are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One cycle a month, statement per account, payments shown on the next statement |
| Standard | Several cycles by route, late fees, disconnection notices and work orders, deposits, final bills |
| Advanced | Hundreds of thousands of accounts per cycle, installment plans for arrears, regulator reports, several services on one statement |

## Rules

### Minimum — always, never cut

- `AccountCharges (TenantId, AccountId, Kind, SourceId, AmountMinor, OpenMinor, DueDate, CreatedAt)`, unique `(TenantId, AccountId, Kind, SourceId)`, so a consumption bill (`SourceId` = the `UtilityBills` row), a late fee (`SourceId` = the statement) or a reconnection fee (`SourceId` = the work order) is charged once. Corrections are negative `Adjustment` charges, never edits.
- Payments allocate to open charges oldest `DueDate` first through `Allocations` rows with the charges locked (`domains/accounting/accounts-receivable.md`); an overpayment is credit in `CustomerBalanceEntries` (`domains/billing/customer-credit-balance.md`), applied by the next run.
- A statement is a snapshot: `PreviousBalanceMinor`, `PaymentsMinor`, `NewChargesMinor`, `TotalDueMinor` with `CHECK (Total = Previous − Payments + New)`; ranges are `[PreviousCutAt, CutAt)`, so a payment at the cut instant lands on exactly one statement.
- Before inserting, the run checks the statement against the ledger (all charges minus all payments before the cut); a mismatch holds that account's statement and alerts, never prints a wrong total.
- Every read and write filters `TenantId`; a customer sees only accounts linked to his party; another account's statement is `404 STATEMENT_NOT_FOUND`.
- Statement numbers come from `NextNumber` (`backend/data/ids-and-numbers.md`) taken last; a rerun that hits the unique key rolls its transaction back, so no number is burnt.

### Standard — adds

- `BillCycles (TenantId, Code, ReadFromDay, ReadToDay, BillDay, DueDays)`; cycles follow reading routes so readings, bills and collectors' visits move together. The run starts after the cycle's reading window closes; meters without a valid reading by then are billed on estimate (`domains/real-estate/utility-meter-billing.md`), never left out.
- `CycleRuns (TenantId, CycleId, PeriodKey, CutAt, BillDate, DueDate, Status)` unique `(TenantId, CycleId, PeriodKey)`; the run lists account ids in batches and gives each account its own short transaction (`domains/billing/subscriptions.md` pattern), so one bad account never blocks the cycle.
- Due date and late-fee day are tenant-local dates (`backend/data/time-zones.md`): a payment received before 00:00 Africa/Cairo after the due date is on time, whatever UTC says.
- Late fee: one `LateFee` charge per statement after `DueDate + GraceDays` when the statement's unpaid part is above the minimum threshold, from dated `BillingRules` rows (amount or basis points, cap); never on a disputed amount, never compounding on earlier late fees unless the rule says so. `GraceDays` is at least the field collectors' sync deadline (`domains/utilities/field-collectors.md`), so cash taken at the door on the due date has posted before the fee is judged.
- Disputes: a disputed charge is flagged; it is excluded from late fees and disconnection until resolved, and resolution is an `Adjustment` or the flag removed.
- Disconnection: arrears above the threshold and older than N days → `DisconnectionNotices` row and a notice by SMS and on the statement; after the notice period the account enters the crew's list; the crew app re-reads the live balance before cutting and a payment since the notice cancels the visit. Protected accounts (medical equipment, rules from the regulator) and no-disconnection days are dated rows.
- Reconnection: payment clearing the arrears (or an approved installment plan) creates a reconnection work order and a `Reconnection` charge in the same transaction; the target time comes from `SystemSettings`.
- New accounts may pay a deposit held as a liability (`domains/accounting/journal-entries.md`), applied to the final bill on move-out; the rest is refunded.
- Changing an account's cycle closes the old period at the change date and starts the new cycle's period there: one short or long transitional period, no gap, no overlap.

### Advanced — adds

- Installment plans for arrears turn the arrears into scheduled charges (`domains/fintech/installments.md`); keeping to the plan blocks disconnection.
- Several services (water and sewage, internet and phone) share one statement as charge kinds; payment allocation order across services is the owner's rule.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Payment received exactly at the cut instant | Excluded from this statement (`< CutAt`), shown on the next one; the running balance in the app already reflects it |
| Customer paid after the statement printed, before the due date | Due amount on the portal is the live open balance; no late fee; the payment shows on the next statement |
| Payment at 23:40 Cairo on the due date (20:40 UTC in summer under DST, 21:40 UTC in winter) | On time: due date compared in `Africa/Cairo` |
| Cycle run restarted after a crash, or two workers on one cycle | Unique `(TenantId, AccountId, PeriodKey)`: the second insert fails, `409 STATEMENT_EXISTS` inside the job, transaction rolled back, number not consumed |
| Ledger and statement totals differ (a charge back-dated by a bug) | Statement held, alert raised with the account id; no print, no SMS |
| Late-fee job runs twice | Unique `(TenantId, AccountId, Kind, SourceId)` with `Kind = 'LateFee'`, `SourceId` = the statement: one fee |
| Crew arrives to cut; customer paid at a Fawry outlet one hour ago | Live re-check finds arrears below the threshold; visit cancelled, nothing cut |
| Disputed 900.00 consumption charge | Not counted for late fee or disconnection while flagged; the rest of the balance is |
| Customer opens another account's statement by id | `404 STATEMENT_NOT_FOUND`; same for another tenant's id |
| Old rows: accounts migrated with one opening balance and no charge history | Migration writes one `OpeningBalance` charge per account dated before the first cut, so the ledger check passes |
| Data at 100×: 2M accounts in 20 cycles, 100,000 statements on one bill day | Batches of 500 ids; four sums per account on `(TenantId, AccountId, CreatedAt)` and `(TenantId, AccountId, ReceivedAt)`; run finishes in hours and is resumable; `NextNumber` locks the tenant's one counter row only from the number to the commit of each account's short transaction |
| Twice / parallel: payment posts while that account's statement is being generated | Statement includes it only if `ReceivedAt < CutAt`; otherwise next statement; the ledger check runs in the same transaction, so it stays consistent |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SumSince = (Table: "AccountCharges" | "Payments", TenantId: string, AccountId: string, From: Date | null, To: Date) => {
  const At = sql.identifier(Table === "Payments" ? "ReceivedAt" : "CreatedAt")
  return sql<string>`(SELECT coalesce(sum("AmountMinor"), 0) FROM ${sql.identifier(Table)} WHERE "TenantId" = ${TenantId} AND "AccountId" = ${AccountId}
    AND ${At} < ${To.toISOString()}::timestamptz ${From ? sql`AND ${At} >= ${From.toISOString()}::timestamptz` : sql``})`
}

export async function GenerateStatement(Tx: TTx, Run: TCycleRun, AccountId: string) {
  const [Prev] = await Tx.select({ TotalDueMinor: BillStatements.TotalDueMinor, CutAt: BillStatements.CutAt }).from(BillStatements)
    .where(and(eq(BillStatements.TenantId, Run.TenantId), eq(BillStatements.AccountId, AccountId), lt(BillStatements.PeriodKey, Run.PeriodKey)))
    .orderBy(desc(BillStatements.PeriodKey)).limit(1)
  const Since = Prev?.CutAt ?? null
  const [S] = await Tx.execute<{ NewMinor: string; PaidMinor: string; AllCharges: string; AllPaid: string }>(sql`SELECT
    ${SumSince("AccountCharges", Run.TenantId, AccountId, Since, Run.CutAt)} AS "NewMinor", ${SumSince("Payments", Run.TenantId, AccountId, Since, Run.CutAt)} AS "PaidMinor",
    ${SumSince("AccountCharges", Run.TenantId, AccountId, null, Run.CutAt)} AS "AllCharges", ${SumSince("Payments", Run.TenantId, AccountId, null, Run.CutAt)} AS "AllPaid"`)
  const Previous = Prev?.TotalDueMinor ?? 0n
  const Total = Previous - BigInt(S.PaidMinor) + BigInt(S.NewMinor)
  if (Total !== BigInt(S.AllCharges) - BigInt(S.AllPaid)) throw new AppError("STATEMENT_OUT_OF_BALANCE", 500, { AccountId })
  const Seq = await NextNumber(Tx, Run.TenantId, "BillStatement", Run.Year)
  const [Row] = await Tx.insert(BillStatements).values({
    TenantId: Run.TenantId, AccountId, CycleRunId: Run.Id, PeriodKey: Run.PeriodKey, Number: `B-${Run.Year}-${Seq}`, CutAt: Run.CutAt, DueDate: Run.DueDate,
    PreviousBalanceMinor: Previous, PaymentsMinor: BigInt(S.PaidMinor), NewChargesMinor: BigInt(S.NewMinor), TotalDueMinor: Total,
  }).onConflictDoNothing().returning({ Id: BillStatements.Id })
  if (!Row) throw new AppError("STATEMENT_EXISTS", 409)
  return Row
}
```

Run against Postgres 16: a payment at the exact cut instant lands on the next statement, and a rerun of a period throws `STATEMENT_EXISTS`, rolling back its number. Dates go into raw `sql` as ISO strings with `::timestamptz`; postgres-js rejects a `Date` object there. The job catches `STATEMENT_EXISTS` as "already done" and `STATEMENT_OUT_OF_BALANCE` as "hold and alert". `PeriodKey` is `YYYY-MM`, so text order is time order.

Other stacks: the same sums in one SQL statement per account; Laravel jobs per chunk with `DB::transaction`.

## Verify

- [ ] `[M]` Running a cycle twice, and in two workers, gives one statement per account and no gaps in statement numbers.
- [ ] `[M]` For every statement, `Total` equals charges minus payments before its cut.
- [ ] `[S]` A payment made after the notice cancels the crew visit; a disputed charge never triggers a late fee.
- [ ] `[S]` A payment at 23:40 Cairo on the due date gets no late fee in summer and in winter.
- [ ] `[A]` An account on an arrears installment plan is never listed for disconnection while current.

## Pitfalls

- **Previous balance copied from last month's printed total without a ledger check** → one wrong statement repeats forever → check against the ledger every run.
- **Payments ranged by date with `<=` on both ends** → a payment on the cut day appears on two statements → half-open instants.
- **Automatic cut-off from the job** → customers who paid an hour ago are cut → notice, list, live re-check at the door.
- **Late fee on the whole balance including disputes and old fees** → complaints and regulator trouble → per statement, dated rule, disputes excluded.

## Related

`domains/real-estate/utility-meter-billing.md` · `domains/utilities/meter-readings-tariffs.md` · `domains/utilities/field-collectors.md` · `domains/accounting/accounts-receivable.md` · `domains/billing/customer-credit-balance.md` · `domains/billing/subscriptions.md` · `backend/data/time-zones.md` · `backend/data/ids-and-numbers.md`
