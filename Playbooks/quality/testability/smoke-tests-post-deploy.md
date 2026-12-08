# Smoke tests after deploy

- **Situation:** "check the site after every deploy", the deploy passed its health check but sign-in or checkout was broken, a missing environment variable found by the first customer, old JS chunks returning 404 after a release, "who tests production after we ship?", a release gate before switching traffic.
- **Skip when:** nothing is deployed to a server yet. Continuous outside monitoring between deploys: `quality/observability/synthetic-uptime-checks.md`; the deploy mechanics: `devops/deploy-zero-downtime.md`.
- **Decision:** the deploy script runs one smoke script twice: against the new instance on its idle port before Nginx switches (a failure aborts and the live release keeps serving), and through the public URL right after the switch (a failure points Nginx back to the previous release). The script takes under 60 seconds and checks, as the synthetic tenant (`Tenants."IsSynthetic"`), the release version, readiness, one read journey, one reversible write (a draft created and cancelled), a background job round trip and the current static assets; it never pays, messages a real person, or bypasses authentication or rate limits. Step lists and budgets are defaults when the project has none; those safety limits are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production deploy: version, readiness and one read journey, before and after the switch |
| Standard | Real users: reversible write, job round trip, static asset check, automatic switch-back on failure |
| Advanced | SLA or checkout revenue: a browser step on the money page, smoke results stored per release |

## Rules

### Minimum — always, never cut

- The smoke runs from the deploy script, after `/ready` passes on the idle port and before the switch; a non-zero exit stops the new instance and leaves Nginx untouched (`devops/deploy-zero-downtime.md`).
- On the idle port, the first step reads the release SHA from `GET /internal/version` (operator token required; Nginx answers `404` for `/internal/`) and requires it to equal the SHA being deployed, so a stale slot never passes. Public `/health` and `/ready` never show a version (`quality/observability/health-checks.md`), so the public run checks the current assets instead.
- Each step checks status, a content marker and a time budget (default 2 s per request, 60 s total), with `AbortSignal.timeout` on every request.
- Credentials are a synthetic-tenant service-account key in `/etc/app/smoke.env` (mode `600`, owner `deploy`), never in the repository, the command line, the URL or the output; output carries step names, statuses and timings only.
- No step calls a payment provider, sends SMS, WhatsApp or email to a real address, or touches a real tenant; providers are skipped for synthetic tenants at the adapter.
- No smoke backdoor exists in production: no seed routes, no "skip auth" header, no rate-limit bypass; the smoke uses the same API an integration uses, and the only smoke-specific route (the job ping) requires a synthetic-tenant service account and writes only that tenant's heartbeat.

### Standard — adds

- After the switch, the same script runs against the public HTTPS URL (Nginx, TLS, redirects included); failure within the 10-second window points Nginx back at the previous port and stops the new instance.
- Reversible write: create a draft order in the synthetic tenant with an idempotency key per run, read it back, cancel it. The smoke key's role allows only that.
- Job round trip: the smoke enqueues a `Smoke.Ping` job carrying the run id; the worker on the new release writes a heartbeat row; the smoke waits up to 30 s for it.
- Static assets: fetch the HTML of the home page, extract the main script and stylesheet URLs, require `200` for each, so a release with missing chunks never goes live (`quality/performance/cdn-static-assets.md`).
- The IDOR canary of the synthetic checks runs here too: the smoke key asks for the second synthetic tenant's record and requires `404`.
- Synthetic rows are excluded from KPIs, invoices and usage by the shared `IsSynthetic` condition and purged daily.

### Advanced — adds

- One Playwright step loads the money page (checkout or sign-in form) through the public URL and asserts a visible element, with the browser installed on the deploy host.
- Each release stores its smoke timings next to the release record; a step slower than twice the previous release's time warns the owner.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New release boots, `/ready` is `200`, but a payment env var is missing and read lazily | The reversible write fails before the switch; deploy aborts; the live release keeps serving |
| Slot symlink still points at the previous release | Version step on the idle port sees the old SHA; deploy aborts before the switch |
| Nginx serves an old cached page after the switch | The public run's asset step requires the main-script URL the idle-port run saw (passed as an argument); a different one points Nginx back; caches investigated |
| HTML references `/_next/static/chunks/abc.js` that the new build does not contain | Static-asset step fails before the switch |
| Worker on the new release crashes at start | Job round trip times out at 30 s; deploy aborts before the switch |
| Attacker: the smoke key leaks in a CI log | The key reaches only the synthetic tenant with a draft-only role; it is revoked and rotated; logs are scrubbed of headers by the script |
| Smoke key asks for the other synthetic tenant's order | `404` required; a `200` fails the deploy and opens a security incident |
| Database migration made the orders list slow (seq scan) | Read step exceeds its 2 s budget; deploy aborts before the switch (`quality/performance/slow-query-triage.md`) |
| Data at 100×: production holds 50M orders | Smoke reads only the synthetic tenant's small data through the same indexed queries (`Limit=5`); the whole run stays under 60 s and adds a few queries |
| Twice / parallel: two deploys or a deploy plus the 5-minute synthetic check | The deploy lock stops a second deploy; each smoke run has its own idempotency key and draft, so runs never cancel each other's drafts |

