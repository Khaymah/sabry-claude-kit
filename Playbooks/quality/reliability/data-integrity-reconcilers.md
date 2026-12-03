# Data integrity reconcilers

- **Situation:** an order marked paid with no successful payment behind it, paid orders with no invoice, stock that no longer equals the sum of its movements, child rows pointing at another tenant's parent, records stuck in an intermediate status forever, "how long has this been wrong?", rules that span tables and cannot be a constraint, a bug fixed but the bad rows it made still there.
- **Skip when:** the rule fits a constraint (`CHECK`, unique, foreign key, exclusion): use the constraint (`backend/data/check-constraints-validation.md`). Stored counters: `backend/data/denormalised-counters.md` has its own reconcile. Reporting datasets against their sources: `backend/reporting/data-quality-checks.md`. Our payments against the provider's settlement file: `domains/fintech/reconciliation.md`. Ledger balances: `domains/fintech/wallet-double-entry.md`.
- **Decision:** every cross-table invariant that a constraint cannot hold is a named check in code (a read-only SQL query returning the violating `TenantId` and entity id, bounded and served by an index), run by a scheduled job over the recently changed rows and weekly over everything in keyset batches; results go to one `IntegrityViolations` table, deduplicated per open `(CheckKey, TenantId, EntityId)`, alerting once per check with counts; repairs are automatic only for derived data (caches, counters) and audited, while money, stock and state violations go to a person who fixes them through the normal service functions. Check names, windows and schedules are defaults when the project has none; read-only checks, no automatic repair of money or stock, the tenant on every violation and no personal data in alerts are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Money or stock in the system: two or three checks on the flows that lose money (paid without payment, stock vs movements) run nightly |
| Standard | Production with state machines and integrations: check registry, violations table, recent-window runs every hour, weekly full scans, alerts |
| Advanced | High volume or regulated data: per-check owners and SLAs, baselines for old data, repair proposals reviewed in an admin screen |

## Rules

### Minimum — always, never cut

- A check only reads. It never updates the rows it inspects; repairs are a separate, reviewed action.
- Every check returns `TenantId` and the entity id, and every query that loads the entity later filters by both.
- Fix the source of a violation (the code path or missing constraint) before or with the data; a reconciler that keeps finding the same violation is a bug report, not a fix.
- Money and stock are corrected only through the domain's own flows (refund, adjustment with a movement row, a ledger correction entry), never by `UPDATE` on totals or quantities (`backend/data/money.md`).

### Standard — adds

- Registry: `Key`, `Severity` (`Page` for money and tenant isolation, `Ticket` otherwise), `Owner`, the SQL, and an `AutoRepair` function only for derived data.
- Hourly run over rows changed in the last 2 hours (an `UpdatedAt` or `CreatedAt` index range), weekly full run in batches of 1,000 ids in keyset order with a time budget, off-peak in Africa/Cairo.
- Results capped (default 1,000 per run); a capped run records "truncated" and resolves nothing, because absence from a truncated list proves nothing.
- `IntegrityViolations` with a partial unique index on `(CheckKey, TenantId, EntityId) WHERE "ResolvedAt" IS NULL`; a row is resolved when a full, untruncated run no longer returns it.
- Notifications once per check per run when new violations appear, with counts per tenant id and a link to the admin list; no customer names, phones or amounts.
- A new check starts with a baseline: violations already present are marked `KnownIssue` with a ticket, so the first run does not page a thousand times.
- Checks run on the reporting role with `statement_timeout` (default 60 s); a check that times out is reported as failed, never as "no violations".

### Advanced — adds

