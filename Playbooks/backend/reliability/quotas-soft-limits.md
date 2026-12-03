# Soft limits, warnings and burst

- **Situation:** "warn them at 80% of their plan", "let them go a little over then block", a monthly SMS or API quota with some burst, storage quota while a large upload is in progress, "the admin got 500 warning emails", a tenant blocked mid-campaign without warning.
- **Skip when:** the limit itself (plan limits in data, overrides, atomic check-and-take, downgrade without deleting data) is all you need: `domains/saas/plans-limits.md`. Per-second abuse limits: `backend/reliability/rate-limit.md`. Billing from usage: `domains/saas/usage-metering.md`. AI token budgets: `ai/cost-limits.md`.
- **Decision:** on top of the plan limit's atomic counter, a quota has three bands: normal, warning (from 80%) and burst (up to `Limit + Burst`, flow metrics only); crossing each band's threshold writes one outbox row keyed by `(TenantId, Metric, PeriodKey, Threshold)`, so every warning fires once per period even under parallel use, and only creates are refused above `Limit + Burst`, with the plan-limit code (`402 PLAN_LIMIT_REACHED`). Thresholds, burst size and codes are defaults when the project has none, and the owner's or project's existing ones win; the atomic check and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Hard limits plus one warning at 100% |
| Standard | 80% and 100% warnings, burst for monthly metrics, usage endpoint, storage reservation |
| Advanced | Grace periods per tenant, auto-upgrade offers, overage billed instead of blocked |

## Rules

### Minimum — always, never cut

