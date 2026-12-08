# Operating the SystemSettings table

- **Situation:** building or fixing the `SystemSettings` machinery: the admin settings screen, "I changed the setting and one server still uses the old value", a secret visible in the admin API, restoring a setting's previous value, a bad value typed directly in SQL took the site down, a new key that has no row yet, settings out of sync after a restart.
- **Skip when:** deciding where a value belongs (env, `SystemSettings`, `TenantSettings`, dated rows, feature flag): `architecture/configuration-strategy.md`. The schema, encryption and registry shape: `Stacks/Database.md` §1. Rollouts: `domains/saas/feature-flags.md`.
- **Decision:** every process holds one immutable in-memory snapshot of all settings, built at boot from the table validated against the code registry and swapped whole on change; changes are written with their history row and `pg_notify` in one transaction, and every reload (notification, reconnect of the listener, 60-second safety timer) rebuilds and validates the full snapshot, keeping the previous one when the new one is invalid; secrets are write-only through the API. Timers and codes are defaults when the project has its own; validation before use, secrets never returned or logged, and the edit permission per key are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One server: boot load, registry validation, write-only secrets, history |
| Standard | Several processes (web, worker): `NOTIFY` reloads, reconnect reload, safety timer, edit conflicts |
| Advanced | Restore from history, settings change review, config drift report between environments |

## Rules

### Minimum — always, never cut

- Boot: insert missing registry keys with their defaults (`ON CONFLICT ("Key") DO NOTHING`), load all rows in one query, validate each against the registry; a required secret empty or a value invalid in production stops the boot with the key name (never the value).
- Reads come from the snapshot only (`GetSetting`, `GetSettings([...])` for related keys); no request or job queries the table (`quality/performance/round-trips.md`).
- The snapshot is replaced by assigning a new `Map`, never mutated key by key, so a reader never sees half a change.
- The settings API never returns a secret: it returns `IsSet` and at most the last 4 characters. Saving an empty secret field means "unchanged", clearing requires an explicit action.
- Each write checks the key's permission, validates with the registry schema (`400 VALIDATION_FAILED` with `Details`), and writes the setting and a `SystemSettingsHistory` row in one transaction; secret history records only that it changed.
- Keys not in the registry are rejected on write (`400`) and ignored on read.

### Standard — adds

- Writes end with `SELECT pg_notify('system_settings', <Key>)` inside the transaction (one channel name kit-wide, as `backend/reliability/kill-switches.md`); Postgres delivers it only after commit. The payload is the key, never the value (secrets, and the 8,000-byte payload limit).
- A notification triggers a full reload (one query), not a single-key patch, so ordering of notifications never matters.
- The listener's (re)connect callback also triggers a full reload: notifications sent while it was disconnected are lost, and the reload catches them. A 60-second timer reloads as the last safety net.
- A reload that fails validation keeps the previous snapshot, logs the key and alerts; a bad value never replaces a good one in a running process.
- Admin edits carry the `UpdatedAt` they loaded: `UPDATE … WHERE "Key" = $k AND date_trunc('milliseconds', "UpdatedAt") = $loaded::timestamptz`; no row → `409 EDIT_CONFLICT` with the current (non-secret) value. The `date_trunc` matters: Postgres stores microseconds and a JS `Date` keeps milliseconds, so a plain `=` never matches and every save would be a conflict (reproduced).
- Workers and the web process share the same loader; a job reads its settings once at start, like a request.

### Advanced — adds

