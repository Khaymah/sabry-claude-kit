# End of day and business-date cutoffs

- **Situation:** a wallet, lending or payments platform needs a daily close: transactions after the cutoff belong to tomorrow ("العمليات بعد الساعة كذا تتحسب بكره"), nightly interest accrual, overdue ageing, late fees, balance snapshots, the export to the books, a bank cutoff for transfers, "الـ EOD وقف في النص", a webhook for yesterday arriving after the close.
- **Skip when:** nothing is accrued or reported per day and every report can use the Cairo calendar date of the timestamp (`backend/data/time-zones.md`); a month-end close of the books (`domains/accounting/period-close.md`).
- **Decision:** each tenant has exactly one `Open` business date in `BusinessDays`; every journal is stamped with it at write time, a cut-over moves `Open → Closing` and opens the next date atomically, and an end-of-day run executes fixed, idempotent, resumable steps for the closing date before marking it `Closed`, after which a database trigger refuses any journal for it. Cutoff time, calendar (7-day or banking days) and step list are per-tenant configuration the owner states; regulator reporting deadlines tied to the day are dated rows confirmed with the compliance officer, while one open date, immutable closed days and idempotent steps stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Wallets only, midnight Cairo cutoff, nightly invariant check and snapshot |
| Standard | Lending or fees: accrual, ageing, late fees, GL export, resumable steps, late events |
| Advanced | Banking-day products, several cutoffs (bank, card network), regulator files, partitions by business date |

## Rules

### Minimum — always, never cut

