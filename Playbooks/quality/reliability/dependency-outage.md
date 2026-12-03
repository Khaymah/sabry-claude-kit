# Third-party and dependency outages

- **Situation:** "Paymob is down and customers can't pay", the SMS provider stopped delivering OTPs, Cloudflare or DNS outage, object storage unreachable, a provider answering in 20 s instead of 300 ms, "what do we do when X is down?", what to tell the client, catching up after the provider comes back, payments that happened during the outage.
- **Skip when:** how one feature degrades in code (cached values, hidden sections): `quality/reliability/degraded-mode-fallbacks.md`. Running the incident itself (owner, log, client updates, postmortem): `practices/incident-postmortem.md`. Our own server dying: `devops/disaster-recovery-drill.md`.
- **Decision:** every external dependency is a row in one register in code (what uses it, criticality `Critical` / `Degradable` / `Deferrable`, how we detect it is down, our behaviour while down, its kill switch, status page and support contact, and the recovery steps), and the same register drives readiness, breakers and the runbook; during an outage we stop wasting calls (breaker, kill switch), keep accepting what can be deferred, and say clearly what is unavailable; after it, we drain backlogs at a rate below the provider's limit, drop work that went stale, and reconcile money with the provider's API before closing the incident. Names, rates and contacts are defaults when the project has its own; money reconciled before close, stale OTPs never sent late, and verification of every callback during and after an outage are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with a payment, SMS or email provider: register with criticality and behaviour, timeouts, a kill switch per paid provider |
| Standard | Production with several providers: detection per dependency, client message templates, backlog drain rules, money reconciliation after outages |
| Advanced | SLA or high volume: second provider per capability, breakers per connection, outage drills, provider SLAs tracked |

## Rules

### Minimum — always, never cut

- The register lists every dependency: database, cache, object storage, payment gateways, SMS/WhatsApp/email, maps, LLM, DNS/CDN, and for each its criticality and our behaviour while it is down.
- Only `Critical` dependencies (database, and Redis when sessions live there) are in readiness (`quality/observability/health-checks.md`); a payment or SMS outage never takes the app out of the load balancer.
- Every paid provider has a kill switch (`backend/reliability/kill-switches.md`) and every call a timeout (`quality/reliability/timeouts-retries.md`).
- Callbacks and webhooks are verified the same way during and after an outage; "the provider is having problems" is never a reason to accept an unsigned payment notification.

### Standard — adds

- Detection per dependency, in this order: our own signals (error ratio and latency per provider, breaker open, business signals such as webhook silence, `quality/observability/business-metrics-monitoring.md`), then the provider's status page. Do not wait for the status page.
- Behaviour per criticality: `Degradable` → the fallback from the register (other payment method, second SMS route, hidden section); `Deferrable` → jobs keep queuing and the UI says "will be sent"; `Critical` → maintenance page with `503` (`backend/reliability/maintenance-mode.md`).
- A message template per dependency for the client and for end users (Arabic and English), with what works, what does not and the next update time; no blame and no guesses about the provider's cause.
- Recovery: the kill switch is turned off by a person, the backlog drains at most at 50% of the provider's published rate, jobs past their `NotAfter` complete as expired (`backend/reliability/job-priorities.md`), and dead letters from the window are replayed by fingerprint (`backend/reliability/retries-dead-letters.md`).
- Money after any payment-provider outage: every attempt still `Pending` that was created during the window is queried from the provider's status API and settled through the normal conditional transition before the incident closes (`domains/payments-egypt/gateway-checkout.md`, `domains/fintech/reconciliation.md`).
- Breakers and kill switches are keyed per connection when tenants use their own provider accounts, so one tenant's broken credentials never stop the others.

### Advanced — adds

- A second provider per messaging capability, chosen by the adapter when the first one's breaker is open (`backend/reliability/outbound-calls.md`).
- Quarterly outage drill per `Degradable` dependency on staging (`quality/reliability/failure-drills.md`).
- Each provider's monthly availability and our minutes lost recorded; contract SLA credits claimed where they exist.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Card gateway down 40 minutes at evening peak | Breaker opens in seconds; checkout hides card and offers Fawry reference or cash on delivery where enabled; banner "card payment temporarily unavailable"; client updated per the template; no `500`s |
| Gateway API answers but callbacks stopped arriving | Webhook-silence signal alerts; the pending-attempts poller settles payments by querying the provider; callbacks that arrive hours later hit `ProcessedWebhooks` dedupe and change nothing |
| SMS provider down; OTP logins failing | Second provider or the email channel for OTP; campaign queues paused by `Kill.Sms`; OTP jobs older than 5 minutes expire instead of sending after recovery |
| Provider "up" but each call takes 20 s | Treated as down: timeouts fail calls at 5 s, the breaker opens, the bulkhead keeps other providers' capacity (`quality/reliability/bulkheads.md`) |
| Object storage unreachable | Uploads answer `503 PROVIDER_UNAVAILABLE` with `Retry-After`; pages show placeholders for images; nothing is written to local disk "for later" without a plan to move it |
| Cloudflare outage; site unreachable through the proxy | The register's step: the owner decides whether to bypass the proxy (DNS-only); bypassing exposes the origin IP, so the origin firewall rules from `devops/cloudflare-ddos-waf.md` must already allow it; never done silently |
| Attacker sends forged "payment succeeded" callbacks during the outage | Signature fails → `401`; a valid replay is stopped by `ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)`; paid status still needs the provider's own confirmation |
| One tenant's own Paymob credentials expired | Only that `(Provider, ConnectionId)` breaker opens; other tenants keep paying; the tenant admin sees "payment settings need attention" |
| Data at 100×: 60,000 notifications queued during a 3-hour outage | Payloads hold ids; the drain runs at half the provider's rate over the next hours; queue age alerts are muted while the kill switch is on, then watched during the drain |
| Twice / parallel: recovery poller and a late webhook settle the same attempt | Both run the same conditional transition as the callback (order `UPDATE … WHERE "Status" = 'PendingPayment' RETURNING`, `domains/payments-egypt/gateway-checkout.md`); one changes the row, the other gets no row back and changes nothing; one order, one payment |