- Restore: an admin picks a history row of a non-secret key; the restore is a normal write (validated, new history row, notify), never an edit of history.
- Settings changes that affect money or security (`Payments.*`, `Auth.*`) need a second admin's approval (`backend/workflows/approvals.md`).
- A drift report lists non-secret keys whose values differ between staging and production, for review before a release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin changes `Orders.MaxItemsPerOrder` from 50 to 80 | Setting and history written, notify on commit; web and worker processes reload within a second; the next checkout uses 80 |
| The worker's listener connection dropped for 2 minutes while a key changed | On reconnect the callback reloads everything; worst case the 60-second timer does; the old value is never kept forever |
| Someone runs `UPDATE "SystemSettings" SET "Value" = '"abc"' WHERE "Key" = 'Orders.MaxItemsPerOrder'` | Running processes reject the reload, keep the previous snapshot and alert with the key; a restart would refuse to boot naming the key until it is fixed |
| `GET /admin/settings` | Secrets come back as `{ IsSet: true, Last4: "x9Qa" }`; the response and the logs never hold the value |
| Admin submits the form with the secret field empty | Secret unchanged; no history row for it |
| A tenant admin calls the platform settings route | `403` (staff permission per key, `backend/auth/rbac.md`); the platform route is not reachable from tenant roles |
| Value `999999999` for a bounded key | `400 VALIDATION_FAILED`, `Details: [{ Field: "Orders.MaxItemsPerOrder", Code: "too_big", Params: { Max: 500 } }]`; nothing stored |
| Two admins edit the same key | The second gets `409 EDIT_CONFLICT` with the current value |
| Data at 100×: 20 web and 10 worker processes, 300 keys | One notification fans out to 30 listeners; each reloads 300 rows in one query (~ms); a burst of 50 edits coalesces into one reload per 200 ms window |
| Twice / parallel: the same save submitted twice | The second carries the old `UpdatedAt` → `409 EDIT_CONFLICT`, or writes the same value again with no effect beyond one history row |

## Example — Standard, Bun + postgres.js + Drizzle

```ts
let Snapshot: ReadonlyMap<string, unknown> = new Map()
let ReloadTimer: ReturnType<typeof setTimeout> | undefined

export async function ReloadSettings() {
  const Rows = await db.select({ Key: SystemSettings.Key, Value: SystemSettings.Value, SecretValue: SystemSettings.SecretValue, IsSecret: SystemSettings.IsSecret }).from(SystemSettings)
  const Next = new Map<string, unknown>()
  for (const Key of Object.keys(SETTINGS) as TSettingKey[]) {
    const Def = SETTINGS[Key]
    const Row = Rows.find((R) => R.Key === Key)
    const Raw = !Row ? Def.Default : Row.IsSecret ? (Row.SecretValue ? Decrypt(Row.SecretValue, SettingsKey) : "") : Row.Value
    const Parsed = Def.Schema.safeParse(Raw)
    if (!Parsed.success) throw new AppError("SETTING_INVALID", 500, { Key })
    Next.set(Key, Parsed.data)
  }
  Snapshot = Next
}

const ScheduleReload = () => {
  clearTimeout(ReloadTimer)
  ReloadTimer = setTimeout(() => ReloadSettings().catch((E) => Logger.error({ Code: E?.Code, Key: E?.Details?.Key }, "settings reload rejected")), 200)
}

export async function StartSettings() {
  await ReloadSettings()
  await Sql.listen("system_settings", ScheduleReload, ScheduleReload)
  setInterval(ScheduleReload, 60_000)
}

export const GetSetting = <K extends TSettingKey>(Key: K) => Snapshot.get(Key) as TSettingValue<K>
```

`StartSettings` lets the first `ReloadSettings` throw, so boot fails on an invalid value; later reloads only log and alert, keeping the old snapshot. `Sql` is the postgres.js client behind Drizzle; its `listen` keeps its own connection, re-listens after a drop and calls the third argument (`onlisten`) on the initial connect and every reconnect (postgres.js README; check your version). The 200 ms debounce coalesces bursts. The timers are process plumbing for the cache, not scheduled business work. `Rows.find` over a few hundred keys is fine; use a `Map` beyond that.

Other stacks: Redis pub/sub instead of `LISTEN` when Redis already exists (same full-reload rule); .NET `IOptionsMonitor` with a database provider; Laravel cache tags flushed on save.

## Verify

- [ ] `[M]` No query on `SystemSettings` during a request (query log).
- [ ] `[M]` The settings API response contains no secret value (test with a known secret).
- [ ] `[S]` Killing the listener connection and changing a key: the process has the new value within 60 s.
- [ ] `[S]` An invalid value written by SQL does not replace the running snapshot and raises an alert.
- [ ] `[A]` Restoring a previous value writes a new history row and reaches all processes.

## Pitfalls

- **Patching one key from the notification payload** → out-of-order or lost notifications leave stale keys → full reload.
- **No reload on listener reconnect** → one server keeps an old value until restart → reload in the (re)connect callback.
- **Returning secrets "masked" by the frontend** → the full value is in the network response → never send it.

## Related

`Stacks/Database.md` §1 · `architecture/configuration-strategy.md` · `quality/performance/round-trips.md` · `security/secrets.md` · `backend/data/audit-log.md`
