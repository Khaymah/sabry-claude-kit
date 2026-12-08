# Data backfills and data fixes

- **Situation:** filling a new column for existing rows, recomputing totals after a bug, fixing wrong data for one client, normalising old phone numbers, "run this UPDATE on production", a backfill that locked the table, a fix that sent 40,000 emails, a script that ran twice, "can we undo the fix?".
- **Skip when:** the schema change itself (expand, contract, `NOT NULL`, concurrent indexes): `backend/data/migrations.md`, which also covers the basic batched loop this file builds on. Bulk actions users start from a screen: `backend/workflows/bulk-operations.md`. Imports of files: `backend/files/idempotent-imports.md`.
- **Decision:** every backfill or data fix is a reviewed, committed job, never SQL typed into a production console: it selects rows by a predicate that excludes rows already done, walks the primary key in batches of 1,000–5,000 each in its own short transaction with the tenant in the `WHERE`, runs a dry run first that reports counts and samples, saves the before values of anything it overwrites, records its progress and result in a `DataFixRuns` row, triggers no side effects unless the owner asked, and ends with a verification query that must return zero. Batch sizes and table names are defaults when the project has none; tenant scoping, conditional updates and the before-image for destructive fixes are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few thousand rows, one tenant: a committed script with dry run, batches and a verification query |
| Standard | Production data of real clients, any overwrite of existing values, more than ~10k rows |
| Advanced | Tens of millions of rows, replicas, recomputing financial figures, fixes needing sign-off |

## Rules

### Minimum — always, never cut

- The script is in the repository, reviewed like code, and run by the deploy tooling or an operator CLI, never through an HTTP endpoint open to tenants.
- Idempotent by predicate: the `WHERE` selects only rows that still need the change (`"PhoneE164" IS NULL`, `"TotalMinor" <> computed`), so a second run changes nothing.
- Every statement filters by the tenant when the fix is for one tenant (`TenantId` is a required argument); a cross-tenant fix iterates tenants explicitly.
- Conditional writes: the `UPDATE` repeats the predicate, so a row a user changed since it was read is skipped, never overwritten with stale data.
- Dry run first (default mode): counts per tenant and 20 sample before/after pairs, with personal data masked; the real run needs an explicit flag.
- Issued documents (invoices, receipts, payslips) are never "fixed" in place; corrections follow their domain rule (credit note, reversal).
- No side effects: the fix does not send emails, webhooks or push, does not enqueue business jobs, and does not bump `UpdatedAt` unless clients must re-sync the changed rows; when it must notify, that is a separate, named step the owner approved.

### Standard — adds

- `DataFixRuns(Id, Name, TenantId, Operator, Status, Cursor, RowsChanged, StartedAt, FinishedAt)`; each batch updates `Cursor` and `RowsChanged` in its own transaction, so a crash resumes from the cursor.
- Before-image for overwrites: `DataFixBackups(RunId, TableName, RowId, Before jsonb)` written in the same transaction as each batch; the rollback script restores from it only where the current value still equals the fix's value.
- Batches walk the primary key (`"Id" > $Cursor ORDER BY "Id" LIMIT N`) with `SET LOCAL statement_timeout = '30s'` and `lock_timeout = '2s'`; a lock timeout retries that batch later instead of waiting.
- Rows locked by users are skipped with `FOR UPDATE SKIP LOCKED`; the predicate picks them up on the next run, and a run whose verification count is not zero ends `NeedsReview` instead of `Done`.
- New code writes the new value before the backfill starts (dual write), so rows created or edited during the run are already correct.
- Recomputed values come from the source of truth (lines, ledger entries), never from another cached column.
- An audit row per run (`backend/data/audit-log.md`) with operator, reason, counts; logs carry ids and counts, never personal values.

### Advanced — adds

