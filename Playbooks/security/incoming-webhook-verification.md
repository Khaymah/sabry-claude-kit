# Verifying incoming webhooks

- **Situation:** receiving webhooks or callbacks from a payment gateway, shipping carrier, WhatsApp, email provider, GitHub, or a customer's system; "verify the signature", raw body, replayed or forged callbacks, one endpoint for many tenants' provider accounts, rotating a webhook secret.
- **Skip when:** no third party calls us. Deduplication and processing in a job: `backend/reliability/idempotency.md`, `backend/reliability/background-jobs.md`; Paymob, Kashier and Fawry field recipes: `domains/payments-egypt/gateway-checkout.md`; webhooks we send: `backend/reliability/webhooks-outgoing.md`.
- **Decision:** the handler verifies the provider's signature over the raw request bytes with a constant-time compare and a timestamp tolerance before parsing or acting, using the secret of the connection named in the URL path; a provider without signatures is never trusted, its event is confirmed by calling the provider's API. After verification the handler only records the event id and enqueues. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any incoming webhook: raw-body HMAC, constant-time compare, size limit, record and enqueue |
| Standard | Money or several tenants' provider accounts: per-connection secrets, timestamp tolerance, two secrets during rotation, anomaly events |
| Advanced | High volume or high value: provider IP allowlist on top, re-fetch of every money event from the provider API, separate ingress |

## Rules

### Minimum — always, never cut

