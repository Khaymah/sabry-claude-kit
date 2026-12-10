# Seats and usage reporting

- **Situation:** "how do we count users for the license", "annual true-up", "client has more users than they paid for", "usage report from an air-gapped site", "per-user pricing on-prem".
- **Skip when:** the license is flat-fee with no user limit; the client is on our SaaS where usage is in our database.
- **Decision:** a seat is a named user with `IsActive = true` and a login in the last 30 days; deactivated users and users never logged in do not count. The app counts seats with one query, shows them on an in-app usage page, and generates a signed JSON usage report the client sends back once a year (or on request) for the true-up. Overage is priced per seat in the contract; the audit clause gives us the right to verify. Enforcement of the limit is in `onprem/license-enforcement.md`.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A seat limit in the license and a count shown to the admin |
| Standard | Annual true-up: usage page, signed offline report, overage price and audit clause in the contract |
| Advanced | Concurrent-session licensing or metered modules, only with an ADR |

## Rules

### Minimum — always, never cut

- A seat is a person, not a login: shared accounts are forbidden by the contract; service accounts and API keys are not seats, and the admin break-glass account is not a seat.
- The count is `Users` with `IsActive = true AND LastLoginAt >= now() - interval '30 days'`; a user created today and not yet logged in counts for 7 days (`CreatedAt` window) so a new hire can't bypass the limit.
- The count is computed, never stored as a mutable counter; the same function feeds the limit check, the usage page and the report.
- The usage page and report never include passwords, emails or names: user counts and anonymised ids only (`security/log-scrubbing-pii.md`).

### Standard — adds

- The usage page (admin only) shows: seats used, seats licensed, peak in the last 12 months, per-module active users, license state and dates, and a "Download usage report" button.
- `UsageSnapshots (Id, Day, ActiveSeats, ModuleCounts, CreatedAt)` unique on `Day`; written daily by the same job as the license check; the peak and the 12-month chart read from it, not from live scans.
- The report is JSON: `{ Payload, Signature, KeyId }` where `Payload` is base64 of `{ InstanceId, LicenseId, PeriodFrom, PeriodTo, PeakSeats, EndSeats, Modules[], Daily[] }`; signed by an instance key generated at install (Ed25519, private part encrypted in `SystemSettings`, public part registered in the `Licenses` ledger at issue time).
- The client sends it by email or portal upload; we verify the signature offline with `licensectl verify-report`, store it next to the ledger, and compute the overage from `PeakSeats`.
- Contract terms (put in `onprem/pricing-contracts-sla.md`): seat definition above, overage per seat per year (default: list price pro-rated from the first day over the limit, with a 5% grace band), true-up date, audit right once a year with 14 days' notice, on-site or screen-share, covering only licensing data.
- Seat overuse never disables anything on its own; it triggers a commercial conversation and a new license with more `Seats`.
- Report generation is a read-only job: `<product>ctl usage-report --from --to > report.json`, also available in the UI.

### Advanced — adds