- Throttle on replica lag (`now() - pg_last_xact_replay_timestamp()` on the replica above 10 s → sleep) and on primary load; run off-peak with a time budget per night.
- Financial recomputations are dry-run on a restored copy, the differences reviewed and signed off by the owner before the real run.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Fix crashes at batch 400 of 900 | Batches 1–400 committed; the next run reads the cursor from `DataFixRuns` and continues; the predicate makes rerun of 400 harmless |
| The same fix run twice | The second run's dry run shows 0 rows; the real run changes 0 |
| User edits a customer's phone while the normalisation fix runs | Row locked → skipped this pass; the user's value is already normalised by the new code; the predicate skips it later |
| Fix overwrote 3,200 wrong discounts and the owner wants it undone | Rollback restores `Before` values from `DataFixBackups` only for rows still holding the fix's value |
| Fix of order totals for one tenant run without `TenantId` | The script refuses to start: `TenantId` is required unless `--all-tenants` is given and confirmed |
| Backfill sets `Status = 'Shipped'` and the status hook would email 40,000 customers | The fix writes through SQL, not the transition service, and enqueues nothing; notification is a separate approved step |
| A fix would change issued invoices' totals | Refused by the issued-invoice immutability rule; the dry run lists them for credit notes instead |
| Attacker or support user calls the fix for another tenant | No HTTP endpoint exists; the CLI runs only with operator credentials, and every run row records who ran it |
| Data at 100×: 50M rows to backfill | 10,000 batches of 5,000 by primary key, each a few hundred ms, throttled on replica lag; the table stays writable; ETA from rows per minute in `DataFixRuns` |
| Twice / parallel: two operators start the same fix | `pg_try_advisory_lock` on the fix name: the second exits with "already running" and the run id |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function BackfillPhoneE164(Args: { TenantId: string; Operator: string; DryRun: boolean; BatchSize?: number }) {
  const Size = Math.min(Math.max(Args.BatchSize ?? 2000, 100), 5000)
  const [Lock] = await db.execute<{ Got: boolean }>(sql`SELECT pg_try_advisory_lock(hashtext('BackfillPhoneE164'), hashtext(${Args.TenantId})) AS "Got"`)
  if (!Lock.Got) throw new Error("already running")
  try {
    if (Args.DryRun) {
      const [{ N }] = await db.select({ N: count() }).from(Customers)
        .where(and(eq(Customers.TenantId, Args.TenantId), isNull(Customers.PhoneE164), isNotNull(Customers.Phone)))
      const Sample = await db.select({ Id: Customers.Id, Phone: Customers.Phone }).from(Customers)
        .where(and(eq(Customers.TenantId, Args.TenantId), isNull(Customers.PhoneE164), isNotNull(Customers.Phone))).orderBy(Customers.Id).limit(20)
      return { Pending: N, Sample: Sample.map((S) => ({ Id: S.Id, Outcome: TryNormalizePhone(S.Phone!) ? "Normalised" : "Unparseable" })) }
    }
    const [Open] = await db.select().from(DataFixRuns).where(and(eq(DataFixRuns.Name, "BackfillPhoneE164"),
      eq(DataFixRuns.TenantId, Args.TenantId), eq(DataFixRuns.Status, "Running"))).orderBy(desc(DataFixRuns.StartedAt)).limit(1)
    const Run = Open ?? (await db.insert(DataFixRuns).values({ Name: "BackfillPhoneE164", TenantId: Args.TenantId, Operator: Args.Operator, Status: "Running", Cursor: null, RowsChanged: 0 }).returning())[0]
    let Cursor = Run.Cursor ?? "00000000-0000-0000-0000-000000000000"
    while (true) {
      const Done = await db.transaction(async (Tx) => {
        await Tx.execute(sql`SET LOCAL statement_timeout = '30s'`)
        await Tx.execute(sql`SET LOCAL lock_timeout = '2s'`)
        const Rows = await Tx.select({ Id: Customers.Id, Phone: Customers.Phone }).from(Customers)
          .where(and(eq(Customers.TenantId, Args.TenantId), gt(Customers.Id, Cursor), isNull(Customers.PhoneE164), isNotNull(Customers.Phone)))
          .orderBy(Customers.Id).limit(Size).for("update", { skipLocked: true })
        if (Rows.length === 0) return true
        let Changed = 0
        for (const R of Rows) {
          const E164 = TryNormalizePhone(R.Phone!)
          if (!E164) continue
          const Out = await Tx.update(Customers).set({ PhoneE164: E164 })
            .where(and(eq(Customers.TenantId, Args.TenantId), eq(Customers.Id, R.Id), isNull(Customers.PhoneE164)))
            .returning({ Id: Customers.Id })
          Changed += Out.length
        }
        Cursor = Rows[Rows.length - 1].Id
        await Tx.update(DataFixRuns).set({ Cursor, RowsChanged: sql`${DataFixRuns.RowsChanged} + ${Changed}` }).where(eq(DataFixRuns.Id, Run.Id))
        return false
      })
      if (Done) break
    }
    const [{ Left }] = await db.select({ Left: count() }).from(Customers)
      .where(and(eq(Customers.TenantId, Args.TenantId), isNull(Customers.PhoneE164), isNotNull(Customers.Phone)))
    await db.update(DataFixRuns).set({ Status: Left === 0 ? "Done" : "NeedsReview", FinishedAt: new Date() }).where(eq(DataFixRuns.Id, Run.Id))
    return { Left }
  } finally {
    await db.execute(sql`SELECT pg_advisory_unlock(hashtext('BackfillPhoneE164'), hashtext(${Args.TenantId}))`)
  }
}
```

`TryNormalizePhone` wraps `NormalizePhone` of `domains/egypt/phone-numbers.md` and returns `null` for numbers it cannot parse; those stay null and are what `Left` counts, so the run ends `NeedsReview` with a list for a human instead of looping. This fix only fills an empty column, so it needs no before-image; a fix that overwrites values adds the `DataFixBackups` insert inside the batch. One `UPDATE` per row is fine at 2,000 rows a batch; a pure SQL transform uses one `UPDATE … WHERE "Id" IN (subquery)` as in `backend/data/migrations.md`. A crashed run stays `Running`, so the next start resumes from its `Cursor` (the advisory lock guarantees it is not still alive); rows skipped as locked sit behind the cursor, so they show in `Left` and are picked up by the next fresh run. A session advisory lock needs the same connection for lock and unlock: run the script with a single-connection pool (`max: 1`), or the unlock may go to another connection.

Other stacks: Laravel artisan command with `chunkById` and the same predicate; Rails `in_batches` inside a rake task.

## Verify

- [ ] `[M]` Dry run reports a count and changes nothing; the real run's verification query returns 0 (or the reviewed rest).
- [ ] `[M]` Running the fix twice changes 0 rows the second time.
- [ ] `[S]` Killing the run mid-way and restarting completes it with correct totals in `DataFixRuns`.
- [ ] `[S]` No email, webhook or job is created by the run (outbox count unchanged).
- [ ] `[A]` Replica lag stays under the threshold during a 10M-row run.

## Pitfalls

- **One `UPDATE` over the whole table** → minutes of locks, replica lag, timeouts → batches by primary key.
- **Fix through the domain service that also notifies** → thousands of customer messages → direct writes, no side effects.
- **Unconditional overwrite** → a user's newer edit lost → repeat the predicate in the `UPDATE`.
- **No before-image** → a wrong fix cannot be undone → store `Before` for every overwrite.

## Related

`backend/data/migrations.md` · `backend/workflows/bulk-operations.md` · `backend/data/audit-log.md` · `domains/egypt/phone-numbers.md` · `devops/postgres-ops.md` · `backend/data/concurrency.md`
