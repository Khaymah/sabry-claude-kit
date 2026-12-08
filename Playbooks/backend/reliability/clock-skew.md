# Clock skew between machines

- **Situation:** two servers disagree on the time, "the link says expired right after we sent it", tokens rejected as "not yet valid", a lease or reservation expiring early on one server, a phone with the wrong date sending records from 2030, an employee moving the phone clock back to clock in on time, durations coming out negative, rows ordered wrongly by `CreatedAt`.
- **Skip when:** one process on one machine and no client-supplied times. Time zones, "today" and Cairo DST are a different problem: `backend/data/time-zones.md` (an instant stored in UTC is unaffected by zone or DST changes).
- **Decision:** every comparison between times written or read by different machines uses one clock, the database's (`now()` in short transactions, `clock_timestamp()` inside long ones); durations and timeouts use the monotonic clock (`performance.now()`); every timestamp that arrives from another system is checked with a stated tolerance; a client device's time is stored as data (`ClientTime`) next to the server's `ReceivedAt` and never decides a deadline. Tolerances are defaults when the project has none; the owner's stated grace periods and the project's existing values win. Server time for deadlines and NTP on every host are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server: NTP, database clock for expiry and leases, server time for deadlines |
| Standard | Several instances, mobile or offline clients, signed links and tokens across systems: skew checks, tolerances, `ClientTime` |
| Advanced | Attendance or anti-fraud features relying on time, many hosts: offset alerts per host, device-offset tracking |

## Rules

### Minimum — always, never cut

- Every host runs NTP (`systemd-timesyncd` or `chrony`) with the clock in UTC (`devops/vps-setup.md`); `timedatectl` shows `System clock synchronized: yes`.
- Expiry, leases, rate windows, reservations and "is it still valid" checks compare with the database clock (`WHERE "ExpiresAt" > now()`), and the values they compare were written by the database clock too; never `Date.now()` on server A against a value server B wrote from its own clock.
- Deadlines (offer ends, late submission, attendance check-in, OTP expiry) are judged by server receive time; a time sent by the client is stored as `ClientTime` and shown, never trusted.
- Durations, timeouts and backoff use `performance.now()`; a wall-clock difference goes negative or jumps when NTP steps the clock.
- Order events by a sequence or identity column, not by timestamps from different machines; UUIDv7 ids generated on several servers are only roughly time-ordered.

### Standard — adds

- Tolerances, written next to the check: JWT `clockTolerance: 30` (`security/jwt-pitfalls.md`); signed webhook timestamps 5 minutes old to 1 minute ahead (`security/incoming-webhook-verification.md`); TOTP ±1 step, never wider (`backend/auth/two-factor-totp.md`).
- At startup and in `/ready`, the app compares its clock with `SELECT clock_timestamp()`: more than 2 s apart logs a warning and a metric; more than 30 s fails readiness, so a host with a broken clock takes no traffic (`quality/observability/health-checks.md`).
- Offline or mobile clients send each record's `ClientTime` (`ClientCreatedAt` in `mobile/offline-sync.md`) plus `ClientNow`, the device clock at the moment of the sync request; the server computes the device offset itself (`ClientNow − now()`), never accepts an offset from the body, and writes `ReceivedAt = now()`.
- Presigned storage URLs are signed with the server clock; S3-compatible stores reject requests whose signing time is more than 15 minutes off (`RequestTimeTooSkewed`), so a skewed host breaks uploads before it breaks anything else (`backend/files/signed-urls-storage.md`).

### Advanced — adds

