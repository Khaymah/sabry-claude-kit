# Operational kill switches

- **Situation:** "stop sending SMS now, the provider is charging double", a payment gateway returning errors during an incident, a bug sending duplicate emails, pause a job queue without a deploy, close signups during an attack, "turn off the WhatsApp integration until they fix it", a switch nobody remembered to turn back on.
- **Skip when:** turning a product feature on or off per tenant, rollouts and plan features: `domains/saas/feature-flags.md` (its `KillSwitch` column hides a feature). Suspending one tenant: `domains/saas/admin-console.md`. Whole-site downtime: `backend/reliability/maintenance-mode.md`.
- **Decision:** every risky side effect (each provider adapter, each outbound queue, signup, outgoing webhooks) has a named switch stored in `SystemSettings` (`Kill.<Area>` with `On`, `Reason`, `By`, `At`) and checked on the server at the point of the effect; every instance applies a change within seconds (`NOTIFY` plus a 5-second refresh), keeps the last known value if the store cannot be read, and pausing defers work (queues stop being consumed, requests get `503 FEATURE_PAUSED` with `Retry-After`) instead of dropping or failing it. Names, codes and timings are defaults when the project has none; the project's flag service wins where it already does this. Server-side checks, staff-only audited changes and no lost work are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app with a paid provider (SMS, email, payment) |
| Standard | Several integrations and queues, incidents handled by more than one person |
| Advanced | Partial switches (per tenant, per percentage), automatic trip on error rate |

## Rules

### Minimum — always, never cut

- The check sits where the effect happens: the SMS adapter checks `Kill.Sms` before every send, whatever code path called it; a switch only in the UI or one route leaves the jobs sending.
- Keys are constants in code (`TKillKey`) that pass the `SystemSettings` key check (`Kill.Sms`, `Kill.Payments.Paymob`: dot-separated, PascalCase); an unknown key is a type error, and every key exists as a row created by a migration with `On = false`.
- Changes are made by staff with `System.KillSwitch` permission only, require a `Reason`, and write an audit row (`backend/data/audit-log.md`); tenants never see or change platform switches.
- A paused queue keeps its jobs: the queue is paused (pg-boss `pauseQueue`), fetches return nothing, and `resumeQueue` continues from where it was; a paused request path answers `503 FEATURE_PAUSED` with `Retry-After` (or a stated fallback such as "pay by another method"); nothing is marked failed or deleted because of a switch.
- Incoming webhooks keep being verified and recorded while their processing is paused (`backend/reliability/inbox-exactly-once-consumers.md`); never answer a provider `200` without recording the event.

### Standard — adds

- Every instance caches the switches and reloads on `NOTIFY system_settings` sent in the changing transaction, plus a 5-second refresh in case a notification is missed; a failed reload keeps the last values and logs.
- Each switch states what it pauses and its fallback in its row description, visible on the admin screen next to the toggle and the time it has been on.
- A switch on for more than 24 hours raises a daily reminder to its owner; `Until` may set an automatic end for non-security switches only.
- Status page and support see which switches are on (`quality/observability/alerting.md`).
- Every switch is exercised in staging once per release cycle: on → effect stops, off → queued work drains.

### Advanced — adds

- Scoped switches for one runaway tenant: the switch's value carries `Tenants: [<TenantId>…]`, checked at the adapter after the global flag; a job blocked by a scoped switch re-schedules itself 5 minutes later instead of failing.
- A circuit breaker (`quality/reliability/timeouts-retries.md`) may trip a switch automatically on error rate; only a person turns it back off.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Kill.Sms` turned on while 40,000 campaign SMS are queued | The first instance to reload (~1 s after `NOTIFY`, 5 s at most) pauses the SMS queues for all; jobs stay queued; turning it off resumes them, none lost or sent twice |
| An OTP requested while `Kill.Sms` is on | The OTP route answers `503 FEATURE_PAUSED` with `Retry-After: 300`, or offers the email channel when the project has one; the stale OTP job never sends later (`NotAfter`, `backend/reliability/job-priorities.md`) |
| Switch flipped during an in-flight provider call | The call completes and is recorded; the next call is blocked |
| Database unreachable when an instance reloads | Last known values stay; an instance starting with no values is not ready (`/ready` fails), so it takes no traffic with switches unknown |
| A tenant user calls `PATCH /admin/system-settings/Kill.Sms` | `404` for anyone without the staff permission; the route is not part of the tenant API |
| `Kill.Payments.Paymob` on during checkout | Checkout shows other enabled methods; with none left, `503 FEATURE_PAUSED`; payment webhooks for earlier payments are still recorded and processed after resume |
| A switch left on for 9 days after an incident | Daily reminder to the owner from day 2; the admin screen shows "on for 9 days" |
| Data at 100×: 20 instances, 50 switches, checked on every send at 2,000 sends/s | In-memory lookup per check; one reload query of 50 rows per instance per 5 s; no query per send |
| Twice / parallel: two staff flip the same switch at once | The save is conditional on the `UpdatedAt` each operator loaded: the second gets `409 EDIT_CONFLICT` with the current state; both attempts audited |

## Example — Standard, Bun + Hono + pg-boss

```ts
const Kills = new Map<TKillKey, TKillValue>()
let Reloading = Promise.resolve()

