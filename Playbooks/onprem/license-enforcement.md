# License enforcement without locking the client out

- **Situation:** "what happens when the license expires", "block users over the seat limit", "client set the clock back", "can they crack it", "kill switch if they don't pay".
- **Skip when:** the product is unlicensed; or a single custom build where the contract alone covers use.
- **Decision:** enforcement is a state machine computed from the signed license and a trusted clock, checked at boot, daily and when a licensed module is used. States run `Valid → Expiring → Grace → Expired`; degradation is read-only for licensed modules, and core login, export and backup always work. Data is never deleted or locked, existing users are never locked out, and there is no phone-home kill switch. The real enforcement is the contract, the audit clause and the client's need for our support and updates, not code that fights the client.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One licensed product, expiry only, banner plus read-only after grace |
| Standard | Licensed modules and seats: state machine, module gate, seat limit on user creation, clock-rollback detection |
| Advanced | Concurrent-session licensing, or per-module metering sold by volume: ADR first (`architecture-decision` skill) |

## Rules

### Minimum — always, never cut

- Never delete, truncate, encrypt or hide data because of a license state. Never block `login`, `GET` exports, `<product>ctl backup` or `restore`, or the license upload route itself.
- No network call to us for enforcement; no remote kill switch, remote disable or telemetry-gated feature (`onprem/air-gapped-offline.md`).
- State is computed, not stored: `StateOf(License, Now)` is a pure function; no `IsExpired` column that can drift.
- Thresholds (defaults): `Expiring` from 30 days before `ExpiresAt`; `Grace` for 14 days after; then `Expired`.
- Expired: licensed modules reject writes with `403 LICENSE_EXPIRED` (reads work); core data screens stay readable and exportable.
- No license at all (fresh install): core runs, licensed modules are off, and the install page shows the `InstanceId` and how to activate.

### Standard — adds

- Check points: at boot, once a day (`Timers` entry in the process manager, `devops/process-manager-systemd.md`), and in the module gate middleware reading an in-memory snapshot refreshed on license install and at 00:05.
- The gate is one middleware per module: `RequireModule("inventory", { Write: true })`; write methods fail in `Expired`, reads pass; the module's own cron jobs skip writes the same way.
- Banner copy by state: Expiring (days left, link to renewal request), Grace (days left before read-only), Expired (what still works). Shown to admins always, to other users only in Grace and Expired.
- Seat overuse (active named users above `Seats`, definition in `onprem/seats-usage-reporting.md`): warn admins at 90% and at 100%; at over 100% block only creating or reactivating users (`409 SEATS_EXCEEDED`); existing users keep working, the owner can deactivate someone to free a seat.
- Clock rollback: store `MaxSeenAt` in `SystemSettings` (updated at boot, daily, and on every license check, only ever increasing). If `Now < MaxSeenAt - 24h`, use `MaxSeenAt` as `Now` and show a "system clock is behind" banner; never block on it.
- Every state change writes one audit row and one log line (`state_changed`, from, to); the daily check does not log when nothing changed.
- `<product>ctl license status` prints state, days left, seats used, modules, `InstanceId`, and works with the app stopped.

### Advanced — adds

