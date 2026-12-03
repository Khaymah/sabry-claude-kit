# Scheduled reports

- **Situation:** "send the owner yesterday's sales every morning", daily, weekly or monthly report emails, end-of-day summary per branch, report sent to WhatsApp or email, "the daily report came twice", "the report shows the wrong day".
- **Skip when:** reports are only viewed on screen; nothing is generated on a schedule.
- **Decision:** a dispatcher job computes each due schedule's period once, in the tenant's zone, and inserts a `ReportRuns` row unique on `(TenantId, ScheduleId, PeriodLabel)`; the run is generated once into a stored file by an idempotent job, then delivered per recipient with its own status and retries, so a retry never changes the period and never resends to someone who already got it.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One daily report to a few fixed recipients |
| Standard | Per-tenant schedules, several recipients, weekly and monthly periods, production |
| Advanced | Thousands of tenants, late-arriving data, revised reports, delivery to SFTP or webhooks |

## Rules

### Minimum — always, never cut

- The period (`PeriodStart`, `PeriodEnd`, `PeriodLabel` like `2026-12-02`) is computed when the run is created and stored on it; the handler never recomputes "yesterday" from the clock, so a retry after midnight still reports the same day.
- "Yesterday" is the previous calendar day in the tenant's IANA zone (default `Africa/Cairo`), bounds from `DayBounds` (`backend/data/time-zones.md`), never `now() - interval '24 hours'`.
- `UNIQUE (TenantId, ScheduleId, PeriodLabel)` on `ReportRuns`: a second dispatcher, a double cron fire or a manual "run now" for the same period is a no-op.
- Runs go through the queue (`backend/reliability/background-jobs.md`) with ids only in the payload; the daily cron fires after the day closes plus a settle delay (default 01:00 local), never at 00:00.
- The numbers come from the same metric definitions as the screens (`backend/reporting/report-definitions.md`).
- Recipients are re-checked at send time: active user, still holds the report permission and scope (`backend/reporting/report-permissions.md`); a removed employee gets nothing.
- Files go out as private, expiring links (`backend/files/uploads.md`); an attachment only when small and the owner allows it.

### Standard — adds

- Run states: `Pending` → `Generating` → `Generated` → `Delivered` / `PartiallyDelivered` / `Failed`; `ReportDeliveries (RunId, RecipientId)` unique with its own status, so a retry sends only to recipients not `Sent`.
- Generation and delivery retry separately (5 attempts, exponential backoff); retries exhausted → visible on an admin page and alerted.
- A period with no activity still sends ("no sales yesterday"), unless the schedule says skip: silence looks like a broken report.
- Catch-up after downtime: missed periods are generated oldest first, up to 7 per schedule (default); older ones only by an admin backfill.
- Week start comes from the tenant setting. With none, default to Saturday (the first day of the week for Egypt in CLDR locale data) and confirm it with the owner, since many Egyptian businesses count the work week from Sunday; months are calendar months in the tenant's zone.
- A sweeper re-enqueues runs stuck in `Pending` or `Generating` for over 15 minutes.
- The generated file is kept with the run (re-download, audit); regenerating creates a new version, never overwrites silently.
- Files above 5 MB are links only.

### Advanced — adds

- Settled financial reports run after the settlement window (`+1 day`); a late row for a delivered period produces a "revised" run labelled as such.
- Fan-out with jitter across the hour so thousands of tenants don't run at the same minute; per-tenant concurrency 1.
- Delivery to SFTP or signed webhooks through the same delivery table.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Run created 01:00 Cairo on 3 Dec, first attempt fails, retry runs at 00:20 on 4 Dec | Still reports 2 Dec: the period is read from the run row |
| Server in UTC, cron written as `0 1 * * *` with no zone | Fires 03:00 or 04:00 Cairo depending on DST; schedules carry the zone (`tz`) or the dispatcher evaluates local time per tenant |
| Egypt DST change day (23- or 25-hour day) | Bounds come from the zone, so the report covers the whole local day, not 24 hours |
| Tenant changes zone from Cairo to Riyadh | Next period starts at the previous run's `PeriodEnd`, so no hour is skipped or counted twice |
| Recipient lost the permission after the schedule was created | Delivery row `Skipped` with reason; others still receive it |
| Email provider fails for 1 of 5 recipients | 4 `Sent`, 1 retried; run `PartiallyDelivered`; the 4 are never re-sent |
| Worker down for 3 days | On recovery, 3 runs generated in period order, each with its own label |
| No orders yesterday | Report sent with zero totals and "no activity" text |
| Old rows: schedules created before `TimeZone` existed | Use the tenant's zone; a migration fills the column |
| Tenant admin adds a recipient id from another tenant, or 10,000 recipients | Recipients are user ids checked against the schedule's tenant (foreign id → `404`) and capped at 50 per schedule (`400` beyond); free-text emails are not accepted |
| Data at 100×: 5,000 tenants with daily schedules | Dispatcher takes 500 due schedules per tick by the partial `NextRunAt` index and enqueues one job per run with jitter; generation concurrency below the DB pool; reports read daily summaries |
| Twice / parallel: two app instances run the dispatcher at the same minute | The unique `(TenantId, ScheduleId, PeriodLabel)` lets one insert win; the other enqueues nothing |