- Each check has an owner and a target time to resolve; the admin screen shows age per violation.
- Repair proposals: the check suggests the domain action (issue the missing invoice, create the adjustment); a person approves, the action runs through the service with an audit row (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order `Paid` with no `Paid` payment attempt (a bug skipped the check) | `Order.PaidWithoutPayment` pages; staff check the provider; the fix is the payment flow or a reversal through the order state machine, never a silent status edit |
| Order paid 3 minutes ago, invoice job not run yet | Not a violation: the check requires the order to have been paid more than 10 minutes ago |
| `OrderLines` row whose `TenantId` differs from its order's `TenantId` | `Tenant.ChildParentMismatch` pages as a security issue; the composite foreign key `(TenantId, OrderId)` is added so it cannot recur (`backend/data/multi-tenancy.md`) |
| `Products.Stock` differs from the sum of `StockMovements` for 12 products | Ticket with ids; the fix is an adjustment movement with a reason, approved by the stock owner; stock never set by `UPDATE` |
| Tenant admin opens the violations screen with another tenant's violation id | Filtered by the session's tenant: `404`; platform-wide lists are staff only |
| New check finds 8,000 old violations from a 2023 import | Baseline: recorded `KnownIssue` with one ticket; only new ones notify |
| Check query hits `statement_timeout` | Run marked failed with the check key; alert "check could not run"; nothing resolved |
| Data at 100×: 50M orders | Hourly runs read the last 2 hours through `("UpdatedAt")`; the weekly run walks ids in batches of 1,000 within a 30-minute budget and resumes from the last id the next night |
| Twice / parallel: hourly and weekly runs of the same check overlap | `pg_try_advisory_xact_lock(hashtext(Key))` lets one run; the other skips and logs; open violations stay one row each through the partial unique index |
| Twice / parallel: a repair and a new write to the same counter | Derived repairs lock the parent first, then recount (`backend/data/denormalised-counters.md`), so the concurrent increment applies after the recount |

## Example — Standard, Bun + Drizzle

```ts
type TViolation = { TenantId: string; EntityId: string }
type TCheck = { Key: string; Severity: "Page" | "Ticket"; Sql: (Since: Date, Limit: number) => SQL }

export const Checks: TCheck[] = [
  { Key: "Order.PaidWithoutPayment", Severity: "Page", Sql: (Since, Limit) => sql`
      SELECT O."TenantId", O."Id" AS "EntityId" FROM "Orders" O
      WHERE O."Status" = 'Paid' AND O."PaymentMethod" <> 'CashOnDelivery' AND O."UpdatedAt" >= ${Since.toISOString()}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM "PaymentAttempts" P WHERE P."TenantId" = O."TenantId" AND P."OrderId" = O."Id" AND P."Status" = 'Paid')
      ORDER BY O."Id" LIMIT ${Limit}` },
  { Key: "Tenant.ChildParentMismatch", Severity: "Page", Sql: (Since, Limit) => sql`
      SELECT L."TenantId", L."Id" AS "EntityId" FROM "OrderLines" L JOIN "Orders" O ON O."Id" = L."OrderId"
      WHERE L."TenantId" <> O."TenantId" AND L."CreatedAt" >= ${Since.toISOString()}::timestamptz
      ORDER BY L."Id" LIMIT ${Limit}` },
]

export async function RunCheck(Check: TCheck, Since: Date, IsFullScan: boolean, Limit = 1_000) {
  return db.transaction(async (Tx) => {
    const [Lock] = await Tx.execute<{ Got: boolean }>(sql`SELECT pg_try_advisory_xact_lock(hashtext(${Check.Key})) AS "Got"`)
    if (!Lock?.Got) return { Skipped: true }
    await Tx.execute(sql`SET LOCAL statement_timeout = '60s'`)
    const StartedAt = new Date()
    const Rows = [...await Tx.execute<TViolation>(Check.Sql(Since, Limit))]
    if (Rows.length > 0) {
      await Tx.insert(IntegrityViolations)
        .values(Rows.map((R) => ({ CheckKey: Check.Key, TenantId: R.TenantId, EntityId: R.EntityId, FirstSeenAt: StartedAt, LastSeenAt: StartedAt })))
        .onConflictDoUpdate({ target: [IntegrityViolations.CheckKey, IntegrityViolations.TenantId, IntegrityViolations.EntityId], targetWhere: sql`"ResolvedAt" IS NULL`, set: { LastSeenAt: StartedAt } })
    }
    const Truncated = Rows.length === Limit
    if (IsFullScan && !Truncated) {
      await Tx.update(IntegrityViolations).set({ ResolvedAt: StartedAt })
        .where(and(eq(IntegrityViolations.CheckKey, Check.Key), isNull(IntegrityViolations.ResolvedAt), lt(IntegrityViolations.LastSeenAt, StartedAt)))
    }
    return { Found: Rows.length, Truncated }
  })
}
```

`Since` goes in as an ISO string with `::timestamptz`, because the postgres driver rejects a JS `Date` inside a raw `sql` template. The transaction holds no network call; notifications go out after commit through the outbox (`architecture/events-side-effects.md`). Resolution here is for a full scan that ran in one call; the batched weekly walk records a run id per pass and resolves after the last batch. The second check is a safety net while composite foreign keys are being added; it relies on an index on `OrderLines("CreatedAt")`. `PaymentMethod` stands for however the project marks offline payments.

Other stacks: the same registry pattern works with Laravel scheduled commands or a dbt test suite on a replica; Great Expectations or Soda for teams that already use them.

## Verify

- [ ] `[M]` Every check query is read-only (run under a role without `UPDATE`; it still passes).
- [ ] `[M]` A test inserts a paid order with no payment: the check returns it with its `TenantId`.
- [ ] `[S]` Running the same check twice at once yields one run and no duplicate open violations.
- [ ] `[S]` A truncated run resolves nothing; a full untruncated run resolves fixed rows.
- [ ] `[S]` A sample notification contains counts and ids only.
- [ ] `[A]` Every check has an owner and the admin screen shows violation ages.

## Pitfalls

- **Auto-fixing money or stock** → the reconciler silently hides a bug and changes balances without a trail → a person, through the domain flow.
- **Resolving from a capped result** → real violations marked fixed → resolve only on untruncated full runs.
- **One query per tenant or per row** → the check is slower than the data grows → one grouped, indexed query.
- **Treating a timeout as "clean"** → the worst week shows zero violations → failed runs alert.

## Related

`backend/data/denormalised-counters.md` · `backend/reporting/data-quality-checks.md` · `domains/fintech/reconciliation.md` · `backend/data/multi-tenancy.md` · `backend/data/check-constraints-validation.md` · `quality/observability/business-metrics-monitoring.md`
