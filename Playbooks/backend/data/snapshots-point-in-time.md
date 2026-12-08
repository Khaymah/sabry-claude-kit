# As-of state: checkpoints and document snapshots

- **Situation:** "balance as of 31 December", "stock on hand on 1 March", a customer statement for any past date, points or wallet balance on a date, "the old invoice now shows the customer's new address", an as-of query that got slow as the ledger grew, a backdated entry that made last month's balance wrong.
- **Skip when:** a value scheduled from a date (prices, rates): `backend/data/effective-dating.md`. Full versions of a record and restore: `backend/data/versioned-records-history.md`. Freezing a published report: `backend/reporting/report-snapshots.md`. Restoring the whole database: `devops/backups-restore.md`.
- **Decision:** state at a past date is derived, never stored as "the current value": an as-of balance is the latest checkpoint on or before the date plus the ledger entries after it up to the date, with entries keyed by their business date in the tenant's zone; a backdated entry marks every later checkpoint of that key stale and a job rebuilds them; issued documents copy every value they display, so master-data edits never change them. Names are defaults when the project has its own; deriving from the ledger, the tenant filter and never rewriting issued documents are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Issued documents that must look the same forever; as-of by summing the ledger on an index |
| Standard | Ledgers over ~1M entries per tenant, statements for any date: checkpoints with stale tracking |
| Advanced | Closed periods, backdating rules, reconciliation of checkpoints against full sums |

## Rules

### Minimum — always, never cut

