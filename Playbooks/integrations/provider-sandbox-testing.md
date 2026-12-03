# Provider sandbox and go-live

- **Situation:** "it worked in the sandbox and failed on live", test keys versus live keys, staging accidentally charging real cards or sending real SMS, a tenant wants a "test mode" in production, sandbox webhooks never arrive, the provider wiped its sandbox and our references point at nothing, the go-live day checklist for a payment gateway, SMS, shipping or ads integration.
- **Skip when:** fakes and stub servers for automated tests: `quality/testability/mocking-providers.md`; recorded payload contracts: `quality/testability/contract-tests.md`; the staging environment itself: `devops/staging-environment.md`.
- **Decision:** sandbox and live are separate connections, never a flag flipped on one: each has its own credentials, webhook secret, base URL chosen by the adapter from the mode, and its own external ids, and every record created through a connection carries its mode, so test data never reaches live reports or live providers; staging and CI hold only sandbox credentials, and going live is a checklist that ends with one small real transaction reversed and reconciled. Names are defaults when the project has none; no live credentials outside production, no base URL from user input, and test records excluded from business numbers are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider: sandbox connection in staging, live only in production, mode on every record |
| Standard | Tenants with their own accounts: per-connection mode, tenant test mode in production, go-live checklist, live smoke test |
| Advanced | Many providers: a sandbox-difference register per provider, nightly sandbox suite, automated live canary transactions |

## Rules

### Minimum — always, never cut

