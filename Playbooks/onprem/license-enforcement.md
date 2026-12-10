# License enforcement without locking the client out

- **Situation:** "what happens when the license expires", "block users over the seat limit", "client set the clock back", "can they crack it", "kill switch if they don't pay".
- **Skip when:** the product is unlicensed; or a single custom build where the contract alone covers use.
- **Decision:** enforcement is a state machine computed from the signed license and a trusted clock, checked at boot, daily and when a licensed module is used. States run `Valid → Expiring → Grace → Expired`, and only a `Subscription` license moves through them: a `Perpetual` license (`ExpiresAt` null) is always `Valid` and never expires, and its `SupportUntil` only gates updates and support (`SUPPORT_EXPIRED` on newer bundles). A lapsed AMC keeps the product running with no updates. Degradation is read-only for licensed modules, and core login, export and backup always work. Data is never deleted or locked, existing users are never locked out, and there is no phone-home kill switch. The real enforcement is the contract, the audit clause and the client's need for our support and updates, not code that fights the client.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One licensed product, subscription expiry only, banner plus read-only after grace |
| Standard | Licensed modules and seats: state machine, module gate, seat limit on user creation, clock-rollback detection |
| Advanced | Concurrent-session licensing, or per-module metering sold by volume: ADR first (`architecture-decision` skill) |

## Rules

### Minimum — always, never cut

- Never delete, truncate, encrypt or hide data because of a license state. Never block `login`, export routes, `<product>ctl backup` or `restore`, or the license upload route itself.
- No network call to us for enforcement; no remote kill switch, remote disable or telemetry-gated feature (`onprem/air-gapped-offline.md`).
- State is computed per request, never stored or cached: `StateOf(License, TrustedNow().Now)` is a pure function of the verified `License` (parsed `Date` fields, `onprem/license-file-activation.md`) and the clock; no `IsExpired` column that can drift.
- Thresholds (defaults), `Left = ExpiresAt - Now`: `Left > 30 d` → `Valid`; `0 < Left ≤ 30 d` → `Expiring`; `-14 d < Left ≤ 0` → `Grace`; `Left ≤ -14 d` → `Expired`. A `Subscription` with null `ExpiresAt` is `Expired` (fail closed). `Perpetual` is always `Valid`; a passed `SupportUntil` never changes the state.
- Subscription `Expired`: licensed modules reject writes with `403 LICENSE_EXPIRED` (reads work); core data screens stay readable and exportable.
- State names are written exactly `Valid`, `Expiring`, `Grace`, `Expired` in the API, the UI and logs.
- No license at all (fresh install): core runs, licensed modules are off, and the install page shows the `InstanceId` and how to activate.

### Standard — adds

- Check points: at boot, once a day (`Timers` entry in the process manager, `devops/process-manager-systemd.md`), and in the module gate middleware reading `ActiveSnapshot`: the verified `License` plus the `ModuleStates`, refreshed on license install, on a module state change (`NOTIFY`) and at most every 60 s. Only the license state is never cached: the gate calls `StateOf(ActiveSnapshot.License, TrustedNow().Now)` on each request, and `TrustedNow` makes no database read.
- The gate is the single `RequireModule` owned by `onprem/module-system.md`; this file does not redefine it. Behaviour: not in the license → `403 MODULE_NOT_LICENSED`; licensed but disabled → `404 MODULE_NOT_ENABLED` (both before any expiry check); subscription `Expired` → reads pass, writes `403 LICENSE_EXPIRED`; login, export routes (an explicit allow-list, not an HTTP method) and backup always work. The module's own cron jobs skip writes the same way. The gate reads `ActiveSnapshot`.
- Banner copy by state: Expiring (days left, link to renewal request), Grace (days left before read-only), Expired (what still works). Shown to admins always, to other users only in Grace and Expired.
- Seat overuse (active named users above `Seats`, definition in `onprem/seats-usage-reporting.md`): warn admins at 90% and at 100%; at over 100% block only creating or reactivating users (`409 SEATS_EXCEEDED`); existing users keep working, the owner can deactivate someone to free a seat.
- Clock rollback: `MaxSeenAt` lives in memory, loaded from `SystemSettings` on every `ActiveSnapshot` refresh and only ever increasing there; it is persisted at most once a minute by one upsert that applies only when the stored value is lower, so concurrent writers or instances cannot move it back; an unparsable stored value counts as epoch 0 and is repaired by the next persist. If `Now < MaxSeenAt - 24h`, use `MaxSeenAt` as `Now` and show a "system clock is behind" banner; never block on it.
- Every state change writes one audit row and one log line (`state_changed`, from, to); the daily check does not log when nothing changed.
- `<product>ctl license status` prints state, days left, seats used, modules, `InstanceId`, and works with the app stopped.

