# Egyptian SMS providers

- **Situation:** wiring an Egyptian SMS aggregator or operator gateway (Vodafone business SMS, Cequens, Victory Link, SMS Misr, Infobip and similar): "the API says success but nothing arrives", Arabic arrives as question marks, sender name rejected, balance ran out on a Friday, delivery reports never update, credentials in the URL, moving from one provider to another.
- **Skip when:** the transport rules (E.164, segments, limits, budget, failover) are what you need: `domains/messaging/sms.md`; OTP rules: `backend/auth/otp.md`. This file is how a specific Egyptian provider is wrapped.
- **Decision:** each provider is an adapter that turns the provider's own reply (often HTTP `200` with a provider status code in the body) into one of `Accepted`, `Rejected`, `Ambiguous` with an explicit code table, sends Arabic with the provider's Unicode option and a test of the round trip, keeps credentials out of URLs and logs, and receives delivery reports on a per-connection URL protected by a path token and the provider's IP list because most local providers do not sign them. Provider APIs differ and are often shared only in a PDF with the account: every endpoint, parameter and code comes from the client's provider documentation and sandbox, never from memory. Names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider, alerts and OTP, reply-code mapping, Arabic tested |
| Standard | Production: delivery reports, balance monitoring, sender per tenant, mode separation |
| Advanced | Two providers with failover, per-operator routing and cost reconciliation |

## Rules

### Minimum — always, never cut

- Read the provider's reply body, not only the HTTP status: many local gateways answer `200` for "invalid sender", "insufficient balance" or "invalid number". Map every documented code through a table to `Accepted`, `Rejected(<our code>)` or `Ambiguous`; an unknown code is `Ambiguous`, alerted, and never retried blindly.
- Arabic text uses the provider's Unicode mode (a language flag, a `unicode` type or pre-encoded UCS-2 hex, whatever the provider documents); a contract test sends `"تم شحن طلبك"` through the sandbox and checks it in the delivery report or on a test phone.
- Credentials go in headers or the POST body when the provider allows it; a provider that only accepts user name and password in the query string gets a redacted URL in every log line, error and trace, and the request is never logged raw.
- The sender name is per connection configuration, exactly as registered with the provider; a send with an unregistered sender is a configuration error (`PROVIDER_CONFIG_INVALID`), not a retry.
- Each sent message stores the provider's message id per recipient; bulk endpoints return per-number results, and a partial success records each number's own outcome.
- The connection has a `Mode`; a provider "test" flag that returns success without sending is only allowed on a sandbox connection.

### Standard — adds

- Delivery reports: a URL per connection, `/webhooks/sms/<provider>/<ConnectionId>/<PathToken>`, where `PathToken` is a random 32-byte value compared in constant time; reports that carry a signature are verified with it (`security/incoming-webhook-verification.md`); add the provider's published source IPs at Nginx when they exist.
- A report is a hint: it updates our row by `(ConnectionId, ProviderMessageId)` and only moves the status forward (`Queued` → `Sent` → `Delivered` or `Failed`); a report for an id we have not stored yet is kept as an orphan and matched when the send reply is written.
- Dedupe reports on `(ProviderMessageId, Status, ProviderTimestamp)`; providers resend reports after our timeouts.
- Prepaid balance: call the provider's balance endpoint hourly where it exists, alert at a threshold that covers two days of normal volume, and alert again on the first `insufficient balance` code; OTP sends then fail over (`domains/messaging/sms.md`) instead of queuing behind a dead account.
- Use the provider's transactional or OTP route for codes and alerts and its promotional route for marketing, as contracted; promotional senders and hours follow the provider's and regulator's current rules (confirm with the provider).
- Throughput is contracted per account (messages per second): the send queue's concurrency stays under it, and a `429` or throttling code backs off.
- Per-tenant sender names on a shared platform account are registered one by one with the provider; a tenant using its own provider account is its own connection with its own secrets (`integrations/per-tenant-connections-credentials.md`).

### Advanced — adds

- Failover to a second provider only on `Rejected` codes that mean "this provider cannot", or on transport failure before acceptance; an `Ambiguous` reply waits for the report window first, so the user does not get two codes.
- Per-operator delivery rates from reports; a route with a falling rate is moved to the other provider by configuration.
- Monthly invoice reconciliation: segments and cost per provider from our rows against the provider's statement.

## Edge cases

