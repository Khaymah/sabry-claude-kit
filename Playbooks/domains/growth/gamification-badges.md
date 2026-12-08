# Badges, streaks and leaderboards

- **Situation:** badges or achievements ("first order", "10 lessons done"), daily streaks, XP and levels, weekly leaderboards for students, drivers or sales reps; "my streak reset but I studied yesterday", "the badge was given twice", "the leaderboard is slow".
- **Skip when:** points that buy discounts (`domains/commerce/loyalty-points.md` owns that ledger), or a rep sales ranking that is a report over targets (`domains/crm/sales-targets.md`).
- **Decision:** everything is derived from durable domain events by idempotent handlers: XP is an append-only ledger, a badge award is a row with a unique key `(TenantId, UserId, BadgeId, PeriodKey)`, a streak is one row updated by a conditional `UPDATE` keyed on the user's local date (`Africa/Cairo` when no zone is stored), and leaderboards read a per-period aggregate (Redis sorted set or summary table rebuilt from the ledger), never a `SUM` over events per request. Badge rules, thresholds, periods and codes are defaults when the project has none; the owner's rules and existing code win. Server-side awarding only, tenant filter and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few badges from simple counts, no leaderboard |
| Standard | Streaks, XP and levels, weekly leaderboard per tenant |
| Advanced | Hundreds of thousands of active users, rule engine for badges, seasons, anti-cheat review |

## Rules

### Minimum — always, never cut

- Clients never send XP, badges or streak values; the server awards them from its own events (lesson completed, order delivered).
- Each award is one row with a unique key; replays and retries insert nothing new (`onConflictDoNothing`).
- A badge already earned is kept when its rule changes later, unless the owner orders a revocation.
- Leaderboard keys and queries include the tenant; a user from another tenant never appears.

### Standard — adds