### Advanced — adds

- Concurrent-session licensing counts live sessions, so it needs a decision on stuck sessions, idle timeout and what happens at the limit (queue or deny): record the ADR before building.
- Metered modules read a signed usage counter written by the app, shown in the usage page and sent in the usage report, never enforced in real time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Perpetual license, AMC lapsed, client keeps running | State stays `Valid`; modules keep full function; no updates (`SUPPORT_EXPIRED` on a newer bundle); nothing is read-only |
| Subscription expires Friday night, nobody renews | Grace Saturday to 14 days later: full function, red banner for admins; then read-only for licensed modules; core still works |
| Expired and a worker is mid-write | The write finishes its transaction; the next request gets `403 LICENSE_EXPIRED` |
| Admin deactivates users to get under `Seats` | New creation allowed again immediately after the count drops; the count query is live |
| Client sets the OS clock back a year | `MaxSeenAt` wins; banner says clock is behind; license state follows `MaxSeenAt` |
| Client edits the DB `SystemSettings.MaxSeenAt` | Possible; the audit row and signature chain remain; this is a contract matter, not a code arms race |
| Client patches the binary | Out of scope for code; signature checks stay, no obfuscation; the audit clause and support dependency apply |
| Clock jumps forward by mistake (NTP fault, +2 years) | `MaxSeenAt` ratchets up and strands the system in Expired; `ctl license reset-clock --confirm` (audited, needs the break-glass admin, `devops/break-glass-access.md`) |
| `MaxSeenAt` edited to garbage | Read as epoch 0, then overwritten by the next ratchet write; never `NaN`, never a crash |
| Data at 100×: 50,000 users, 300 req/s | The gate reads `ActiveSnapshot` and the in-memory `MaxSeenAt`, no per-request DB read; the ratchet persists at most once a minute; the seat count runs only on user creation and the daily check |
| Twice / in parallel: two users created at the last seat | Count and insert in one transaction under `pg_advisory_xact_lock`; one succeeds, the other gets `409 SEATS_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TLicenseState = "None" | "Valid" | "Expiring" | "Grace" | "Expired"

const DayMs = 86_400_000

export function StateOf(License: { Type: "Perpetual" | "Subscription"; ExpiresAt: Date | null } | null, Now: Date): TLicenseState {
  if (!License) return "None"
  if (License.Type === "Perpetual") return "Valid"
  if (!License.ExpiresAt) return "Expired"
  const Left = License.ExpiresAt.getTime() - Now.getTime()
  if (Left > 30 * DayMs) return "Valid"
  if (Left > 0) return "Expiring"
  if (Left > -14 * DayMs) return "Grace"
  return "Expired"
}

let MaxSeen = new Date(0)
let Persisted = new Date(0)

export const LoadMaxSeen = async () => {
  const [Row] = await AppDb.select().from(SystemSettings).where(eq(SystemSettings.Key, "License.MaxSeenAt"))
  const Parsed = new Date(Row?.Value ?? 0)
  MaxSeen = Number.isNaN(Parsed.getTime()) ? new Date(0) : Parsed
  Persisted = MaxSeen
}

const PersistMaxSeen = async (At: Date) => {
  const Iso = At.toISOString()
  try {
    await AppDb.insert(SystemSettings).values({ Key: "License.MaxSeenAt", Value: Iso }).onConflictDoUpdate({
      target: SystemSettings.Key,
      set: { Value: Iso },
      setWhere: sql`${SystemSettings.Value} !~ '^[0-9]{4}-.*Z$' or ${SystemSettings.Value} < excluded."Value"`,
    })
  } catch {
    Persisted = new Date(0)
  }
}

export function TrustedNow() {
  const Real = new Date()
  const Behind = Real.getTime() < MaxSeen.getTime() - DayMs
  const Now = Behind ? MaxSeen : Real
  if (Now.getTime() > MaxSeen.getTime()) MaxSeen = Now
  if (MaxSeen.getTime() - Persisted.getTime() > 60_000) {
    Persisted = MaxSeen
    void PersistMaxSeen(MaxSeen)
  }
  return { Now, ClockBehind: Behind }
}
```

