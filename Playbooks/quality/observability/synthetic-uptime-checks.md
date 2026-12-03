# Synthetic checks of real user journeys

- **Situation:** "the uptime monitor was green but nobody could log in", the home page loads from cache while the API is broken, checking sign-in → dashboard → list every few minutes from outside, a client in Egypt says the site is down while the monitor in Europe says up, TLS or domain expiry surprises, Checkly / Better Stack / Grafana synthetic checks.
- **Skip when:** the bare `/health` uptime check and readiness are the question (`quality/observability/health-checks.md`), or alert routing (`quality/observability/alerting.md`). A prototype with no users.
- **Decision:** a small script runs the key journeys from outside the server every 1–5 minutes, as a dedicated **synthetic tenant** whose service-account key is read-only and owns no real data; each step checks status, a content marker and a time budget, one step asks for another synthetic tenant's record and must get `404`, and the run reports success or failure to an external heartbeat. Synthetic rows are flagged and excluded from reports, billing and messages. Journeys, intervals and budgets are defaults when the project has none; least-privilege probe credentials, no bypass of auth or rate limits, and no real payment or message from a probe are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production site: one outside check of a page that goes through Nginx to the app and checks a body string |
| Standard | Logged-in users: an authenticated read journey every 5 minutes, TLS and domain expiry checks, two locations |
| Advanced | SLA or checkout revenue: write journey on the synthetic tenant, browser check of the critical page, probe results as SLO source |

## Rules

### Minimum — always, never cut

- The probe runs outside the server and the hosting provider (`devops/monitoring-logs.md`), hits a URL that reaches the app, and checks a marker in the body, never only the status code (a cached `200` or a parked-domain page passes a status check).
- Probe credentials, if any, live in the probe's secret store, never in the repo, the URL or the alert text.

### Standard — adds

- A synthetic tenant (`Tenants."IsSynthetic" = true`) with a service account (`backend/auth/service-accounts.md`) holding a read-only role and an API key sent as `Authorization: Bearer`; it signs in the way integrations do, so 2FA and OTP are never weakened for it.
- The journey reads what users read first: `/api/v1/me`, the first page of the main list, one detail record; each step has a budget (default 1.5 s for an API read, 2 s for a list, 3 s for a page) and alerts after 2 consecutive failed runs; the IDOR canary alerts on the first.
- An IDOR canary: a second synthetic tenant owns one record; the probe asks for it with the first tenant's key and requires `404`. A `200` is a security page.
- Locations: at least two, one close to the users (an Egyptian network for Egyptian users when the tool offers it), so a routing problem at a local ISP shows up; a run is "down" when both fail.
- TLS certificate under 14 days and domain registration under 30 days alert (`devops/nginx-tls.md`).
- Every query that feeds KPIs, invoices, usage billing, analytics or outgoing messages excludes synthetic tenants by one shared condition in the metric module (`backend/reporting/report-definitions.md`).

### Advanced — adds

- A write journey on the synthetic tenant: create a draft order with an idempotency key per run, read it back, cancel it; never a real payment, SMS or email (providers are skipped for synthetic tenants at the adapter, the same place as kill switches).
- A browser check (Playwright in Checkly or Grafana k6 browser) of the one page whose failure costs most (checkout, login form), asserting a visible element, not just the HTML.
- Probe outcomes feed the availability SLI for low-traffic journeys (`quality/observability/slo-error-budgets.md`).
- A purge job deletes synthetic rows older than 1 day in batches.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Nginx serves the cached home page while the API returns `502` | The home step passes, the `/api/v1/me` step fails on status and marker: alert after two runs |
| Login works but the orders list takes 6 s (missing index after a migration) | The list step exceeds its 2 s budget twice: "slow" alert with the step name and timing |
| Probe asks for the other synthetic tenant's record and gets `200` | Security page immediately (no second run): tenant isolation is broken; the incident runbook starts (`practices/incident-postmortem.md`) |
| Probe key leaks in a screenshot | Blast radius is one synthetic tenant with no real data and a read-only role; the key is revoked and rotated (`backend/auth/api-keys.md`) |
| Someone proposes "skip rate limits when header `X-Synthetic: 1`" | Refused: any client could send it; the probe's 1–12 requests per minute stay far below the limits |
| Monitor in Frankfurt green, users on one Egyptian ISP cannot reach the site | The local-location probe fails alone: warn (not page) with the location, since one location is not "down" |
| Synthetic orders appear in the owner's sales dashboard | Never: the shared `IsSynthetic` exclusion in the metric module; a test asserts a synthetic order changes no KPI |
| Data at 100×: 3 locations × 6 steps every minute | About 26,000 requests per day, all indexed reads on one small tenant; the write journey adds 4,300 draft rows per day, purged daily |
| Twice / parallel: two locations run the write journey at the same second | Each run uses its own idempotency key and its own draft, so neither cancels the other's; a retry of the same run returns the same draft |
| Planned maintenance | The deploy script pauses the checks and resumes them; a forgotten pause expires by itself after the announced window |