- Issued documents (invoice, order, quote, receipt, payslip) copy what they show at issue: party name, tax number and address, line descriptions, unit, prices, tax rate, discounts, currency. Foreign keys stay for navigation, never for rendering the document.
- Snapshot columns are written once and never updated by later master-data edits; a correction is a new document (`domains/accounting/credit-notes.md`). Variable-shape snapshots (an address) go in `jsonb` with a `SchemaVersion` (`backend/data/jsonb-columns.md`).
- Ledger entries carry `EffectiveDate date` (the business day in the tenant's zone, `backend/data/time-zones.md`) as well as `CreatedAt`; as-of queries filter on `EffectiveDate`, never on the UTC date of `CreatedAt`.
- As-of without checkpoints: `SUM` over entries with `EffectiveDate <= $D` on an index `(TenantId, AccountId, EffectiveDate)`, `COALESCE`d to `0`.
- The cached current balance column (`backend/data/money.md` Advanced) is never used for a past date.

### Standard — adds

- `BalanceCheckpoints(TenantId, AccountId, Day, BalanceMinor, Stale)`, unique `(TenantId, AccountId, Day)`, written by a nightly or month-end job from the ledger; as-of = checkpoint with the greatest `Day <= $D` and `Stale = false`, plus entries with `EffectiveDate` in `(Day, $D]`.
- Every entry with `EffectiveDate` earlier than today marks checkpoints of that key with `Day >= EffectiveDate` as stale in the same transaction (`UPDATE … SET "Stale" = true`), and enqueues a rebuild through the Outbox; reads skip stale checkpoints, so they stay correct while the job runs.
- A backdated posting and the rebuild take the same waiting advisory lock per account (`Lock`, `backend/data/advisory-locks.md`) before they read or mark anything; without it a rebuild that summed the ledger before the posting committed writes `Stale = false` over the fresh mark with a wrong balance. The rebuild recomputes from the last good checkpoint forward and clears `Stale` only for the days it rewrote.
- Checkpoint cadence by volume: monthly for most accounts, daily for accounts with thousands of entries a day; the same pattern for stock (`domains/inventory/stock-ledger.md` `StockSnapshots`).

### Advanced — adds

- Entries into a closed period are refused (`409 PERIOD_CLOSED`) or go through reopen (`domains/accounting/period-close.md`), so month-end checkpoints of closed periods never go stale.
- A weekly job compares a sample of checkpoints with full ledger sums and alerts on any difference.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer changes address; last year's invoice is reprinted | Old address from the invoice's snapshot columns; the customer page shows the new one |
| Product renamed; an old order is opened | The line shows the name stored on the line at purchase |
| Payment at 00:30 Cairo on 1 January (22:30 UTC 31 December) | `EffectiveDate` 1 January; the balance as of 31 December excludes it |
| Balance requested for a date before the first checkpoint | Sum of entries up to that date from the start; no checkpoint needed |
| A correction dated 15 March posted on 10 May | Checkpoints from 15 March onward marked stale in the same transaction; an immediate as-of 30 April uses the 28 February checkpoint plus entries, so it already includes the correction; the job rebuilds March and April |
| As-of request while the rebuild job runs | Reads skip stale rows; the answer is correct, only slower |
| Another tenant's `AccountId` in a statement request | Account loaded with `TenantId` → `404 ACCOUNT_NOT_FOUND`; no checkpoint or entry read |
| Date `2026-02-30`, or a range over 366 days | `400 VALIDATION_FAILED` at the edge |
| Data at 100×: 30M entries on one account, statement as of last year | One checkpoint lookup (unique index) plus the entries of at most one checkpoint interval (a day, at this account's daily cadence) on `(TenantId, AccountId, EffectiveDate)`; milliseconds, never a scan from the first entry |
| Statement of 500 accounts as of one date | One query with `DISTINCT ON ("AccountId")` over checkpoints for `inArray` ids, one grouped sum of entries after them; never one query per account |
| Twice / parallel: two backdated entries on one account, and the rebuild job, run at once | All three take the per-account lock in turn; each posting marks stale after the previous one committed; the rebuild sees every entry; a second rebuild run finds nothing stale and exits |

## Example — Standard, Bun + Drizzle

```ts
export async function BalanceAsOf(TenantId: string, AccountId: string, Day: string) {
  const [Row] = await db.execute<{ Balance: string }>(sql`
    WITH C AS (
      SELECT "Day", "BalanceMinor" FROM "BalanceCheckpoints"
      WHERE "TenantId" = ${TenantId} AND "AccountId" = ${AccountId} AND "Day" <= ${Day}::date AND NOT "Stale"
      ORDER BY "Day" DESC LIMIT 1
    )
    SELECT (COALESCE((SELECT "BalanceMinor" FROM C), 0) + COALESCE((
      SELECT SUM(E."AmountMinor") FROM "LedgerEntries" E
      WHERE E."TenantId" = ${TenantId} AND E."AccountId" = ${AccountId}
        AND E."EffectiveDate" <= ${Day}::date
        AND E."EffectiveDate" > COALESCE((SELECT "Day" FROM C), '-infinity'::date)
    ), 0))::text AS "Balance"`)
  return BigInt(Row.Balance)
}

export async function PostEntry(Tx: TTx, TenantId: string, Entry: TLedgerEntryInput, LocalToday: string) {
  const Backdated = Entry.EffectiveDate < LocalToday
  if (Backdated) await Lock(Tx, LockNs.BalanceRebuild, TenantId, Entry.AccountId)
  await Tx.insert(LedgerEntries).values({ ...Entry, TenantId })
  if (!Backdated) return
  const Marked = await Tx.update(BalanceCheckpoints).set({ Stale: true })
    .where(and(eq(BalanceCheckpoints.TenantId, TenantId), eq(BalanceCheckpoints.AccountId, Entry.AccountId),
      gte(BalanceCheckpoints.Day, Entry.EffectiveDate), eq(BalanceCheckpoints.Stale, false)))
    .returning({ Day: BalanceCheckpoints.Day })
  if (Marked.length) await Enqueue(Tx, TenantId, "Balances.Rebuild", { AccountId: Entry.AccountId, From: Entry.EffectiveDate }, `rebuild:${Entry.AccountId}`)
}
```

The account was loaded with the tenant filter before `BalanceAsOf` runs; `Day` and `EffectiveDate` are validated `YYYY-MM-DD` strings, so string comparison follows date order. `LocalToday` is the tenant's local date. A checkpoint at `Day` includes every entry of that day, hence the strict `>` after it. The rebuild job opens its transaction with the same `Lock(Tx, LockNs.BalanceRebuild, TenantId, AccountId)`; the `Balances.Rebuild` queue uses policy `stately` so the singleton key dedupes (`backend/reliability/background-jobs.md`). `BalanceAsOf` ran on PostgreSQL 16 against a stale checkpoint, a good one and none.

Other stacks: the same two-part query in any SQL; Laravel and Rails models only wrap it. Event-sourced systems call checkpoints "snapshots" and follow the same stale-on-backdate rule.

## Verify

- [ ] `[M]` Editing a customer or product changes no issued document's output (test).
- [ ] `[M]` As-of balance equals the full ledger sum for every day in a seeded test month.
- [ ] `[S]` A backdated entry marks later checkpoints stale and the as-of answer is right before and after the rebuild.
- [ ] `[S]` As-of on a 30M-entry account runs on the index (EXPLAIN) in under 50 ms.
- [ ] `[A]` The weekly checkpoint check reports zero differences.

## Pitfalls

- **Rendering documents through foreign keys** → history changes when master data changes → snapshot columns.
- **As-of by `CreatedAt::date`** → entries land on the UTC day and backdated ones on the posting day → `EffectiveDate` in the tenant zone.
- **Checkpoints never invalidated** → backdated corrections silently missing from past balances → mark stale in the posting transaction.

## Related

`backend/data/effective-dating.md` · `backend/data/versioned-records-history.md` · `backend/reporting/report-snapshots.md` · `domains/inventory/stock-ledger.md` · `domains/accounting/period-close.md`