| Case | Expected behaviour |
|---|---|
| HTTP `200` with body code meaning "insufficient balance" | `Rejected(SMS_PROVIDER_BALANCE)`, balance alert, OTP fails over; never recorded as sent |
| HTTP `200` with an undocumented code | `Ambiguous`, alert, no automatic resend; the report window decides |
| Arabic sent without the Unicode option | Contract test fails before release; in production the template preview check rejects it |
| Request timeout after the provider accepted | `Ambiguous`; the row waits for a report; a resend only after the window and only for non-OTP |
| Delivery report with a wrong or missing path token | `404`; nothing stored; repeated attempts raise a security event |
| Report for a `ProviderMessageId` of another tenant's connection | Looked up with the URL's connection only → not found → orphan kept under that connection, never applied elsewhere |
| `Delivered` report arrives before the send reply is committed | Stored as an orphan; matched when the reply row is written |
| Bulk send of 1,000 numbers, 37 invalid | 963 rows `Accepted`, 37 `Rejected(SMS_INVALID_NUMBER)` from the per-number results |
| Credentials in the provider's GET URL appear in an error trace | Prevented: the adapter builds the URL inside a redacting logger context; a test greps logs for the password |
| Data at 100×: 2M SMS a month, 60 per second at peak | Queue concurrency under the contracted TPS; reports update by the unique `(ConnectionId, ProviderMessageId)` index; rows partitioned by month (`domains/messaging/sms.md`) |
| Twice / parallel: the same report delivered twice | Same dedupe key → one update; a repeated `Sent` after `Delivered` changes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TSendOutcome = { Kind: "Accepted"; ProviderMessageId: string } | { Kind: "Rejected"; Code: string } | { Kind: "Ambiguous"; Raw: string }

export function MapReply(Table: Map<string, TSendOutcome["Kind"] | `Rejected:${string}`>, Code: string, MessageId: string | undefined, Raw: string): TSendOutcome {
  const Entry = Table.get(Code)
  if (Entry === "Accepted" && MessageId) return { Kind: "Accepted", ProviderMessageId: MessageId }
  if (Entry?.startsWith("Rejected:")) return { Kind: "Rejected", Code: Entry.slice("Rejected:".length) }
  return { Kind: "Ambiguous", Raw: Raw.slice(0, 500) }
}

SmsRoutes.get("/webhooks/sms/:Provider/:ConnectionId/:PathToken", async (C) => {
  const { Provider, ConnectionId, PathToken } = C.req.param()
  if (!z.uuid().safeParse(ConnectionId).success) return C.body(null, 404)
  const Conn = await FindActiveConnection(Provider, ConnectionId)
  const Given = Buffer.from(PathToken)
  const Expected = Buffer.from(Conn?.Secrets.DlrPathToken ?? "")
  if (!Conn || Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) return C.body(null, 404)
  const Report = Adapters[Provider].ParseReport(C.req.query())
  if (!Report) return C.body(null, 200)
  const [Row] = await db.insert(ProcessedWebhooks)
    .values({ Provider, ConnectionId, TenantId: Conn.TenantId, EventId: `${Report.MessageId}:${Report.Status}:${Report.At}`, Status: "Received" })
    .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (Row) await Boss.send("Sms.ApplyReport", { WebhookId: Row.Id })
  return C.body(null, 200)
})
```

The code table is per provider and lives in its adapter, built from the provider's documentation; the `Raw` snippet is stored with secrets removed. `ParseReport` validates the provider's query or body fields with a Zod schema (ids up to 64 chars, a known status set) and returns `null` for malformed reports, which are counted and alerted. Many providers send reports as `GET` with query parameters, others as `POST`; the adapter declares which. The path token is a secret: the route is excluded from access logs that record full URLs.

## Verify

- [ ] `[M]` A recorded `200` reply with the provider's "insufficient balance" code is stored as rejected, never as sent.
- [ ] `[M]` An Arabic message round-trips intact through the sandbox.
- [ ] `[M]` Logs after a test run contain no provider password or path token.
- [ ] `[S]` A report with a wrong path token returns 404 and changes nothing; a duplicated report updates once.
- [ ] `[A]` A stubbed "unroutable" rejection fails over once; an `Ambiguous` reply does not.

## Pitfalls

- **`if (res.ok) markSent()`** → failed sends counted as delivered, OTP users locked out → the body code table.
- **Treating every unknown code as retryable** → duplicate SMS and double cost → `Ambiguous` waits for reports.
- **Full URLs with credentials in Nginx or app logs** → the account is used by someone else → redaction and POST where possible.

## Related

`domains/messaging/sms.md` · `backend/auth/otp.md` · `security/sms-pumping-otp-fraud.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `security/log-scrubbing-pii.md`