- `Connections.Mode` (`Sandbox` / `Live`) is set at creation and never changed; going live creates a new connection (`integrations/per-tenant-connections-credentials.md`). Changing mode on a connection with history is `409 CONNECTION_MODE_LOCKED`.
- The adapter derives the provider's base URL from the mode and a fixed list in code; no setting or tenant input supplies a free URL, so credentials and customer data cannot be sent to another host (`security/ssrf.md`).
- Staging, CI and developer machines have sandbox credentials only; production boot refuses to start a worker if a key that the provider marks as test (for example Stripe's `sk_test_` prefix) sits on a `Live` connection, or a live-marked key on a `Sandbox` one.
- Every record created through a provider (payment, shipment, message, conversion event) stores `ConnectionId` and `IsTest` (true for sandbox); revenue, VAT, payouts, dashboards and exports filter `IsTest = false`.
- External ids are keyed by connection (`ExternalRefs` includes the connection in `System`), so a sandbox id that equals a live id never resolves to the wrong record.
- No real customer data in sandbox accounts: staging uses synthetic customers (`backend/data/data-masking-nonprod.md`); test phones and emails belong to the team.

### Standard — adds

- A sandbox-difference register per provider (`ProviderNotes` in the adapter folder): what the sandbox does not do (3-D Secure or wallet OTP screens, settlement reports, real delivery receipts, webhooks for some events, rate limits like live), test card and phone numbers, and how long sandbox data lives. The go-live checklist reads from it.
- Webhooks: sandbox and live connections have separate webhook URLs and secrets; a sandbox event reaching a live URL fails the signature and is `401`.
- Tenant test mode in production: a tenant may hold a `Sandbox` connection next to its `Live` one; checkout shows a visible "TEST" banner when it routes to sandbox, and only users with the integration permission can enable it.
- Go-live checklist per connection: live credentials entered and tested; webhook URL and secret registered in the live dashboard; our server's fixed IP given where the provider allowlists; callback and return URLs on the production domain over HTTPS; one real low-value transaction (or message, shipment label, event) made, then refunded or cancelled; its webhook received and verified; the provider report or dashboard shows it; reconciliation matches it (`domains/fintech/reconciliation.md`).
- Contract fixtures are refreshed from the first live responses (scrubbed), since sandbox payloads often omit fields that live sends (`quality/testability/contract-tests.md`).
- A sandbox reset by the provider is expected: sandbox references that return "not found" mark the sandbox record `Gone`, never an alert on live.

### Advanced — adds

- Nightly non-blocking suite against each provider's sandbox with sandbox keys from the CI secret store (`quality/testability/mocking-providers.md`), alerting on drift.
- A scheduled live canary where the provider allows it (a 1-unit payment refunded, a message to a team number), with its cost approved by the owner.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Staging configured with a live payment key by mistake | Boot check refuses when the provider marks key mode; otherwise the staging allowlist of live hosts blocks the call and alerts |
| Sandbox webhook delivered to the production live URL | Signature uses the sandbox secret → `401`; nothing recorded |
| Tenant test order paid in sandbox | Order `IsTest = true`; excluded from revenue, VAT, payouts and stock valuation; visible under a test filter |
| Admin tries to switch a live connection with 3,000 payments to sandbox | `409 CONNECTION_MODE_LOCKED`; a new connection is created instead |
| Provider wipes its sandbox; our staging orders reference vanished ids | Lookups get not-found → marked `Gone`; staging data reset with the seed script |
| Sandbox auto-approves every payment, live requires 3-D Secure | Listed in the difference register; the go-live real transaction exercises the 3-D Secure redirect |
| Attacker with tenant admin rights sets the provider base URL to their server | No such setting exists; the base URL comes from the mode in code |
| Cross-tenant: tenant A's sandbox external id equals tenant B's live id | `ExternalRefs` keyed by connection and tenant: each resolves only inside its own connection |
| Data at 100×: 10 million payments, 2% of them test | Revenue, VAT and payout queries filter `IsTest = false` through partial indexes `… WHERE NOT "IsTest"`; load tests at 500 checkouts/s run against the stub server of `quality/testability/mocking-providers.md`, never a provider sandbox (they throttle and may ban) |
| Twice / parallel: go-live checklist run twice, two live connections created | Unique `(TenantId, Provider, Mode, ExternalAccountId)` keeps one live connection per provider account |

## Example — Standard, Bun

```ts
const StripeBase = { Sandbox: "https://api.stripe.com", Live: "https://api.stripe.com" } as const
const StripeKeyMode = (Key: string) => (Key.startsWith("sk_live_") || Key.startsWith("rk_live_") ? "Live" : Key.startsWith("sk_test_") || Key.startsWith("rk_test_") ? "Sandbox" : null)

export function AssertKeyMatchesMode(Provider: string, Mode: "Sandbox" | "Live", Key: string) {
  const Detected = Provider === "Stripe" ? StripeKeyMode(Key) : null
  if (Detected && Detected !== Mode) throw new AppError("CONNECTION_MODE_MISMATCH", 400)
}

export function AssertEnvironmentAllowsMode(Mode: "Sandbox" | "Live") {
  if (Config.Environment !== "production" && Mode === "Live") throw new Error("LIVE_CONNECTION_OUTSIDE_PRODUCTION")
}

export const IsTestFromConnection = (Conn: { Mode: "Sandbox" | "Live" }) => Conn.Mode === "Sandbox"
```

`AssertKeyMatchesMode` runs when a secret is saved and when a worker loads a connection; `AssertEnvironmentAllowsMode` runs at boot over every connection the process can see. Some providers use the same host for test and live and decide by credentials (Stripe, above, uses one host and separates test from live by key, so the key check and the connection's mode carry the separation); others use different hosts: the map is per provider, checked against its current docs. Every insert of a provider-created record sets `IsTest` from the connection, never from the request.

Other stacks: the same mode-per-connection rule; framework "environments" (Rails, Laravel) are not enough on their own, because production can hold a tenant's sandbox connection.

## Verify

- [ ] `[M]` The staging database and CI secrets contain no live key (search for the providers' live prefixes).
- [ ] `[M]` A sandbox order does not change the revenue dashboard.
- [ ] `[S]` Every live connection has a go-live record with the real transaction id and its reconciliation result.
- [ ] `[S]` A sandbox-signed webhook posted to the live URL returns 401.
- [ ] `[A]` The nightly sandbox suite reports drift within a day of a provider change.

## Pitfalls

- **A `TestMode` boolean on one connection** → live payments recorded as test or the opposite when someone flips it → separate connections.
- **Base URL as a setting** → keys and data sent to an attacker's host → URL from mode in code.
- **Test orders in revenue and VAT reports** → wrong tax filings → `IsTest` filtered everywhere.
- **Declaring "done" after sandbox success** → live-only steps (3-D Secure, webhooks registration, IP allowlist) fail on launch day → the go-live checklist with one real transaction.

## Related

`quality/testability/mocking-providers.md` · `quality/testability/contract-tests.md` · `devops/staging-environment.md` · `integrations/per-tenant-connections-credentials.md` · `devops/go-live-cutover.md` · `domains/fintech/reconciliation.md`