## Example — Standard, Bun + Hono + Drizzle + pg-boss

```ts
const LocalDateParts = (At: Date, Zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(At).split("-").map(Number)

export function YesterdayLabel(Now: Date, Zone: string) {
  const [Y, M, D] = LocalDateParts(Now, Zone)
  const Prev = new Date(Date.UTC(Y, M - 1, D - 1))
  return [Prev.getUTCFullYear(), Prev.getUTCMonth() + 1, Prev.getUTCDate()].map((N, I) => String(N).padStart(I ? 2 : 4, "0")).join("-")
}

await Boss.createQueue("GenerateReport", { policy: "exclusive", retryLimit: 5, retryBackoff: true })

export async function DispatchDueReports(Now: Date) {
  const Due = await db.select({ Id: ReportSchedules.Id, TenantId: ReportSchedules.TenantId, TimeZone: ReportSchedules.TimeZone, Frequency: ReportSchedules.Frequency })
    .from(ReportSchedules)
    .where(and(eq(ReportSchedules.IsActive, true), lte(ReportSchedules.NextRunAt, Now)))
    .orderBy(ReportSchedules.NextRunAt)
    .limit(500)
  for (const S of Due) {
    const Label = YesterdayLabel(Now, S.TimeZone)
    const { Start, End } = DayBounds(Label, S.TimeZone)
    const [Run] = await db.insert(ReportRuns)
      .values({ TenantId: S.TenantId, ScheduleId: S.Id, PeriodLabel: Label, PeriodStart: Start, PeriodEnd: End, Status: "Pending" })
      .onConflictDoNothing()
      .returning({ Id: ReportRuns.Id })
    if (Run) await Boss.send("GenerateReport", { RunId: Run.Id }, { singletonKey: `Report:${Run.Id}` })
    await db.update(ReportSchedules).set({ NextRunAt: NextLocalRun(S, Now) }).where(and(eq(ReportSchedules.Id, S.Id), eq(ReportSchedules.TenantId, S.TenantId)))
  }
}

await Boss.schedule("DispatchReports", "*/5 * * * *")
```

`GenerateReport` loads the run and reads `PeriodStart` and `PeriodEnd` from it (never from the clock or the current zone) and writes the file; `NextLocalRun` returns the next 01:00 in the schedule's zone. Each tick takes at most 500 due schedules through a partial index `(NextRunAt) WHERE "IsActive"`; the rest wait for the next tick five minutes later, so a backlog never becomes one unbounded loop. The `singletonKey` dedupes only because the queue is created with a policy (`backend/reliability/background-jobs.md`). A crash between the insert and `Boss.send` leaves a `Pending` run that the sweeper re-enqueues.

Other stacks: BullMQ repeatable jobs with `tz`; Laravel scheduler `->timezone('Africa/Cairo')` plus the same unique run table.

## Verify

- [ ] `[M]` A run retried after midnight reports the stored period, not the new "yesterday".
- [ ] `[M]` Firing the dispatcher twice for the same minute creates one run.
- [ ] `[M]` With `TZ=UTC` on the server, an order at 23:30 Cairo lands in that day's report.
- [ ] `[S]` One failed recipient is retried alone; the others receive exactly one email.
- [ ] `[S]` A recipient without the permission at send time is skipped and logged.
- [ ] `[A]` A late row for a delivered period produces a revised run.

## Pitfalls

- **Computing "yesterday" inside the handler** → retries report the wrong day → store the period on the run.
- **`now() - 24h`** → wrong on DST days and with UTC servers → local day bounds.
- **One status for the whole run** → a retry spams everyone who already got it → per-recipient deliveries.
- **Cron at 00:00** → the last minutes of the day are still being written → settle delay.

## Related

`backend/reliability/background-jobs.md` · `backend/data/time-zones.md` · `backend/reporting/report-definitions.md` · `backend/reporting/report-permissions.md` · `domains/messaging/email.md` · `domains/messaging/whatsapp.md`