`ActiveSnapshot` (owned by `onprem/module-system.md`) holds the verified `License` and the `ModuleStates`; it never holds the state. The `RequireModule` middleware that consumes it is in the same file. `MaxSeenAt` is an ISO UTC `Z` string, so the SQL string comparison orders correctly. `LoadMaxSeen` runs inside the snapshot refresh, so `ctl license reset-clock` (a direct update) takes effect within 60 s.

## Verify

- [ ] `[M]` A `Perpetual` license with `SupportUntil` 2 years ago is `Valid`, modules write normally, and a newer bundle fails `SUPPORT_EXPIRED`.
- [ ] `[M]` A `Subscription` with `ExpiresAt` 30 days ago: login, `GET /export`, `ctl backup` work; a licensed write returns `403 LICENSE_EXPIRED`.
- [ ] `[M]` `grep -rnE "fetch\(.*(license|vendor)" Src/` finds nothing; the app runs with outbound network blocked.
- [ ] `[S]` `ExpiresAt = now + 31 d` → `Valid`; `+ 30 d` → `Expiring`; `now` → `Grace`; `now - 14 d` → `Expired`; null `ExpiresAt` on a `Subscription` → `Expired`; a `Perpetual` → `Valid` (table test of `StateOf` with `Date` inputs).
- [ ] `[S]` Two parallel persists with different times leave the larger `MaxSeenAt`; a garbage stored value is replaced; 1,000 `TrustedNow` calls in a minute issue no SELECT and at most one upsert.
- [ ] `[S]` At 101% seats, creating a user returns `409 SEATS_EXCEEDED` while every existing user can still log in.
- [ ] `[S]` Setting the system clock back 2 days keeps the state and shows the clock banner.
- [ ] `[A]` The ADR for concurrent sessions names idle timeout and limit behaviour before any code lands.

## Pitfalls

- **Disabling login when the license expires** → the client can't even renew or export, support call at 2 am → login, export, backup, license upload always work.
- **Setting `ExpiresAt` = `SupportUntil` for a perpetual license** → modules go read-only when the AMC lapses, against the contract → `ExpiresAt` null; `SupportUntil` gates updates only.
- **A second `RequireModule` here** → two gates drift on codes and status → one in `onprem/module-system.md`.
- **Stored `IsExpired` flag** → stale after restore or clock change → compute from the signed `ExpiresAt`.
- **Phone-home check that disables on failure** → an internet outage or a client firewall stops a paying client, and air-gapped sites break → offline only.
- **Heavy obfuscation or anti-debug tricks** → build and support cost, breaks `bun build --compile` stack traces, still cracked → signature checks plus contract.
- **Blocking all users at seat overuse** → a payroll run fails on the 51st login → block only new user creation.
- **Rollback detection that blocks** → a real NTP fault becomes an outage → use `MaxSeenAt` as the clock and warn.

## Related

`onprem/license-file-activation.md` · `onprem/seats-usage-reporting.md` · `onprem/module-system.md` · `onprem/pricing-contracts-sla.md` · `onprem/air-gapped-offline.md` · `devops/break-glass-access.md` · `security/tamper-evident-audit.md`
