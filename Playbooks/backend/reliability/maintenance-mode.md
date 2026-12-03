# Maintenance mode

- **Situation:** "put the site in maintenance while we upgrade the database", a migration that cannot run online, fixing corrupted data with nobody writing, a read-only window during a move to a new server, "users saw a Nginx 502 page during the upgrade", Google dropping pages after downtime, the mobile app crashing on an HTML error page.
- **Skip when:** ordinary releases: blue/green deploys need no downtime (`devops/deploy-zero-downtime.md`). Pausing one integration or queue: `backend/reliability/kill-switches.md`.
- **Decision:** maintenance is a `SystemSettings` row (`Maintenance.Mode` = `{ Mode: Off | ReadOnly | Full, Message, EndsAt }`) enforced by one server middleware: `ReadOnly` refuses unsafe methods, `Full` refuses everything, both with `503 MAINTENANCE` and `Retry-After`, while health checks, incoming webhooks and staff stay allowed; when the app itself is down, Nginx serves a static maintenance page with status `503` (never `200`, never a bare `502`), JSON for `/api`. Names and timings are defaults when the project has none; the owner's announced window and the project's existing banner win. `503` with `Retry-After`, webhooks still recorded or retried by the provider, and enforcement on the server are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production app that will ever upgrade its database: Nginx `503` page and the middleware |
| Standard | Real users and mobile clients: read-only mode, announcements, paused workers, staff bypass |
| Advanced | Money or regulated data during repairs: read-only enforced by the database role, rehearsed runbook with timings |

## Rules

### Minimum — always, never cut