- Read the body once as bytes (`await C.req.arrayBuffer()`), compute the HMAC over those bytes (or the provider's documented field string), and only then decode and `JSON.parse`. Never verify `JSON.stringify(parsed)`.
- Compare with `timingSafeEqual` on decoded bytes after checking equal length; a missing header, empty signature or wrong length is `401 WEBHOOK_SIGNATURE_INVALID`, never a thrown `RangeError` that becomes `500`.
- Body size is limited before reading (`bodyLimit`, default 1 MB) → `413`.
- Verification happens before any database write that depends on the payload; a failed check writes only a security event with the provider and connection id, never the body.
- The handler does verify, insert into `ProcessedWebhooks` unique on `(TenantId, Provider, ConnectionId, EventId)`, enqueue, answer `200`; no outbound call inside the request (`backend/reliability/idempotency.md`).
- Webhook secrets live in the secret store or encrypted columns, never in code, URLs or logs (`security/secrets.md`); the URL may carry a connection id, never the secret.
- Amounts, statuses and ids in the payload are validated with a schema after verification; a verified but malformed event is recorded and dead-lettered, not retried forever.

### Standard — adds

- One endpoint per provider with the connection in the path (`/webhooks/paymob/:ConnectionId`); the secret is that connection's, and the event's merchant or account id must equal the connection's → mismatch is recorded as an anomaly. The dedupe key includes `ConnectionId`, so a tenant who knows its own secret cannot pre-claim another tenant's event id.
- Where the provider signs a timestamp, reject events older than 5 minutes or more than 1 minute in the future; the server clock is NTP-synced.
- Two secrets valid per connection during rotation (`Current`, `Previous` with an end date).
- Provider sends no signature (or a weak one): treat the payload as a hint; the job fetches the event or transaction from the provider's API with our credentials and acts only on that answer.
- The job loads business records through the connection's tenant (`backend/data/multi-tenancy.md`).

### Advanced — adds

- Provider IP allowlist at Nginx where the provider publishes ranges, in addition to signatures, reviewed when the provider announces changes.
- Every money-moving event is re-fetched from the provider API before the state change, even when signed.
- Webhook ingress runs as its own small service or process with its own rate limits, so a flood cannot starve user traffic.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Body parsed by a JSON middleware and re-serialised before verifying | Never: the route reads raw bytes; a re-serialised body fails verification and is a bug |
| Signature header missing, empty, or hex of a different length | `401 WEBHOOK_SIGNATURE_INVALID`; no exception, no `500` |
| Signature in uppercase hex, or base64 where hex is expected | Decoded per the provider's documented encoding; a wrong encoding fails as `401` |
| Valid signed event replayed 2 hours later | Timestamp outside tolerance → `401`; without a signed timestamp, the unique event id makes it a no-op `200` |
| Cross-tenant: event signed with tenant B's secret sent to tenant A's connection URL | `401`; the secret is chosen by the path's connection |
| Correctly signed event for connection A referencing an order of tenant B | The job loads the order with A's tenant → not found → anomaly event, alert, `200` already answered, no state change |
| Unknown or invalid `ConnectionId` in the path | `404` before reading the body |
| 10 MB body | `413` before the body is read fully |
| Secret rotated while the provider still signs with the old one | `Previous` verifies until its end date, then `401` |
| Data at 100×: 500 events per second after a provider outage | The handler does one HMAC, one insert on the `(Provider, ConnectionId, EventId)` unique index and one enqueue: p95 under 50 ms; jobs drain at their own concurrency |
| Twice / parallel: the same event delivered twice at the same moment | `INSERT … ON CONFLICT DO NOTHING`: one row, one job; both get `200` |
| Tenant B signs, with its own connection's secret, an event whose id equals one tenant A will receive | B's row is keyed by B's `ConnectionId`; A's real event still inserts and runs |
| Old rows: connections created before secrets were encrypted | A migration encrypts them; the verifier reads only the encrypted column |

## Example — Standard, Bun + Hono + Drizzle (timestamp + HMAC-SHA256 scheme)

```ts
export const ProcessedWebhooks = pgTable("ProcessedWebhooks", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Provider: text("Provider").notNull(),
  ConnectionId: uuid("ConnectionId").notNull(),
  EventId: text("EventId").notNull(),
  Type: text("Type"),
  ObjectId: text("ObjectId"),
  Status: text("Status").notNull(),
  Payload: jsonb("Payload"),
  Attempts: integer("Attempts").notNull().default(0),
  LastError: text("LastError"),
  Outcome: text("Outcome"),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
  ProcessedAt: timestamp("ProcessedAt", { withTimezone: true }),
}, (T) => [
  uniqueIndex("ProcessedWebhooksEvent").on(T.TenantId, T.Provider, T.ConnectionId, T.EventId),
  index("ProcessedWebhooksCreated").on(T.CreatedAt),
  index("ProcessedWebhooksReceived").on(T.CreatedAt).where(sql`"Status" = 'Received'`),
])

const ToleranceSeconds = 300

function SignatureMatches(Secret: string, Signed: Buffer, GivenHex: string) {
  const Given = Buffer.from(GivenHex, "hex")
  const Expected = createHmac("sha256", Secret).update(Signed).digest()
  return Given.length === Expected.length && timingSafeEqual(Given, Expected)
}

WebhookRoutes.post("/webhooks/:Provider/:ConnectionId", bodyLimit({ maxSize: 1024 * 1024 }), async (C) => {
  const Provider = C.req.param("Provider")
  const ConnectionId = C.req.param("ConnectionId")
  if (!z.uuid().safeParse(ConnectionId).success) return C.body(null, 404)
  const Connection = await GetConnection(Provider, ConnectionId)
  if (!Connection) return C.body(null, 404)
  const Raw = Buffer.from(await C.req.arrayBuffer())
  const Header = C.req.header("Webhook-Signature") ?? ""
  const Parts = Object.fromEntries(Header.split(",").map((P) => P.split("=", 2)))
  const Timestamp = Number(Parts.t)
  const Now = Math.floor(Date.now() / 1000)
  const Fresh = Number.isInteger(Timestamp) && Timestamp > Now - ToleranceSeconds && Timestamp < Now + 60
  const Signed = Buffer.concat([Buffer.from(`${Parts.t}.`), Raw])
  const Valid = Fresh && typeof Parts.v1 === "string" && Connection.Secrets.some((S) => SignatureMatches(S, Signed, Parts.v1))
  if (!Valid) {
    await LogSecurityEvent(C, "Webhook.SignatureInvalid", { Provider, ConnectionId })
    throw new AppError("WEBHOOK_SIGNATURE_INVALID", 401)
  }
  let Json: unknown = null
  try { Json = JSON.parse(new TextDecoder().decode(Raw)) } catch {}
  const Event = WebhookEnvelope.safeParse(Json)
  if (!Event.success) {
    await RecordMalformedWebhook(Connection, Raw)
    return C.body(null, 200)
  }
  const [Inserted] = await db.insert(ProcessedWebhooks)
    .values({ Provider, EventId: Event.data.Id, ConnectionId, TenantId: Connection.TenantId, Type: Event.data.Type, ObjectId: Event.data.ObjectId, Payload: Event.data, Status: "Received" })
    .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (Inserted) await Boss.send("Webhooks.Process", { WebhookId: Inserted.Id })
  return C.body(null, 200)
})
```

`ProcessedWebhooks` is the one shared definition: the inbox consumers (`backend/reliability/inbox-exactly-once-consumers.md`), `integrations/stripe.md`, `integrations/shopify-sync.md` and the webhook-silence monitor (`CreatedAt` index) all use these columns; `Type` and `ObjectId` are the provider's event type and object id when the envelope has them. The unique key is `(Provider, ConnectionId, EventId)` with `TenantId` in front, as every tenant unique key. If the process dies between the insert and `Boss.send`, a sweeper re-enqueues rows still `Received` after a minute (`backend/reliability/outbound-calls.md`). `Connection.Secrets` holds the decrypted current and previous secrets still inside their validity window. `WebhookEnvelope` validates `Id` (string, max 255), optional `Type` and `ObjectId` (max 255) and the fields the job needs, so `Payload` holds validated JSON (the 1 MB body limit bounds it); a parse failure after a valid signature goes to a dead-letter row (`RecordMalformedWebhook`, tenant and connection set) and is answered `200` so the provider stops retrying. Paymob signs a concatenation of chosen fields with HMAC-SHA512, not the raw body: build `Signed` from those fields in the documented order.

Other stacks: Stripe's `stripe.webhooks.constructEvent(RawBody, Header, Secret)` does the same; Express needs `express.raw({ type: "application/json" })` on the webhook route only; Next.js route handlers read `await req.arrayBuffer()`.

## Verify

- [ ] `[M]` A request with the body changed by one byte returns 401 and writes nothing to `ProcessedWebhooks`.
- [ ] `[M]` A signature header of the wrong length returns 401, not 500.
- [ ] `[M]` The same valid event sent three times creates one row and one job, three `200`s.
- [ ] `[S]` An event signed 10 minutes ago returns 401.
- [ ] `[S]` During rotation, events signed with either secret verify; after the end date the old one fails.
- [ ] `[A]` A money event whose provider API status differs from the payload does not change the order.

## Pitfalls

- **Global `express.json()` or a body-parsing middleware before the webhook route** → raw bytes lost → raw body on that route.
- **`Signature === Expected`** → timing leak → `timingSafeEqual` with a length check.
- **One global secret for every tenant's connection** → one leaked secret forges events for all → per-connection secrets.
- **Trusting an unsigned callback's `status=paid`** → forged payments → confirm through the provider API.

## Related

`backend/reliability/idempotency.md` · `domains/payments-egypt/gateway-checkout.md` · `backend/auth/api-keys.md` · `security/timing-attacks-comparisons.md` · `security/secrets.md` · `integrations/per-tenant-connections-credentials.md` · `backend/reliability/inbox-exactly-once-consumers.md`