- Host offset alerts from `node_exporter` (`node_timex_offset_seconds` above 0.5 s, `node_timex_sync_status` = 0) per host (`devops/monitoring-logs.md`).
- Time-sensitive client records (attendance, delivery proof) flag a gap between corrected `ClientTime` and `ReceivedAt` beyond 5 minutes for review, without rejecting offline records that sync late.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server A is 90 s ahead of server B; A writes a reservation, B checks it | Both `ExpiresAt` and the check come from the database's `now()`; the reservation lasts exactly its 10 minutes on every server |
| NTP steps the clock back 2 s during a request | Duration from `performance.now()` stays correct; a timeout computed from `Date.now()` would have fired late or gone negative |
| Mobile device clock set to 2030 sends a record | Stored with `ClientTime = 2030-…` and `ReceivedAt = now()`; lists and reports use `ReceivedAt` (or the corrected time); a `ClientTime` more than 24 h ahead is flagged |
| Attacker: an employee sets the phone back 20 minutes to check in "on time" | Online: `ClientNow` is 20 minutes behind too, so the corrected time equals receipt and `ReceivedAt` decides. Offline, with the clock moved back only for the check-in: the corrected time sits 20 minutes before receipt and is flagged (gap over 5 minutes); the device clock never decides lateness |
| Attacker: client sends `SubmittedAt` one second before an offer closed | Ignored for the decision; server receive time after the close → `409 OFFER_EXPIRED`, unless the owner stated a grace period |
| JWT issued by an auth server 20 s ahead of the API server | Accepted within `clockTolerance: 30`; 3 minutes ahead → rejected and the readiness skew metric points at the host |
| Signed webhook timestamp 70 s in the future | `401` (outside the 1-minute future tolerance); repeated cases alert that our clock may be behind |
| Cairo DST change at midnight | Not skew: instants are UTC and unaffected; local display follows `backend/data/time-zones.md` |
| Data at 100×: 20 instances, 50,000 events/s | Ordering by an identity column costs nothing extra; the skew check is one query per instance per readiness probe |
| Twice / parallel: two instances extend the same reservation at once | Both run `SET "ExpiresAt" = now() + interval '10 minutes'` with a conditional `WHERE`; the result is set by the database clock, never moved into the past by a slow host |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClockSkewMs() {
  const Before = Date.now()
  const [Row] = await db.execute<{ Db: string }>(sql`SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS "Db"`)
  const After = Date.now()
  return Number(Row.Db) - (Before + After) / 2
}

Health.get("/ready", async (c) => {
  const Skew = Math.abs(await ClockSkewMs())
  Metrics.ClockSkewMs.set(Skew)
  if (Skew > 30_000) return c.json({ Ready: false, Reason: "CLOCK_SKEW" }, 503)
  if (Skew > 2_000) Logger.warn({ Skew }, "clock skew against database")
  return c.json({ Ready: true })
})

export async function RecordCheckIn(TenantId: string, EmployeeId: string, Body: { ClientTime: string; ClientNow: string }) {
  const Corrected = sql`(${Body.ClientTime}::timestamptz - (${Body.ClientNow}::timestamptz - now()))`
  const [Row] = await db.insert(CheckIns).values({
    TenantId, EmployeeId, ClientTime: new Date(Body.ClientTime), CorrectedTime: Corrected, ReceivedAt: sql`now()`,
    Flagged: sql`abs(extract(epoch from (now() - ${Corrected}))) > 300`,
  }).returning({ Id: CheckIns.Id, ReceivedAt: CheckIns.ReceivedAt })
  return Row
}
```

`Body` is validated at the edge (both ISO instants with an offset, `ClientTime` at most 7 days before `ClientNow` and not after it; a phone set to 2030 still passes, the offset absorbs it) → otherwise `400 VALIDATION_FAILED`. The strings go to SQL as `::timestamptz` parameters, never as JS `Date` objects inside `sql` (the postgres driver rejects those). An online check-in that arrives within seconds is judged by `ReceivedAt`; an offline one synced later keeps its corrected time and the flag for a manager's review. The midpoint of the two `Date.now()` calls removes most of the query's round-trip from the skew estimate.

Other stacks: `chronyc tracking` shows the host offset; Java/.NET use `System.nanoTime` / `Stopwatch` for durations.

## Verify

- [ ] `[M]` `timedatectl` on every host: `System clock synchronized: yes`, `Time zone: UTC`.
- [ ] `[M]` `grep -rn "Date.now()" src/` shows no expiry or lease comparison against a stored timestamp; durations use `performance.now()`.
- [ ] `[S]` With a fake clock offset of 60 s injected in the app, `/ready` reports the skew and reservations still expire on time.
- [ ] `[S]` A check-in recorded offline 20 minutes before its sync is flagged; one sent live from a phone set 20 minutes back is not, and carries the receipt time.
- [ ] `[A]` Stopping time sync on a test host raises the offset alert.

## Pitfalls

- **`ExpiresAt` written from `new Date()` on one server, checked with `now()` in SQL** → expiry off by the skew → one clock for both.
- **Trusting `CreatedAt` from the device** → back-dated records, wrong reports → `ClientTime` stored, server time decides.
- **Widening every tolerance to "fix" a broken host** → replay windows open for attackers → fix NTP, keep tolerances tight.

## Related

`backend/data/time-zones.md` · `backend/reliability/distributed-locks.md` · `security/jwt-pitfalls.md` · `security/incoming-webhook-verification.md` · `mobile/offline-sync.md` · `devops/vps-setup.md`