- XP rows: `(TenantId, UserId, Amount, Reason, SourceType, SourceId)` with unique `(TenantId, SourceType, SourceId, Reason)`, the same shape as `PointsLedger` in `domains/commerce/loyalty-points.md`; a reversed source writes a negative row whose `SourceId` is the refund or cancellation id.
- Daily caps per reason (default 200 XP/day from one action type) use a counter row `XpDaily(TenantId, UserId, Day, Reason, Earned)`, inserted with `onConflictDoNothing` and then claimed with `UPDATE … WHERE "TenantId" = $t AND … AND "Earned" + $n <= 200 RETURNING` only after the XP insert returned a row (a replay inserts nothing and claims nothing); no row from the claim → the transaction rolls back the XP row, so parallel scripted actions cannot pass the cap.
- Streak day = the event's `OccurredAt` converted to the user's IANA zone (`backend/data/time-zones.md`); never a fixed `+02:00` (Cairo has DST again).
- Streak update: `Current + 1` when `LastActiveDate` is the previous local day, `1` when older, no change when the same day or later (late events never repair a broken streak).
- Leaderboard period key is computed in the tenant zone (`2026-W49`, week starting Saturday or the owner's choice); a new period is a new key, nothing is deleted at reset.
- Ranks use standard competition ranking (1, 1, 3): a user's rank is 1 + the number of users with a strictly higher score (`ZCOUNT key (<score> +inf`), not `ZREVRANK`; tied users share the rank number and are listed in the sorted set's own order.
- Users can opt out of public leaderboards; they still see their own rank.

### Advanced — adds

- Leaderboards in Redis `ZSET` per `(TenantId, PeriodKey)`, updated with `ZINCRBY` after the XP row commits, rebuildable from the ledger by a job.
- Badge rules are data (`Badges.Rule` jsonb) evaluated by one tested evaluator; a new rule's backfill runs as a job only when the owner asks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Lessons at 23:58 and 00:03 Cairo time | Two local days: the streak goes up by 2 over two days, not 1 |
| Activity on the DST change day (23 or 25 hours) | Local dates from the zone database; the streak neither skips nor double-counts the day |
| User misses one day | Next activity sets `Current = 1`; `Longest` keeps its value |
| Offline app syncs yesterday's lesson after today's was recorded | `LastActiveDate` is already today: no change; the past streak is not rebuilt |
| Badge threshold raised from 10 to 20 lessons | Users who earned it at 10 keep it; new awards need 20 |
| The same "lesson completed" event replayed 3 times | One XP row, one badge row: unique keys absorb the replays |
| Script completes 1,000 quiz attempts in an hour | XP stops at the daily cap of 200 for that reason; extra rows are not inserted; flagged for review |
| `GET /leaderboards/weekly?Limit=5000`, `Limit=-1` or `Limit=abc` | `400 VALIDATION_FAILED` with `Details: [{ Field: "Limit" }]` (schema allows 1–100, default 20); nothing read |
| User asks for the leaderboard of another tenant by id | `404`; the board id is resolved through the caller's tenant only |
| Order refunded after its XP was granted | Negative XP row; leaderboard score drops; badges already earned stay |
| Data at 100×: 1M active users in one tenant's weekly board | Top 100 via `ZREVRANGE 0 99`, "my rank" via `ZSCORE` + `ZCOUNT`, each O(log n); no `SUM` over the ledger per request |
| Twice / parallel: two events for the same user on the same day update the streak at once | Conditional `UPDATE … WHERE "LastActiveDate" < $Day` matches once; the second changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordActivity(Tx: TTx, TenantId: string, UserId: string, OccurredAt: Date, Zone: string) {
  const Day = LocalDate(OccurredAt, Zone)
  await Tx.insert(UserStreaks).values({ TenantId, UserId, Current: 0, Longest: 0 })
    .onConflictDoNothing({ target: [UserStreaks.TenantId, UserStreaks.UserId] })
  const [Row] = await Tx.execute<{ Current: number }>(sql`
    UPDATE "UserStreaks" SET
      "Current" = CASE WHEN "LastActiveDate" = ${Day}::date - 1 THEN "Current" + 1 ELSE 1 END,
      "Longest" = GREATEST("Longest", CASE WHEN "LastActiveDate" = ${Day}::date - 1 THEN "Current" + 1 ELSE 1 END),
      "LastActiveDate" = ${Day}::date
    WHERE "TenantId" = ${TenantId} AND "UserId" = ${UserId}
      AND ("LastActiveDate" IS NULL OR "LastActiveDate" < ${Day}::date)
    RETURNING "Current"`)
  if (Row && [7, 30, 100].includes(Row.Current)) await AwardBadge(Tx, TenantId, UserId, `streak-${Row.Current}`, "once")
}

export async function AwardBadge(Tx: TTx, TenantId: string, UserId: string, BadgeId: string, PeriodKey: string) {
  const [Award] = await Tx.insert(UserBadges).values({ TenantId, UserId, BadgeId, PeriodKey })
    .onConflictDoNothing({ target: [UserBadges.TenantId, UserBadges.UserId, UserBadges.BadgeId, UserBadges.PeriodKey] })
    .returning({ Id: UserBadges.Id })
  if (Award) await Enqueue(Tx, TenantId, "Badge.NotifyAwarded", { AwardId: Award.Id })
}

export const LocalDate = (At: Date, Zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(At)
```

`PeriodKey` is `"once"` for one-time badges and the period (`2026-12`) for repeatable ones, so the unique key never holds a `NULL`. The notification job is written through the outbox helper of `backend/reliability/background-jobs.md`, so it exists only when the award row committed, and a replayed event inserts no award and no job.

Other stacks: any job runner works the same way; the unique keys and the conditional streak update are the whole design.

## Verify

- [ ] `[M]` Replaying an event stream twice leaves XP totals and badge counts unchanged.
- [ ] `[M]` No endpoint accepts XP or badge ids from the client body.
- [ ] `[S]` Events at 23:58 and 00:03 Cairo give a streak of 2; events at 00:03 and 23:58 the same day give 1.
- [ ] `[S]` 100 parallel `RecordActivity` calls for one user and day leave `Current` incremented once.
- [ ] `[A]` Rebuilding a weekly `ZSET` from the ledger gives the same top 100 as the live board.

## Pitfalls

- **Streak day from `new Date().toDateString()` on a UTC server** → resets at 02:00/03:00 Cairo → the user's zone.
- **`SELECT SUM(Amount) … GROUP BY UserId ORDER BY 2 DESC` per page view** → seconds at scale → per-period aggregate.
- **Badge checks in the frontend** → anyone awards themselves → server events only.
- **Unique key with a nullable `PeriodKey`** → duplicates slip through → fixed sentinel `"once"` or `NULLS NOT DISTINCT`.

## Related

`domains/commerce/loyalty-points.md` · `backend/data/time-zones.md` · `domains/messaging/notifications.md` · `backend/reliability/background-jobs.md` · `backend/reliability/caching.md` · `domains/education/attendance.md`