async function ReloadKills() {
  const Rows = await db.select({ Key: SystemSettings.Key, Value: SystemSettings.Value }).from(SystemSettings).where(like(SystemSettings.Key, "Kill.%"))
  for (const R of Rows) Kills.set(R.Key as TKillKey, KillValue.parse(R.Value))
  await ApplyQueueKills()
}

const Reload = () => (Reloading = Reloading.then(ReloadKills).catch((Err) => Logger.error({ Code: PgCode(Err) ?? (Err as Error).name }, "kill switch reload failed")))

export const IsKilled = (Key: TKillKey, TenantId?: string) => {
  const V = Kills.get(Key)
  return V?.On === true || (TenantId !== undefined && V?.Tenants?.includes(TenantId) === true)
}

export async function StartKillSwitches() {
  await ReloadKills()
  await PgClient.listen("system_settings", () => void Reload())
  setInterval(() => void Reload(), 5_000)
}

const QueueKills: [string, TKillKey][] = [["Bulk.Campaign.Sms", "Kill.Sms"], ["Critical.Sms.Otp", "Kill.Sms"]]
const Applied = new Map<string, boolean>()

async function ApplyQueueKills() {
  for (const [Queue, Key] of QueueKills) {
    const Paused = IsKilled(Key)
    if (Applied.get(Queue) === Paused) continue
    await (Paused ? Boss.pauseQueue(Queue) : Boss.resumeQueue(Queue))
    Applied.set(Queue, Paused)
  }
}

export const NotKilled = (Key: TKillKey) => createMiddleware<AppEnv>(async (c, Next) => {
  if (IsKilled(Key, c.get("User")?.TenantId)) {
    c.header("Retry-After", "300")
    throw new AppError("FEATURE_PAUSED", 503)
  }
  await Next()
})

export async function SendSms(TenantId: string, To: string, Body: string, IdempotencyKey: string) {
  if (IsKilled("Kill.Sms", TenantId)) throw new AppError("FEATURE_PAUSED", 503)
  return SmsProvider.Send({ To, Body, IdempotencyKey })
}
```

The admin update writes the row (conditional on the `UpdatedAt` the operator loaded), the audit row and `SELECT pg_notify('system_settings', ${Key})` in one transaction, so instances reload only after commit. `PgClient` is the raw `postgres` client under Drizzle (`listen` needs a dedicated connection, which postgres.js opens itself). Reloads run one at a time (`Reloading` chain), so a `NOTIFY` and the timer never apply the same change twice. `pauseQueue` / `resumeQueue` store the paused state on the pg-boss queue row and every instance's next fetch reads it (checked against pg-boss 12.40.1; check your version has them). The adapter check is the last line of defence for any path that bypassed the queue gate.

Other stacks: Unleash or LaunchDarkly "kill switch" flags read server-side, with the same rule that pausing defers work; Laravel `Queue::pause` (where the queue driver supports it) plus a config row.

## Verify

- [ ] `[M]` With `Kill.Sms` on, calling the SMS adapter from a job, a route and a script sends nothing.
- [ ] `[M]` Turning a queue's switch on then off leaves the queued job count unchanged and then drains it; no job failed.
- [ ] `[S]` A switch change reaches every instance within 5 s with `NOTIFY` blocked.
- [ ] `[S]` Every switch change has an audit row with who, when and the reason.
- [ ] `[A]` The breaker trips `Kill.Sms` at the configured error rate and does not clear it by itself.

## Pitfalls

- **Switch checked in the controller only** → background jobs keep sending → check in the adapter and the queue gate.
- **Pause implemented as failing the jobs** → retries exhausted, work in the dead-letter table → stop consuming.
- **Switch defaults to "off" when the settings read fails** → an incident restarts sending exactly when the database is struggling → keep the last known value.

## Related

`domains/saas/feature-flags.md` · `backend/reliability/maintenance-mode.md` · `quality/reliability/timeouts-retries.md` · `backend/reliability/outbound-calls.md` · `backend/data/audit-log.md` · `domains/saas/admin-console.md`