- Concurrent-session licensing counts live sessions, so it needs a decision on stuck sessions, idle timeout and what happens at the limit (queue or deny): record the ADR before building.
- Metered modules read a signed usage counter written by the app, shown in the usage page and sent in the usage report, never enforced in real time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| License expires Friday night, nobody renews | Grace Saturday to 14 days later: full function, red banner for admins; then read-only for licensed modules; core still works |
| Expired and a worker is mid-write | The write finishes its transaction; the next request gets `403 LICENSE_EXPIRED` |
| Admin deactivates users to get under `Seats` | New creation allowed again immediately after the count drops; the count query is live |
| Client sets the OS clock back a year | `MaxSeenAt` wins; banner says clock is behind; license state follows `MaxSeenAt` |
| Client edits the DB `SystemSettings.MaxSeenAt` | Possible; the audit row and signature chain remain; this is a contract matter, not a code arms race |
| Client patches the binary | Out of scope for code; signature checks stay, no obfuscation; the audit clause and support dependency apply |
| Clock jumps forward by mistake (NTP fault, +2 years) | `MaxSeenAt` ratchets up and strands the system in Expired; `ctl license reset-clock --confirm` (audited, needs the break-glass admin, `devops/break-glass-access.md`) |
| Data at 100×: 50,000 users, 300 req/s | The gate reads an in-memory state, zero DB calls per request; the seat count runs only on user creation and the daily check |
| Twice / in parallel: two users created at the last seat | Count and insert in one transaction under `pg_advisory_xact_lock`; one succeeds, the other gets `409 SEATS_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TLicenseState = "None" | "Valid" | "Expiring" | "Grace" | "Expired"

const DayMs = 86_400_000

export function StateOf(License: { ExpiresAt: Date } | null, Now: Date): TLicenseState {
  if (!License) return "None"
  const Left = License.ExpiresAt.getTime() - Now.getTime()
  if (Left > 30 * DayMs) return "Valid"
  if (Left > 0) return "Expiring"
  if (Left > -14 * DayMs) return "Grace"
  return "Expired"
}

export async function TrustedNow(Tx = db) {
  const [Row] = await Tx.select().from(SystemSettings).where(eq(SystemSettings.Key, "License.MaxSeenAt"))
  const Max = Row ? new Date(String(Row.Value)) : new Date(0)
  const Real = new Date()
  const Now = Real.getTime() < Max.getTime() - DayMs ? Max : Real
  if (Now.getTime() > Max.getTime()) {
    await Tx.insert(SystemSettings).values({ Key: "License.MaxSeenAt", Value: Now.toISOString() })
      .onConflictDoUpdate({ target: SystemSettings.Key, set: { Value: Now.toISOString() } })
  }
  return { Now, ClockBehind: Now !== Real && Real.getTime() < Max.getTime() - DayMs }
}

export const RequireModule = (Name: string, Opts: { Write: boolean }) => createMiddleware(async (C, Next) => {
  const Snap = LicenseSnapshot()
  if (!Snap.License?.Modules.includes(Name)) throw new AppError("MODULE_NOT_LICENSED", 403)
  if (Opts.Write && Snap.State === "Expired") throw new AppError("LICENSE_EXPIRED", 403)
  await Next()
})
```

`LicenseSnapshot()` returns the cached `{ License, State }`; the cache refreshes on install and at 00:05, and only `TrustedNow` is called from the refresher.

## Verify

- [ ] `[M]` With `ExpiresAt` 30 days ago: login, `GET /export`, `ctl backup` work; a licensed write returns `403 LICENSE_EXPIRED`.
- [ ] `[M]` `grep -rnE "fetch\(.*(license|vendor)" Src/` finds nothing; the app runs with outbound network blocked.
- [ ] `[S]` Day -31, -29, +1, +15 give `Valid`, `Expiring`, `Grace`, `Expired` (table test of `StateOf`).
- [ ] `[S]` At 101% seats, creating a user returns `409 SEATS_EXCEEDED` while every existing user can still log in.
- [ ] `[S]` Setting the system clock back 2 days keeps the state and shows the clock banner.
- [ ] `[A]` The ADR for concurrent sessions names idle timeout and limit behaviour before any code lands.

## Pitfalls

- **Disabling login when the license expires** → the client can't even renew or export, support call at 2 am → login, export, backup, license upload always work.
- **Stored `IsExpired` flag** → stale after restore or clock change → compute from the signed `ExpiresAt`.
- **Phone-home check that disables on failure** → an internet outage or a client firewall stops a paying client, and air-gapped sites break → offline only.
- **Heavy obfuscation or anti-debug tricks** → build and support cost, breaks `bun build --compile` stack traces, still cracked → signature checks plus contract.
- **Blocking all users at seat overuse** → a payroll run fails on the 51st login → block only new user creation.
- **Rollback detection that blocks** → a real NTP fault becomes an outage → use `MaxSeenAt` as the clock and warn.

## Related

`onprem/license-file-activation.md` · `onprem/seats-usage-reporting.md` · `onprem/module-system.md` · `onprem/pricing-contracts-sla.md` · `onprem/air-gapped-offline.md` · `devops/break-glass-access.md` · `security/tamper-evident-audit.md`
