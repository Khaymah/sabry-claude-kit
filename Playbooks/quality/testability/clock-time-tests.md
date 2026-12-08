# Clock and time tests

- **Situation:** testing expiry, "today", daily reports, due dates, trial ends, OTP lifetimes, schedules and reminders; tests that fail after midnight, on the 31st, at the end of February or on the daylight-saving days; "freeze time", fake timers, `setSystemTime`.
- **Skip when:** the code never reads the time. Storage and day rules themselves: `backend/data/time-zones.md`; which machine's clock decides: `backend/reliability/clock-skew.md`.
- **Decision:** time enters the code as a value: services take `Clock: TClock` and SQL takes `Now` as a parameter or compares with the database's `now()`; tests pass a fixed instant and, for database-clock rules, write rows back-dated relative to `now()` instead of moving any clock. Every rule that groups by day is tested at the tenant-day boundary in `Africa/Cairo` in both winter and summer offsets and on the two DST days, and the suite runs under `TZ=UTC` and `TZ=Africa/Cairo`. The project's existing clock abstraction wins where it has one.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any expiry, deadline or "today" rule |
| Standard | Daily reports, billing periods, reminders, schedules per tenant zone |
| Advanced | Several tenant zones, recurring schedules, long-running timers in the browser |

## Rules

### Minimum — always, never cut

- No `new Date()` or `Date.now()` inside rules and services; they read `Clock.Now()` once per operation (`TClock` in `backend/data/time-zones.md`). Tests pass `{ Now: () => new Date("2026-03-15T10:00:00Z") }`, always with `Z`.
- Expiry is half-open and tested on both sides: at `ExpiresAt − 1 ms` valid, at exactly `ExpiresAt` expired.
- Rules decided by the database clock (leases, holds, OTP expiry via `now()`) are tested by inserting rows with `now() - interval '…'`, never by faking JS time, which the database never sees.
- Day grouping is tested with an order at 23:30 Cairo (`21:30Z` in winter, `20:30Z` in summer) and one at 00:00 Cairo; each lands on its Cairo day, never the UTC day.
- Fixed offsets (`+02:00`) never appear in code or expected values; Cairo has DST again since 2023, so expected instants are computed from the zone or written as UTC literals per date.
- Faked process time (`setSystemTime`, `vi.useFakeTimers`) is restored in `afterEach`, so a failing test cannot leak a frozen clock into the next file.

### Standard — adds

- CI runs the suite twice, `TZ=UTC` and `TZ=Africa/Cairo`; a test that passes only in one finds local-time getters (`getDate`, `getHours`, `toLocaleDateString` without `timeZone`).
- One test file runs with the database session `TimeZone` set to `Africa/Cairo`, catching `"CreatedAt"::date` casts that should be `AT TIME ZONE` the tenant's zone.
- Calendar rows: 28/29 February (2028 is a leap year), the 31st plus one month, 31 December → 1 January, the DST days (spring: last Friday of April has 23 hours; autumn: the day of the last Thursday of October has 25 hours), checked with `zdump` per year.
- Delays and retries are tested by asserting the scheduled time (`StartAfter`, `RunAt`) the code computed, not by sleeping until it fires.
- Browser countdowns and session timeouts use Playwright `page.clock` (`install`, `fastForward`), never `waitForTimeout`.

### Advanced — adds

- A tenant in a second zone (`Asia/Riyadh`, no DST) in every day-boundary test, so nothing silently assumes Cairo.
- Recurring schedules tested across a full year of occurrences generated in a loop, asserting count, local time and no duplicate on the 25-hour day.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Report for 2026-01-14 with orders at `21:30Z` and `22:00Z` on the 14th | First is Cairo 23:30 on the 14th (included); second is 00:00 on the 15th (excluded) |
| Same pair in July (`20:30Z`, `21:00Z`) | Same outcome with the summer offset; a hard-coded `+02:00` fails this row |
| `DayBounds("2026-04-24", "Africa/Cairo")` (spring DST day) | `End − Start` is 23 hours; the autumn day `2026-10-29` is 25 hours; any other day 24 |
| A token used at exactly its `ExpiresAt` | Rejected (half-open); 1 ms earlier accepted |
| Test freezes JS time but the query uses `now()` | The test is wrong: back-date the row with `now() - interval '16 minutes'` instead |
| Suite run at 23:59:59 local or on 1 March | Same result: no test reads the wall clock |
| Attacker: a client sends `ClientTime` 2 days in the future to extend an offer | The rule uses the server's `Now`; `ClientTime` is stored only; the test with a future `ClientTime` still gets `409 OFFER_EXPIRED` |
| Date range `From=2026-01-01`, `To=2027-06-01` on a report | `400 VALIDATION_FAILED` with `MaxDays: 366`; the range test sits next to the boundary tests |
| Data at 100×: a day report over 2M orders | Test seeds rows on both sides of the boundary and asserts the plan uses the `(TenantId, CreatedAt)` index with a range on UTC instants, never a cast of the column |
| Twice / parallel: two test files freeze time differently | Injected clocks are per call, so files do not interfere; process-wide fakes are confined to files that need them and reset after each test |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { describe, expect, test } from "bun:test"