- The warning is decided from the value returned by the same atomic increment that takes the quota (`UPDATE … RETURNING "Used"`), never from a separate `SELECT` that can miss or double a crossing.
- A threshold is crossed when `Used - Amount < Mark <= Used`; the outbox row carries a unique key per threshold and period, so parallel requests that cross together produce one warning.
- Above the hard ceiling only creates and sends are refused (`402 PLAN_LIMIT_REACHED { Key, Limit, Burst, Used, ResetsAt }`, the same code and status as `domains/saas/plans-limits.md`; the project's existing code wins); reads, edits, exports and deletes keep working.
- Warnings go to the tenant's admins through `domains/messaging/notifications.md`, never to every user.

### Standard — adds

- Stock metrics (products, branches, storage) have no burst unless the owner says so; flow metrics (messages, API calls per month) get a default burst of 10% shown as "over plan" in the UI.
- Thresholds 80%, 100% and "burst entered" per period; the 100% message says what happens next (burst size or block) and when the period resets (the tenant's local month start, `backend/data/time-zones.md`).
- `GET /usage` returns per metric `{ Used, Limit, Burst, Band, PeriodKey, ResetsAt }`; the UI shows a banner from `Band`, not from its own arithmetic.
- Storage is reserved when an upload starts (declared size, `backend/files/uploads.md`), settled to the real size at `complete`, released when the pending upload expires; a reservation that would exceed the ceiling fails before the presigned URL is issued.
- Bulk work (imports, campaigns, bulk sends) checks the remaining quota before starting and reports how many items fit (`backend/workflows/bulk-operations.md`, `backend/files/idempotent-imports.md`).
- Lowering a limit or a burst never retro-fires warnings for the current period; the next crossing does.

### Advanced — adds

- Grace period per tenant (`GraceUntil`): above the ceiling but within grace, actions pass and admins are reminded daily.
- Overage beyond the included amount billed per unit instead of blocked, priced on the period (`domains/saas/usage-metering.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 1,000 SMS, 10% burst; usage goes 799 → 805 in one batch of 6 | One 80% warning; the batch is allowed |
| 20 parallel sends cross 80% together | One warning row (unique key); the other 19 inserts do nothing |
| Usage 1,099 of `1,000 + 100`, a batch of 5 arrives | Refused whole: `402 PLAN_LIMIT_REACHED { Used: 1099, Limit: 1000, Burst: 100 }`, or the caller splits it per the owner's partial policy |
| Exactly at 1,100 (ceiling) | Allowed; the 1,101st is refused |
| Products limit 1,000 (stock metric, no burst), the 1,001st create | `402 PLAN_LIMIT_REACHED`; the 100% warning was sent when the 1,000th product was created |
| Month resets at 00:00 Cairo on the 1st | New `PeriodKey`, `Band = Normal`; warnings can fire again in the new period |
| Owner lowers the burst from 10% to 0 mid-month for a tenant at 1,050 | Further sends refused; no new warning is sent for thresholds already crossed |
| 2 GB upload started with 1 GB of storage left | Reservation fails at start with `402 PLAN_LIMIT_REACHED`; no presigned URL issued |
| Upload reserved 500 MB, actual file 120 MB | Settled to 120 MB at `complete`; 380 MB released |
| A caller passes `Amount` 0, negative or fractional (a bug, or a crafted batch size) | `400 VALIDATION_FAILED` (`Details: [{ Field: "Amount", Code: "out_of_range" }]`); usage never goes down through `TakeQuota` |
| Data at 100×: 50k tenants, millions of sends per day | One counter row per tenant, metric and period; threshold check is arithmetic on the returned value; warnings table grows by at most 3 rows per tenant, metric and period |
| Twice / parallel: the same send retried after a timeout | The send's idempotency key stops the second effect and the second increment, so neither usage nor warnings double |

## Example — Standard, Bun + Drizzle

```ts
const THRESHOLDS = [{ Key: "80", Mark: (L: number) => Math.ceil(L * 0.8) }, { Key: "100", Mark: (L: number) => L }, { Key: "Burst", Mark: (L: number) => L + 1 }]

export async function TakeQuota(Tx: TTx, TenantId: string, Metric: TMetric, Amount: number, Now: Date) {
  if (!Number.isInteger(Amount) || Amount < 1 || Amount > 1_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range", Params: { Min: 1, Max: 1_000_000 } }])
  const { Limit, Burst, PeriodKey, ResetsAt } = await EffectiveLimit(Tx, TenantId, Metric, Now)
  await Tx.insert(TenantUsage).values({ TenantId, Key: Metric, PeriodKey, Used: 0, Limit }).onConflictDoNothing()
  const [Row] = await Tx.update(TenantUsage)
    .set({ Used: sql`${TenantUsage.Used} + ${Amount}` })
    .where(and(eq(TenantUsage.TenantId, TenantId), eq(TenantUsage.Key, Metric), eq(TenantUsage.PeriodKey, PeriodKey),
      sql`${TenantUsage.Used} + ${Amount} <= ${Limit + Burst}`))
    .returning({ Used: TenantUsage.Used })
  if (!Row) {
    const [Current] = await Tx.select({ Used: TenantUsage.Used }).from(TenantUsage)
      .where(and(eq(TenantUsage.TenantId, TenantId), eq(TenantUsage.Key, Metric), eq(TenantUsage.PeriodKey, PeriodKey)))
    throw new AppError("PLAN_LIMIT_REACHED", 402, { Key: Metric, Limit, Burst, Used: Current?.Used ?? 0, ResetsAt })
  }
  const Crossed = THRESHOLDS.filter((T) => (T.Key !== "Burst" || Burst > 0) && Row.Used - Amount < T.Mark(Limit) && T.Mark(Limit) <= Row.Used)
  if (Crossed.length) {
    await Tx.insert(Outbox).values(Crossed.map((T) => ({
      TenantId, AggregateId: TenantId, Topic: "quota.threshold", DedupeKey: `${TenantId}:${Metric}:${PeriodKey}:${T.Key}`,
      Payload: { Metric, Threshold: T.Key, Used: Row.Used, Limit, Burst },
    }))).onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
  }
  return Row.Used
}
```

`EffectiveLimit` comes from the plan-limits resolver (`Entitlements` in `domains/saas/plans-limits.md`) plus the metric's burst and the `PeriodKey` in the tenant's zone; `TenantUsage` is the same counter table, unique on `(TenantId, Key, PeriodKey)`. The conditional `UPDATE` locks the counter row, so concurrent callers queue on it and see each other's totals.

## Verify

- [ ] `[M]` 20 parallel actions crossing 80% produce exactly one warning.
- [ ] `[M]` A tenant above the ceiling can still read, edit, export and delete.
- [ ] `[S]` Burst lets the 1,100th SMS through and refuses the 1,101st; products have no burst.
- [ ] `[S]` A 2 GB upload with 1 GB left is refused before upload; a smaller actual size releases the difference.
- [ ] `[S]` Warnings fire again after the local month reset, not before.

## Pitfalls

- **Warning computed from a separate `SELECT COUNT(*)`** → missed or duplicate warnings under load → use the increment's `RETURNING`.
- **A warning per action above 80%** → admin inbox flooded → one row per threshold and period.
- **Blocking everything when over** → the tenant cannot delete to get under → block creates only.
- **Storage counted only after upload** → quota passed by large parallel uploads → reserve at start.

## Related

`domains/saas/plans-limits.md` · `domains/saas/usage-metering.md` · `backend/reliability/rate-limit.md` · `backend/data/concurrency.md` · `domains/messaging/notifications.md` · `backend/files/uploads.md`