## Example — Standard, Bun script called by the deploy

```ts
import { z } from "zod"

const [Base, ExpectedSha] = [Bun.argv[2], Bun.argv[3]]
if (!Base || !/^[0-9a-f]{40}$/.test(ExpectedSha ?? "")) throw new Error("usage: Smoke.ts <base-url> <sha>")
const Key = Bun.env.SMOKE_API_KEY ?? ""
const OperatorToken = Bun.env.SMOKE_OPERATOR_TOKEN ?? ""
const ForeignOrderId = Bun.env.SMOKE_FOREIGN_ORDER_ID ?? ""
if (!z.uuid().safeParse(ForeignOrderId).success) throw new Error("SMOKE_FOREIGN_ORDER_ID missing")
const RunId = crypto.randomUUID()

async function Step(Name: string, Path: string, Init: RequestInit, Check: (Res: Response, Body: string) => boolean, BudgetMs = 2_000) {
  const Start = performance.now()
  const Res = await fetch(Base + Path, { ...Init, redirect: "manual", signal: AbortSignal.timeout(BudgetMs * 2) })
  const Body = await Res.text()
  const Ms = Math.round(performance.now() - Start)
  const Ok = Check(Res, Body) && Ms <= BudgetMs
  console.log(`${Name} ${Ok ? "ok" : "FAIL"} status=${Res.status} ms=${Ms}`)
  if (!Ok) process.exit(1)
  return Body
}

const Auth = { Authorization: `Bearer ${Key}`, "Content-Type": "application/json" }
if (Base.startsWith("http://127.0.0.1:")) await Step("version", "/internal/version", { headers: { Authorization: `Bearer ${OperatorToken}` } }, (R, B) => R.status === 200 && B.includes(ExpectedSha))
await Step("orders", "/api/v1/orders?Limit=5", { headers: Auth }, (R, B) => R.status === 200 && B.includes("\"Items\""))
const Draft = JSON.parse(await Step("draft", "/api/v1/orders/drafts", { method: "POST", headers: { ...Auth, "Idempotency-Key": RunId }, body: JSON.stringify({ Note: `smoke ${RunId}` }) }, (R) => R.status === 201))
await Step("cancel", `/api/v1/orders/drafts/${encodeURIComponent(Draft.Data.Id)}/cancel`, { method: "POST", headers: Auth }, (R) => R.status === 200)
await Step("idor", `/api/v1/orders/${ForeignOrderId}`, { headers: Auth }, (R) => R.status === 404)
await Step("job", "/api/v1/smoke/ping", { method: "POST", headers: { ...Auth, "Idempotency-Key": RunId } }, (R, B) => R.status === 200 && B.includes(RunId), 30_000)
```

In the deploy script: `set -a; . /etc/app/smoke.env; set +a`, then `bun run Scripts/Smoke.ts "http://127.0.0.1:$Idle" "$Release" || { sudo systemctl stop "app@$Idle"; exit 1; }` before `Point "$Idle"`, and after it `bun run Scripts/Smoke.ts "https://example.com" "$Release" || { Point "$Live"; sudo systemctl stop "app@$Idle"; exit 1; }`. The ping route enqueues `Smoke.Ping` and waits for the worker's heartbeat row; it is limited to service accounts of synthetic tenants. The static-asset step is omitted here for length. Route paths are placeholders for the project's own; `/internal/version` returns `{ Sha }` from the build and is the project's to add if missing. The foreign-order id is required, so a missing variable can never turn the IDOR step into a `404` on an empty path.

Other stacks: the same steps as a k6 script with one virtual user, or as a Checkly check triggered by the deploy's webhook; PM2 or Docker deploys call the script at the same two points.

## Verify

- [ ] `[M]` A release with a deliberately missing env var aborts before the switch; the live site never changes.
- [ ] `[M]` The deploy and CI logs hold step lines only; searching them for the key's prefix finds nothing.
- [ ] `[S]` A smoke failure after the switch points Nginx back within 15 seconds.
- [ ] `[S]` After a week of deploys, no synthetic order appears in any KPI or invoice.
- [ ] `[A]` Smoke timings per release are stored and compared.

## Pitfalls

- **Smoke only through the public URL after switching** → users hit the broken release first → smoke the idle port before the switch.
- **Health check as the smoke** → `SELECT 1` passes while sign-in, jobs and assets are broken → real journeys.
- **Smoke with an admin account in a real tenant** → fake orders in reports and a powerful leaked secret → synthetic tenant, narrow role.
- **"Test" routes or headers left in production for the smoke** → a public backdoor → the normal API only.

## Related

`devops/deploy-zero-downtime.md` · `quality/observability/synthetic-uptime-checks.md` · `quality/observability/health-checks.md` · `practices/release-rollback.md` · `backend/auth/service-accounts.md` · `quality/performance/cdn-static-assets.md`