## Example — Standard, Bun script on a separate VPS

```ts
type TStep = { Name: string; Path: string; Expect: number; Marker?: string; BudgetMs: number; Auth: boolean }

const Base = process.env.PROBE_BASE_URL ?? ""
const Heartbeat = (await Bun.file("/etc/probe/heartbeat-url").text()).trim()
const Key = (await Bun.file("/etc/probe/api-key").text()).trim()
const ForeignId = (await Bun.file("/etc/probe/foreign-order-id").text()).trim()

const Steps: TStep[] = [
  { Name: "health", Path: "/health", Expect: 200, Marker: "\"Status\":\"ok\"", BudgetMs: 1_000, Auth: false },
  { Name: "me", Path: "/api/v1/me", Expect: 200, Marker: "\"TenantId\"", BudgetMs: 1_500, Auth: true },
  { Name: "orders", Path: "/api/v1/orders?Limit=5", Expect: 200, Marker: "\"Data\"", BudgetMs: 2_000, Auth: true },
  { Name: "idor-canary", Path: `/api/v1/orders/${encodeURIComponent(ForeignId)}`, Expect: 404, BudgetMs: 1_500, Auth: true },
]

async function RunStep(S: TStep) {
  const Start = performance.now()
  try {
    const Res = await fetch(Base + S.Path, { headers: S.Auth ? { Authorization: `Bearer ${Key}` } : {}, signal: AbortSignal.timeout(S.BudgetMs * 3), redirect: "manual" })
    const Body = await Res.text()
    const Ms = Math.round(performance.now() - Start)
    const Ok = Res.status === S.Expect && (!S.Marker || Body.includes(S.Marker)) && Ms <= S.BudgetMs
    return `${S.Name} ${Ok ? "ok" : "FAIL"} status=${Res.status} ms=${Ms}`
  } catch {
    return `${S.Name} FAIL error ms=${Math.round(performance.now() - Start)}`
  }
}

const Lines: string[] = []
for (const S of Steps) Lines.push(await RunStep(S))
const Failed = Lines.some((L) => L.includes("FAIL"))
const CanaryFailed = Lines.some((L) => L.startsWith("idor-canary FAIL"))
const StateFile = Bun.file("/var/lib/probe/consecutive-fails")
const Previous = Number.parseInt((await StateFile.exists()) ? await StateFile.text() : "0", 10) || 0
const Streak = Failed ? Previous + 1 : 0
await Bun.write(StateFile, String(Streak))
const Alert = CanaryFailed || Streak >= 2
await fetch(Alert ? `${Heartbeat}/fail` : Heartbeat, { method: "POST", body: Lines.join("\n"), signal: AbortSignal.timeout(10_000) })
```

The steps run in order on purpose: a journey, not a load test. The streak file makes one bad run silent and the second one alert; the canary never waits. The heartbeat (Healthchecks.io accepts `/fail` and a body as the run log) alerts on `/fail` and also when the probe itself stops running. The log carries step names, statuses and timings, never the key or a response body. A systemd timer on a VPS at another provider runs it every 5 minutes, with `StateDirectory=probe` for the streak file. In production the IDOR canary runs as its own script with its own heartbeat and zero grace, so a tenant-isolation failure pages at once and is never read as "slow".

Other stacks: Checkly or Better Stack multi-step API checks express the same steps with assertions; Uptime Kuma's keyword monitor covers Minimum.

## Verify

- [ ] `[M]` Stopping the app while Nginx still serves a cached page makes the check fail.
- [ ] `[S]` The probe's key returns `403` or `404` on any write route; the IDOR canary returns `404`.
- [ ] `[S]` A sample failure log and alert contain no key, token or response body.
- [ ] `[S]` A synthetic order created by hand changes no KPI, invoice count or usage figure.
- [ ] `[A]` The write journey sends no SMS, email or payment request (provider logs on staging stay empty).

## Pitfalls

- **Status-only checks** → a maintenance page or parked domain counts as up → content marker.
- **Probe with an admin's credentials** → a leaked monitor secret becomes full access → read-only synthetic tenant key.
- **Synthetic data in real tenants** → owners see fake orders and invoices → separate flagged tenants, excluded centrally.
- **Monitor hosted next to the app** → both die together → another provider.

## Related

`quality/observability/health-checks.md` · `quality/observability/alerting.md` · `devops/monitoring-logs.md` · `backend/auth/service-accounts.md` · `security/idor-object-access.md` · `quality/observability/slo-error-budgets.md`