- Concurrent-session licensing requires an ADR (idle timeout, stuck sessions after a crash, queue or deny at the limit, how it reads in the report); default is still named users.
- Metered modules (documents processed, messages sent) add a signed monthly counter to the report; the contract names the unit and the overage.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Employee leaves and is deactivated | Stops counting immediately; peak still shows the earlier count |
| User logs in once a year | Counts only in the 30 days after that login |
| Admin reactivates 20 users at once | Creation or reactivation checks count + 20 against `Seats`; if above, `409 SEATS_EXCEEDED` with the number of free seats |
| Client edits the DB to backdate `LastLoginAt` | Possible; `UsageSnapshots` daily rows and login audit rows disagree and the audit right covers it |
| Client never sends the report | Reminder banner to admins 30 days before the true-up date; renewal needs the report; no feature is disabled |
| Report generated twice for the same period | Same `Payload` bytes (deterministic order, no timestamps inside the period data except `GeneratedAt`); we dedupe by `LicenseId` + period |
| Data at 100×: 200,000 users, 3 years of logins | Count uses an index on `(IsActive, LastLoginAt)`; the daily snapshot makes the report O(365) rows, no scan of the login table |
| Twice / in parallel: two admins create the last seat at once | Count and insert under `pg_advisory_xact_lock(hashtext('Seats'))`; the second gets `409 SEATS_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CountSeats(Tx = db) {
  const [Row] = await Tx.select({ N: sql<number>`count(*)::int` }).from(Users).where(and(
    eq(Users.IsActive, true),
    eq(Users.IsServiceAccount, false),
    sql`coalesce(${Users.LastLoginAt}, ${Users.CreatedAt} + interval '-23 days') >= now() - interval '30 days'`,
  ))
  return Row.N
}

export async function CreateUserWithSeat(Input: TNewUser) {
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`select pg_advisory_xact_lock(hashtext('Seats'))`)
    const { License } = LicenseSnapshot()
    const Used = await CountSeats(Tx)
    if (License && Used + 1 > License.Seats) throw new AppError("SEATS_EXCEEDED", 409, [{ Field: "Seats", Code: "limit", Free: Math.max(0, License.Seats - Used) }])
    const [Row] = await Tx.insert(Users).values(Input).returning()
    return Row
  })
}

export async function BuildUsageReport(From: Date, To: Date) {
  const Daily = await db.select().from(UsageSnapshots).where(and(gte(UsageSnapshots.Day, From), lte(UsageSnapshots.Day, To))).orderBy(UsageSnapshots.Day)
  const Body = { InstanceId: await GetInstanceId(), LicenseId: LicenseSnapshot().License?.LicenseId, PeriodFrom: From.toISOString(), PeriodTo: To.toISOString(), PeakSeats: Math.max(0, ...Daily.map((D) => D.ActiveSeats)), EndSeats: Daily.at(-1)?.ActiveSeats ?? 0, Daily: Daily.map((D) => ({ Day: D.Day, Seats: D.ActiveSeats })) }
  const Payload = Buffer.from(JSON.stringify(Body)).toString("base64")
  return { Payload, Signature: SignWithInstanceKey(Payload), KeyId: "instance-v1" }
}
```

The `coalesce` gives a never-logged-in user a 7-day window (created 23 days ago counts as the edge of the 30-day window). Other stacks: the same count as one SQL statement in any ORM.

## Verify

- [ ] `[M]` A deactivated user, a service account and the break-glass admin are not counted; an active user logged in 31 days ago is not counted.
- [ ] `[M]` The report JSON contains no email, name or password hash (`grep -E "@|Hash" report.json` finds nothing).
- [ ] `[S]` Two parallel `CreateUserWithSeat` at `Seats - 1` used: one `201`, one `409 SEATS_EXCEEDED`.
- [ ] `[S]` `licensectl verify-report` rejects a report with one changed byte and accepts the original.
- [ ] `[S]` `UsageSnapshots` has one row per day after the daily job ran twice in a day.
- [ ] `[A]` The concurrent-session ADR exists and states idle timeout and behaviour at the limit.

## Pitfalls

- **Counting created users** → leavers and test accounts inflate the bill, client disputes → active named users with a recent login.
- **Counting at request time with a live scan of logins** → slow at 200,000 users → index plus daily snapshot.
- **Check-then-insert without a lock** → two admins exceed the limit together → advisory lock around count and insert.
- **Report with user names for "transparency"** → personal data leaves the client's network → counts only.
- **Auto-disabling features on overage** → a commercial issue becomes an outage → warn, ask, re-license.

## Related

`onprem/license-enforcement.md` · `onprem/license-file-activation.md` · `onprem/pricing-contracts-sla.md` · `onprem/air-gapped-offline.md` · `security/log-scrubbing-pii.md` · `security/personal-data.md` · `architecture/tenant-isolation-tiers.md`