- Every maintenance response is `503` with `Retry-After` (seconds to `EndsAt`, at least 60) and the API error shape (`MAINTENANCE`, message in the user's language); a `200` page tells search engines and monitors the site is fine, a `302` to `/maintenance` loses the request.
- Nginx has a static page for when the upstream is down or a flag file exists (`/var/www/maintenance/ON`), returning `503`; `/api/` gets a JSON body with the same `Code`, so mobile apps show their maintenance screen instead of failing to parse HTML.
- `/health` and `/ready` are never blocked, so monitors and deploy scripts still work (`quality/observability/health-checks.md`).
- Incoming webhooks are never answered `200` without being recorded: while the app is up they keep their own route and are recorded (`backend/reliability/inbox-exactly-once-consumers.md`); while it is down Nginx returns a 5xx and providers retry.
- The switch lives on the server; hiding buttons in the UI is not maintenance.

### Standard — adds

- `ReadOnly` refuses `POST`, `PUT`, `PATCH`, `DELETE` except an allow-list (sign-in, sign-out, token refresh, webhooks); reads keep working, so users can still look up orders and invoices.
- `Full` refuses everything except the allow-list, health checks and staff sessions (`System.Maintenance` permission), so staff can verify the system before reopening. No secret query string bypass.
- Workers stop consuming queues for the window (the same gate as kill switches); scheduled jobs catch up afterwards by `PeriodKey` (`backend/workflows/scheduled-jobs.md`).
- Announced in advance: a banner from `/me/notices` 24 h and 1 h before; windows at 02:00–05:00 Cairo unless the owner picks another; the message states the end time in the user's zone.
- The mode is cached per instance and reloaded on `NOTIFY` (as `backend/reliability/kill-switches.md`); changes are audited.
- Clients: the web app shows a full-page notice on `MAINTENANCE` and retries after `Retry-After`; unsaved form drafts stay local (`backend/workflows/drafts-autosave.md`).

### Advanced — adds

- `ReadOnly` is also enforced by PostgreSQL: `ALTER ROLE app SET default_transaction_read_only = on`, then the pool is recycled (role settings apply to new sessions only); a missed write path fails with `25006`, mapped to `503 MAINTENANCE`. Allow-listed writes (sign-in, webhook inbox) open their transaction `READ WRITE` explicitly (Drizzle `db.transaction(Fn, { accessMode: "read write" })`), which the role default permits (checked on PG16).
- A runbook per maintenance type with rehearsed timings on staging (`devops/postgres-major-upgrade.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `ReadOnly`: a user submits an order | `503 MAINTENANCE` with `Retry-After` and the end time; the cart is kept; nothing is written |
| `ReadOnly`: a request was mid-transaction when the mode switched | It finishes; the mode applies to requests that start after the instance reloads (≤ 5 s) |
| App process stopped for a Postgres upgrade | Nginx answers `503` with the static page (HTML for pages, JSON for `/api/`) and `Retry-After`; never a default `502` page |
| Paymob webhook during `Full` with the app up | The webhook route is allow-listed: verified, recorded, `200`; its processing job runs after reopening |
| Paymob webhook while the app is down | Nginx answers a 5xx (`502`, the webhook location has no maintenance page); the provider retries per its schedule; the inbox dedupes any redelivery |
| Attacker: `?bypass=1`, a forged `X-Staff: true` header or a tenant admin account during `Full` | `503 MAINTENANCE`; only an authenticated staff session with `System.Maintenance` passes |
| Search engine crawls during a 2-hour window | Gets `503` with `Retry-After`; pages are not dropped from the index |
| Maintenance overruns `EndsAt` | `Retry-After` stays at least 60 s; the banner says "extended"; never a `Retry-After` of 0 or a negative value |
| Data at 100×: 5,000 requests/s refused during the window | The middleware answers from the in-memory mode without touching the database; the Nginx page is a static file |
| Twice / parallel: two operators set different modes at once | The save is conditional on the `UpdatedAt` each operator loaded: the second gets `409 EDIT_CONFLICT`; both attempts audited |

## Example — Standard, Bun + Hono + Nginx

```ts
const Unsafe = new Set(["POST", "PUT", "PATCH", "DELETE"])
const AllowAlways = [/^\/health$/, /^\/ready$/, /^\/webhooks\//, /^\/api\/v1\/auth\/(sign-in|sign-out|refresh)$/]

export const MaintenanceGate = createMiddleware<AppEnv>(async (c, Next) => {
  const M = CurrentMaintenance()
  if (M.Mode === "Off" || AllowAlways.some((R) => R.test(c.req.path))) return Next()
  if (M.Mode === "ReadOnly" && !Unsafe.has(c.req.method)) return Next()
  if (c.get("User")?.Permissions.includes("System.Maintenance")) return Next()
  const Seconds = M.EndsAt ? Math.max(60, Math.ceil((Date.parse(M.EndsAt) - Date.now()) / 1000)) : 600
  c.header("Retry-After", String(Seconds))
  throw new AppError("MAINTENANCE", 503, { EndsAt: M.EndsAt })
})
```

```nginx
location ~ ^/(health|ready)$ {
    proxy_pass http://app_live;
}
location /webhooks/ {
    proxy_pass http://app_live;
}
location /api/ {
    if (-f /var/www/maintenance/ON) { return 503; }
    error_page 502 503 504 /maintenance.json;
    proxy_pass http://app_live;
}
location / {
    if (-f /var/www/maintenance/ON) { return 503; }
    error_page 502 503 504 /maintenance.html;
    proxy_pass http://app_live;
}
location = /maintenance.html { root /var/www/maintenance; internal; add_header Retry-After 600 always; }
location = /maintenance.json { root /var/www/maintenance; internal; default_type application/json; add_header Retry-After 600 always; }
```

The middleware runs after the session middleware and before routes. Nginx's `error_page` here handles only errors Nginx produces itself (upstream unreachable, the flag file), so the app's own `503 MAINTENANCE` and `503 OVERLOADED` JSON pass through unchanged; `error_page` without `=` keeps the `503` status. `maintenance.json` holds `{"Success":false,"Error":{"Code":"MAINTENANCE","Message":"…"}}`. Health routes bypass the flag file. A mode without `EndsAt` answers `Retry-After: 600`; `Math.max` alone would turn a missing date into `NaN`.

Other stacks: Laravel `php artisan down --retry=600` (secret bypass disabled; staff route allow-listed); Next.js middleware reading the same flag.

## Verify

- [ ] `[M]` With the flag file present, `curl -i /` and `curl -i /api/v1/orders` return `503`, `Retry-After`, HTML and JSON respectively.
- [ ] `[M]` With the app stopped, Nginx serves the same `503` pages, not `502`.
- [ ] `[S]` `ReadOnly`: `GET /api/v1/orders` works; `POST` returns `503 MAINTENANCE`; sign-in still works.
- [ ] `[S]` A signed test webhook during `Full` is recorded and processed after reopening.
- [ ] `[A]` With the role read-only, a write path missing from the middleware fails with `503`, not `500`.

## Pitfalls

- **Maintenance page with status 200** → search engines index it, monitors stay green → `503` with `Retry-After`.
- **Webhook route blocked with `200`** → payments lost silently → allow-list it or let Nginx `503` so the provider retries.
- **`proxy_intercept_errors on` for the API** → every app error becomes the HTML maintenance page → handle only Nginx's own errors.

## Related

`devops/deploy-zero-downtime.md` · `backend/reliability/kill-switches.md` · `backend/data/migrations.md` · `devops/postgres-major-upgrade.md` · `devops/nginx-tls.md` · `quality/observability/health-checks.md`