## Example — Standard, Bun + Hono

```ts
type TDependency = {
  Name: string
  Criticality: "Critical" | "Degradable" | "Deferrable"
  UsedBy: string[]
  WhileDown: string
  Detect: string
  KillSwitch?: TKillKey
  RatePerSecond?: number
  Recovery: string[]
}

export const Dependencies = [
  { Name: "Postgres", Criticality: "Critical", UsedBy: ["everything"], WhileDown: "Nginx maintenance page, 503", Detect: "/ready, postgres-monitoring", Recovery: ["runbook §Database"] },
  { Name: "Paymob", Criticality: "Degradable", UsedBy: ["Checkout", "Refunds"], WhileDown: "hide card, offer other enabled methods", Detect: "breaker, success ratio, webhook silence", KillSwitch: "Kill.Payments.Paymob", RatePerSecond: 20, Recovery: ["settle Pending attempts from the window", "replay dead letters by fingerprint"] },
  { Name: "SmsProvider", Criticality: "Degradable", UsedBy: ["Otp", "Campaigns"], WhileDown: "OTP by second route or email; campaigns paused", Detect: "breaker, OTP verify ratio", KillSwitch: "Kill.Sms", RatePerSecond: 30, Recovery: ["expire OTP jobs past NotAfter", "drain campaigns at half rate"] },
  { Name: "Email", Criticality: "Deferrable", UsedBy: ["Receipts", "Invites"], WhileDown: "jobs queue, UI says will be sent", Detect: "queue age", KillSwitch: "Kill.Email", Recovery: ["drain at half rate"] },
] as const satisfies readonly TDependency[]

export async function SettleOutageWindow(Provider: string, From: Date, To: Date) {
  let AfterId: string | null = null
  for (;;) {
    const Batch: { Id: string; TenantId: string }[] = await db.select({ Id: PaymentAttempts.Id, TenantId: PaymentAttempts.TenantId }).from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.Provider, Provider), eq(PaymentAttempts.Status, "Pending"), gte(PaymentAttempts.CreatedAt, From), lt(PaymentAttempts.CreatedAt, To), AfterId ? gt(PaymentAttempts.Id, AfterId) : undefined))
      .orderBy(PaymentAttempts.Id).limit(200)
    if (Batch.length === 0) return
    await EnqueueStatusChecks(Provider, Batch)
    AfterId = Batch[Batch.length - 1]!.Id
  }
}
```

The register is the single source for the runbook table, the readiness list (only `Critical` rows) and the breaker settings; a test fails when a provider adapter folder exists with no register row. `SettleOutageWindow` is a staff-triggered job: it pages by keyset and enqueues one status-check job per attempt (ids only, `TenantId` in each), which a queue with its own concurrency drains below `RatePerSecond`; each job calls the provider outside any transaction and then applies the same conditional transition the webhook uses. `PaymentAttempts.Provider` is the closed set from the adapter registry.

Other stacks: the register can be a YAML file read at boot; the behaviour rules are the same. Managed status aggregators (StatusGator and similar) can feed detection but never replace our own signals.

## Verify

- [ ] `[M]` Every adapter folder has a register row; only `Critical` rows appear in `/ready`.
- [ ] `[M]` A forged callback during a simulated outage is rejected with `401`.
- [ ] `[S]` Blocking the gateway on staging: checkout offers the other methods within a minute; no `500`.
- [ ] `[S]` After a simulated outage, every `Pending` attempt from the window is settled or listed for a person before the incident is closed.
- [ ] `[S]` OTP jobs queued during an SMS outage are expired, not sent, after recovery.
- [ ] `[A]` Breaking one tenant's provider credentials leaves other tenants' payments working.

## Pitfalls

- **Waiting for the provider's status page** → 30 minutes of failed checkouts before anyone acts → our own signals first.
- **Draining the backlog at full speed** → the provider throttles or bans the key and the outage restarts → half the published rate.
- **Closing the incident when the provider recovers** → payments from the window stay pending or unpaid orders ship → reconcile first.
- **Global breaker for per-tenant credentials** → one tenant's typo stops everyone → key by connection.

## Related

`quality/reliability/degraded-mode-fallbacks.md` · `quality/reliability/timeouts-retries.md` · `backend/reliability/kill-switches.md` · `backend/reliability/outbound-calls.md` · `practices/incident-postmortem.md` · `domains/fintech/reconciliation.md`