- `BusinessDays (TenantId, BusinessDate date, Status, CutOverAt, ClosedAt)`, unique `(TenantId, BusinessDate)` and a partial unique `(TenantId) WHERE "Status" = 'Open'`: there is never a second open date.
- Every journal (`domains/fintech/wallet-double-entry.md`) carries `BusinessDate` read from the open row in its own transaction, plus its UTC `CreatedAt`. With a cutoff, `BusinessDate` is the business day, not the calendar date of the timestamp.
- A `BEFORE INSERT` trigger on `Journals` rejects an insert whose `BusinessDate` is not `Open` or `Closing` for its tenant: nothing is ever posted into a `Closed` day. Corrections post on the open date with a `ValueDate` pointing back.
- Cut-over is one transaction: `UPDATE … SET "Status" = 'Closing', "CutOverAt" = now() WHERE "TenantId" = $1 AND "BusinessDate" = $2 AND "Status" = 'Open' RETURNING`, with `$2` the date the caller means to close, then insert the next date as `Open`. No row back means another runner did it; without the date guard a retry a minute later closes the day that just opened.
- The cutoff instant is computed each day from the local cutoff time in `Africa/Cairo` (`DayBounds`, `backend/data/time-zones.md`), never a fixed `+02:00`; Cairo observes DST again.
- Steps run only after a drain window longer than the maximum transaction lifetime (the app role's timeouts from `quality/performance/long-transactions.md`, 60 s; PostgreSQL leaves them off by default; drain 2 min), so no in-flight transaction can still post to the closing date.
- Customer limits (`domains/fintech/kyc-onboarding.md`, `domains/fintech/p2p-transfer-limits.md`) stay keyed by the Cairo calendar day, not the business date, so a cutoff inside the day (a 15:00 bank cutoff) never grants a second daily allowance.
- The run never blocks customers: money keeps moving on the new open date while the old one closes.

### Standard — adds

- `EodSteps (TenantId, BusinessDate, Step, Status, Cursor, StartedAt, FinishedAt, Error)` unique `(TenantId, BusinessDate, Step)`; fixed order: `Drain`, `AccrueInterest`, `AgeDelinquency`, `LateFees`, `Snapshot`, `Invariants`, `ExportBooks`, `Close`. A step starts only when the previous one is `Done`.
- Each step is idempotent for the date: accruals and fees use unique keys like `(LoanId, BusinessDate, Kind)`; snapshots upsert `(AccountId, BusinessDate)`.
- Long steps process 1,000 rows per transaction by keyset and store `Cursor`, so a crash resumes where it stopped.
- The run takes `pg_try_advisory_lock` per tenant (`backend/data/advisory-locks.md`); a second runner exits.
- A failed step stops the chain, keeps the date `Closing`, and alerts with the step and error; it never skips ahead. Postings on the new date are unaffected.
- `Invariants`: journals of the date sum to zero per currency; cached balances equal snapshot plus the day's postings; differences alert, never auto-fix (`domains/fintech/reconciliation.md`).
- Events that belong to a closed day (a late top-up webhook) post on the open date with `EventAt` kept; statements show both dates.

### Advanced — adds

- Banking-day products take the next date from the working-days calendar (`backend/data/working-days-holidays-calendar.md`): the bank's non-working days (Friday and Saturday for Egyptian banks at the time of writing, plus holidays; a dated calendar row the owner confirms) are skipped for bank-transfer value dates, while wallet products run seven days.
- External cutoffs (bank ACH, card network) are separate dated rows; a payout created after the bank cutoff gets the next banking day as value date (`domains/fintech/payouts.md`).
- `Postings` partitioned by business month; a closed month's partitions can move to cheaper storage.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Transfer starts at 23:59:59.9, commits at 00:00:00.3 after the cut-over | Stamped with the date it read (the closing date); the drain window covers it; the trigger accepts `Closing` |
| A journal for a `Closed` date inserted by a bug or a manual script | Trigger raises; transaction rolls back; the correction is a new journal on the open date with `ValueDate` |
| EOD crashes during `AccrueInterest` at loan 600,000 of 2M | Re-run resumes from `Cursor`; unique `(TenantId, LoanId, BusinessDate, Kind)` ignores the ones already posted |
| Cut-over triggered by the scheduler and by an operator at once, or the operator retries a minute later | Conditional `UPDATE … WHERE "BusinessDate" = <date to close> AND "Status" = 'Open'`: one wins, the other gets no row and returns `null`; the new open date is never closed by the retry; the partial unique index stops a second open date |
| DST change day in Cairo, cutoff 23:59 local | The cutoff instant is computed from the zone for that day; the business day is 23 or 25 hours long, and accrual counts it as one day |
| Product with a 15:00 cutoff: customer sends the daily maximum at 14:58 (business date D) and again at 15:05 (business date D+1) | The second is refused: limits key on the Cairo calendar day of the request, so a cutoff inside the day never grants a second allowance |
| Top-up webhook for yesterday arrives after the close | Posted on the open date, `EventAt` yesterday; reconciliation matches by provider reference |
| Attacker replays a transfer captured before the close, or splits it across the cutoff to dodge a daily limit | Idempotency key replays the first result whatever the date; limits use calendar days and identity, not account or business date |
| Attacker holds many tiny balances so daily interest rounds up each night | Accrual is recomputed cumulatively for the period from the start balance and only the difference is posted, so rounding never compounds; credit interest rounds down per account by the stated rule |
| Operator of tenant A triggers the EOD of tenant B | Run endpoint resolves the tenant from the session; another tenant's date id is `404`; steps filter every query by `TenantId` |
| Data at 100×: 5M accounts, 2M loans | Steps page 1,000 rows by keyset per short transaction; snapshot is one `INSERT … SELECT` per batch of accounts, joining the date's `Journals` (index `(TenantId, BusinessDate)`) to `Postings` (index `(JournalId)`), grouped by account; whole run fits the night window or alerts |
| Twice / parallel: the whole EOD run started twice | Advisory lock: the second exits; even without it, `EodSteps` unique keys make every step a no-op the second time |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const BusinessDays = pgTable("BusinessDays", {
  TenantId: uuid("TenantId").notNull(),
  BusinessDate: date("BusinessDate").notNull(),
  Status: text("Status").notNull(),
  CutOverAt: timestamp("CutOverAt", { withTimezone: true }),
  ClosedAt: timestamp("ClosedAt", { withTimezone: true }),
}, (T) => [uniqueIndex().on(T.TenantId, T.BusinessDate), uniqueIndex("BusinessDaysOneOpen").on(T.TenantId).where(sql`"Status" = 'Open'`)])

export async function OpenBusinessDate(Tx: TTx, TenantId: string) {
  const [Row] = await Tx.select({ BusinessDate: BusinessDays.BusinessDate }).from(BusinessDays)
    .where(and(eq(BusinessDays.TenantId, TenantId), eq(BusinessDays.Status, "Open")))
  if (!Row) throw new AppError("BUSINESS_DATE_NOT_OPEN", 503)
  return Row.BusinessDate
}

export async function CutOver(TenantId: string, ClosingDate: string, NextDate: string) {
  if (NextDate <= ClosingDate) throw new AppError("BUSINESS_DATE_ORDER", 500)
  return db.transaction(async (Tx) => {
    const [Closing] = await Tx.update(BusinessDays).set({ Status: "Closing", CutOverAt: sql`now()` })
      .where(and(eq(BusinessDays.TenantId, TenantId), eq(BusinessDays.BusinessDate, ClosingDate), eq(BusinessDays.Status, "Open"))).returning()
    if (!Closing) return null
    await Tx.insert(BusinessDays).values({ TenantId, BusinessDate: NextDate, Status: "Open" })
    await Enqueue(Tx, TenantId, "EodRun", { BusinessDate: Closing.BusinessDate }, `eod:${TenantId}:${Closing.BusinessDate}`)
    return Closing.BusinessDate
  })
}
```

The trigger, in a hand-written migration:

```sql
CREATE FUNCTION "AssertBusinessDateOpen"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "BusinessDays" D WHERE D."TenantId" = NEW."TenantId"
                 AND D."BusinessDate" = NEW."BusinessDate" AND D."Status" IN ('Open', 'Closing')) THEN
    RAISE EXCEPTION 'business date % is not open for tenant %', NEW."BusinessDate", NEW."TenantId";
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "JournalsBusinessDateOpen" BEFORE INSERT ON "Journals" FOR EACH ROW EXECUTE FUNCTION "AssertBusinessDateOpen"();
```

`OpenBusinessDate` is read inside each money transaction; `503` with `Retry-After` covers the instant of a broken setup. The `EodRun` job waits out the drain window before its first step and marks the date `Closed` only after `Close` succeeds.

Other stacks: one open-date row, a guarded flip, and a trigger on the journal table work in any database.

## Verify

- [ ] `[M]` Inserting a journal for a `Closed` date fails in the database, not only in code.
- [ ] `[M]` Two parallel cut-overs, and a third one a minute later for the same date, leave exactly one `Open` and one `Closing` date.
- [ ] `[M]` A transfer at 23:59 and one at 00:01 Cairo on the same customer count against two calendar days for limits.
- [ ] `[S]` Killing the run mid-step and restarting posts each accrual once.
- [ ] `[S]` A failed step leaves the date `Closing`, alerts, and new transfers still succeed.
- [ ] `[A]` A bank-transfer payout created Thursday after the bank cutoff is value-dated Sunday (or the next working day in the calendar).

## Pitfalls

- **Business date computed from `CreatedAt` in each query** → late commits and DST shift transactions between days → stamp the open date at write.
- **EOD as one giant transaction** → hours of locks, and a crash loses everything → keyset batches with a stored cursor.
- **Blocking all transfers while EOD runs** → customers locked out nightly → cut over first, close the old date in the background.
- **Editing yesterday's journal to fix a late event** → closed reports change → post on the open date with `ValueDate`.

## Related

`domains/fintech/wallet-double-entry.md` · `domains/fintech/interest-schedules.md` · `domains/fintech/collections-delinquency.md` · `domains/fintech/reconciliation.md` · `backend/data/time-zones.md` · `backend/data/working-days-holidays-calendar.md` · `backend/data/advisory-locks.md` · `backend/reliability/background-jobs.md`
