# Deprecating and removing an endpoint

- **Situation:** "we want to remove the old endpoint", retiring `/v1`, a partner still calls an API we replaced, announcing a sunset date, "who still uses this?", a mobile version that still calls the old route, brownouts before shutdown.
- **Skip when:** the only client is the web app deployed with the API in one release: expand, deploy, contract (`backend/api/versioning.md` Minimum). Choosing the versioning scheme and the `426` upgrade gate: `backend/api/versioning.md`.
- **Decision:** an endpoint is retired in dated steps: mark it deprecated in code (one middleware that sends `Deprecation` as an RFC 9745 date, `Sunset` as an RFC 8594 HTTP-date and a `Link` to the migration notes, and counts calls per client), tell the clients who actually called it, then after the sunset date answer `410 ENDPOINT_REMOVED` with the replacement for a grace period before deleting the route. Removal waits for zero usage or for the announced date, never for a guess. Windows, codes and table names are defaults when the project has none; a project already sending `Deprecation: true` keeps it until its next contract change. Usage counted per client and the tenant scope of usage reports are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A mobile app or one integration: headers, usage counts, `410` after sunset |
| Standard | Several partners: notices to callers from the usage table, OpenAPI `deprecated`, changelog |
| Advanced | Public API product: scheduled brownouts, per-key exemptions with expiry, contractual notice periods |

## Rules

### Minimum — always, never cut

- Deprecation is declared once per route with `Deprecated({ Since, Sunset, DocsUrl })`; no hand-set headers in handlers.
- Headers: `Deprecation: @<unix seconds>` (RFC 9745), `Sunset: <IMF-fixdate in GMT>` (RFC 8594), `Link: <DocsUrl>; rel="deprecation"`. Never a Cairo local time in a header.
- Every call is counted per client: `ApiKeyId` for keys, platform and app version for mobile, `anon` otherwise; counted in memory and flushed once a minute as one upsert, never an insert per request.
- The sunset date is at least the window: 6 months for partners, 3 months after the replacing app release for mobile (`backend/api/versioning.md`), unless the owner states another.
- After the sunset the route answers `410 ENDPOINT_REMOVED` with `Details: { Replacement, DocsUrl }` for 3 months, then the route is deleted and becomes `404`.
- A sunset date may move later, never earlier, except for a security fix.

### Standard — adds

- From the usage table, the admins of each tenant whose keys or apps called the route in the last 30 days are emailed at announcement, 30 days and 7 days before the sunset; tenants that never called it get nothing.
- The OpenAPI operation is marked `deprecated: true` with its sunset date, and the changelog lists it (`backend/api/openapi-docs.md`).
- A deprecated request field or query parameter is still accepted; its use is counted the same way (by the middleware of the route when the field is present).
- A deprecated response field keeps being sent until its version is retired; old mobile versions are pushed off with `MinVersion` before the sunset (`mobile/force-update.md`).
- Tenants see their own usage of deprecated routes (`GET /api-usage/deprecated`), filtered by their tenant only.

### Advanced — adds

- Brownouts: in the last 4 weeks, announced windows (10 minutes, then 1 hour) answer `410` as if removed, read from `SystemSettings` so they can be cancelled without a deploy.
- A paying client who cannot migrate in time gets a per-key exemption with its own expiry date, recorded and audited; everyone else gets the `410`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sunset passed; one partner key still makes 2,000 calls a day | That key gets `410 ENDPOINT_REMOVED` like everyone else unless the owner grants an exemption row with an expiry; the decision is recorded |
| Security fix forces removal before the announced date | `410` at once, an email explains the reason; the only case where the date moves earlier |
| Mobile build 3.2 still calls the route and cannot be updated in time | `App.MinVersion` raised before the sunset; users see the upgrade screen (`426`), not a broken screen (`410`) |
| Anonymous caller (no key, no app headers) | Counted under `anon`; no IP address stored for this purpose |
| App 3.2 used by tenants A and B | Two rows, one per tenant (the key includes `TenantId`, `NULLS NOT DISTINCT`); each tenant's admins are told about their own usage only |
| The flush insert fails (database restart) | The counts go back into the in-memory map and are retried next minute; a route never looks unused because a flush failed |
| `Sunset` written as `2027-06-30` or a Cairo time | Sent as `Wed, 30 Jun 2027 23:59:59 GMT`; the stored value is UTC |
| Attacker: tenant A calls `GET /api-usage/deprecated?TenantId=B` | The parameter is ignored; the report reads the caller's tenant only |
| Route deleted, then a forgotten cron job calls it | During the grace period `410` with the replacement; after it a plain `404` |
| Data at 100×: 5,000 calls/s on a deprecated route across 4 instances | One in-memory counter per (route, client, tenant, day) per instance; each instance flushes one upsert per minute in chunks of 1,000 rows; no write on the request path |
| Twice / parallel: two instances flush the same (route, client, tenant, day) at once | `ON CONFLICT … DO UPDATE SET "Count" = "Count" + excluded."Count"` adds both; no lost counts |
| Deprecating an enum value or error code instead of a route | Handled as a contract change: `backend/api/enum-status-evolution.md` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const DeprecatedUsage = pgTable("DeprecatedUsage", {
  Route: text("Route").notNull(),
  ClientKey: text("ClientKey").notNull(),
  Day: text("Day").notNull(),
  TenantId: uuid("TenantId"),
  Count: bigint("Count", { mode: "number" }).notNull(),
}, (T) => [unique("DeprecatedUsageKey").on(T.Route, T.ClientKey, T.Day, T.TenantId).nullsNotDistinct()])