describe("tenant day boundaries", () => {
  test("DST days have 23 and 25 hours in Cairo", async () => {
    const Days = [["2026-04-24", 23], ["2026-10-29", 25], ["2026-03-15", 24]] as const
    for (const [Day, Hours] of Days) {
      const { Start, End } = DayBounds(Day, "Africa/Cairo")
      const [Row] = await db.execute<{ Seconds: string }>(sql`SELECT EXTRACT(EPOCH FROM (${End} - ${Start}))::text AS "Seconds"`)
      expect(Number(Row.Seconds)).toBe(Hours * 3600)
    }
  })

  test("23:30 Cairo belongs to that Cairo day", async () => {
    const Tenant = await CreateTenant()
    await CreateOrder({ TenantId: Tenant.Id, TotalMinor: 1_000n, CreatedAt: new Date("2026-01-14T21:30:00Z") })
    await CreateOrder({ TenantId: Tenant.Id, TotalMinor: 7_000n, CreatedAt: new Date("2026-01-14T22:00:00Z") })
    const Rows = await SalesPerDay(Tenant.Id, "2026-01-14", "2026-01-14", "Africa/Cairo")
    expect(Rows).toEqual([{ Day: "2026-01-14", TotalMinor: "1000" }])
  })
})

test("a hold older than 15 minutes is released by the database clock", async () => {
  const Hold = await CreateHold({ CreatedAtSql: sql`now() - interval '16 minutes'` })
  await ReleaseExpiredHolds()
  const [Row] = await db.select({ Status: Holds.Status }).from(Holds).where(and(eq(Holds.TenantId, Hold.TenantId), eq(Holds.Id, Hold.Id)))
  expect(Row.Status).toBe("Released")
})
```

The 2026 Cairo DST days (24 April 23 h, 29 October 25 h) match `zdump -v -c 2026,2027 Africa/Cairo` and PostgreSQL 16; re-check them each year against the tzdata in use. `DayBounds` and `SalesPerDay` are from `backend/data/time-zones.md`; the order factory sets the subtotal, tax and discount so the `CHECK` holds. `CreateHold` is a factory that accepts a SQL expression for the timestamp. The date column comes back as a `YYYY-MM-DD` string and `sum` as a string with postgres-js; assert the project's own types.

Other stacks: Vitest `vi.useFakeTimers()` + `vi.setSystemTime()`; `bun:test` exports `setSystemTime` for code you cannot inject into; Laravel `Carbon::setTestNow()`; .NET `TimeProvider` with `FakeTimeProvider`; Python `freezegun` or `time-machine`.

## Verify

- [ ] `[M]` `grep -rnE "new Date\(\)|Date\.now\(\)" Src --include="*.ts" | grep -v Clock` finds nothing in services and rules.
- [ ] `[M]` Each expiry rule has the `ExpiresAt − 1 ms` and `ExpiresAt` rows.
- [ ] `[S]` `TZ=UTC bun test && TZ=Africa/Cairo bun test` both green.
- [ ] `[S]` `zdump -v -c 2026,2027 Africa/Cairo` matches the DST dates the tests use.
- [ ] `[A]` A year of a recurring schedule's occurrences has the expected count and no duplicate on the 25-hour day.

## Pitfalls

- **`setSystemTime` to test SQL `now()`** → the database ignores it, the test passes for the wrong reason → back-date rows.
- **Expected values written with `+02:00`** → tests pass in winter, production breaks in summer → zone-aware or UTC literals per date.
- **`sleep(16 * 60_000)` or shorter timeouts "for tests"** → slow or untrue tests → assert the computed time.
- **Developers in Cairo, CI in UTC** → local-time bugs hidden on one side → run both zones.

## Related

`backend/data/time-zones.md` · `backend/reliability/clock-skew.md` · `quality/testability/unit-tests-pure-logic.md` · `quality/testability/flaky-tests.md` · `backend/workflows/scheduled-jobs.md`