const Pending = new Map<string, { Route: string; ClientKey: string; Day: string; TenantId: string | null; Count: number }>()

function ClientOf(c: Context<AppEnv>) {
  const Key = c.get("Principal")
  if (Key) return { ClientKey: `key:${Key.Id}`, TenantId: Key.TenantId }
  const Platform = c.req.header("X-App-Platform")
  const Version = c.req.header("X-App-Version") ?? ""
  if ((Platform === "ios" || Platform === "android") && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(Version)) {
    return { ClientKey: `app:${Platform}:${Version}`, TenantId: c.get("User")?.TenantId ?? null }
  }
  return { ClientKey: "anon", TenantId: null }
}

export const Deprecated = (P: { Since: string; Sunset: string; DocsUrl: string }) => createMiddleware<AppEnv>(async (c, Next) => {
  await Next()
  c.header("Deprecation", `@${Math.floor(Date.parse(P.Since) / 1000)}`)
  c.header("Sunset", new Date(P.Sunset).toUTCString())
  c.header("Link", `<${P.DocsUrl}>; rel="deprecation"`, { append: true })
  const { ClientKey, TenantId } = ClientOf(c)
  const Route = routePath(c, -1)
  const Day = new Date().toISOString().slice(0, 10)
  const MapKey = `${Route}|${ClientKey}|${Day}|${TenantId}`
  const Row = Pending.get(MapKey) ?? { Route, ClientKey, Day, TenantId, Count: 0 }
  Row.Count += 1
  Pending.set(MapKey, Row)
})

export const Removed = (P: { Replacement: string; DocsUrl: string }) => createMiddleware<AppEnv>(async () => {
  throw new AppError("ENDPOINT_REMOVED", 410, { Replacement: P.Replacement, DocsUrl: P.DocsUrl })
})

export async function FlushDeprecatedUsage() {
  if (Pending.size === 0) return
  const Rows = [...Pending.values()]
  Pending.clear()
  try {
    for (let I = 0; I < Rows.length; I += 1_000) {
      await db.insert(DeprecatedUsage).values(Rows.slice(I, I + 1_000)).onConflictDoUpdate({
        target: [DeprecatedUsage.Route, DeprecatedUsage.ClientKey, DeprecatedUsage.Day, DeprecatedUsage.TenantId],
        set: { Count: sql`${DeprecatedUsage.Count} + excluded."Count"` },
      })
    }
  } catch (Err) {
    for (const Row of Rows) {
      const MapKey = `${Row.Route}|${Row.ClientKey}|${Row.Day}|${Row.TenantId}`
      const Current = Pending.get(MapKey)
      if (Current) Current.Count += Row.Count
      else Pending.set(MapKey, Row)
    }
    throw Err
  }
}
```

`setInterval(FlushDeprecatedUsage, 60_000)` runs per instance and once more on shutdown (`quality/reliability/graceful-shutdown.md`). Routes read `OrdersV1.get("/export", Deprecated({ Since: "2026-12-01", Sunset: "2027-06-30T23:59:59Z", DocsUrl }), Handler)` and later `OrdersV1.all("/export", Removed({ Replacement: "/api/v2/exports", DocsUrl }))`. The app version is validated before it becomes a key, so a 2 KB header cannot create rows. The notice job groups `DeprecatedUsage` by `TenantId` for the last 30 days.

Other stacks: the same headers from a Laravel or Express middleware; Stripe-style date versions follow the same steps per version.

## Verify

- [ ] `[M]` A deprecated route returns `Deprecation: @…`, a GMT `Sunset` and `Link … rel="deprecation"`.
- [ ] `[M]` 1,000 calls in a test produce one usage row per client with `Count` 1,000 after a flush.
- [ ] `[M]` After the sunset the route returns 410 `ENDPOINT_REMOVED` with `Replacement`.
- [ ] `[S]` The notice job emails only tenants with usage in the last 30 days.
- [ ] `[A]` A brownout window set in `SystemSettings` returns 410 during the window and 200 after it.

## Pitfalls

- **Removing on the announced date without looking at usage** → a paying partner breaks silently → check the usage table first and contact callers.
- **Inserting a usage row per request** → write load on the hot path → in-memory counts, one upsert per minute.
- **`Deprecation: true` copied into a new API** → pre-RFC form that tools no longer parse → `@<unix seconds>`.

## Related

`backend/api/versioning.md` · `mobile/force-update.md` · `backend/auth/api-keys.md` · `backend/api/openapi-docs.md` · `quality/testability/contract-tests.md`
