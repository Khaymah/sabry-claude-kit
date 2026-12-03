# Paymob specifics

- **Situation:** integrating Paymob (Accept) in Egypt or the Gulf: Intention API, Unified Checkout, "HMAC mismatch", "Integration ID does not exist", callbacks arriving twice or after a refund, sandbox versus live integration ids, inquiry by `merchant_order_id`, a client with accounts in two countries.
- **Skip when:** the gateway is another one. The provider-neutral rules (amount from our order, paid only by a verified callback, attempt rows, state transitions) are `domains/payments-egypt/gateway-checkout.md`; refunds `domains/payments-egypt/gateway-refunds-voids.md`; saved cards `domains/payments-egypt/saved-cards-tokenization.md`. This file is only what is specific to Paymob.
- **Decision:** one Paymob `Connections` row per merchant account, region and mode, holding the secret key, public key, API key, HMAC secret and the allowed integration ids; intentions are created server-side with `special_reference` = our unique attempt id, the processed callback is verified with HMAC-SHA512 over Paymob's 20 documented fields in their fixed order, and the job confirms through the transaction inquiry API before a money transition. Endpoints and fields below were read from Paymob's developer docs in late 2026 and change: confirm every one in the current docs and sandbox. Names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One merchant account, cards and wallets through Unified Checkout |
| Standard | Production: per-connection credentials, inquiry-based confirmation, refunds, mode checks |
| Advanced | Several regions or merchant accounts, saved cards, subscriptions, daily settlement matching |

## Rules

### Minimum — always, never cut

- Accounts are per region (Paymob has no global account); each region has its own host (Egypt `accept.paymob.com`; KSA, UAE and Oman have their own). The connection stores the region; test and live share the regional host and differ by keys and integration ids.
- Credentials and where they go: secret key in `Authorization: Token <secret key>` for intention, refund, void and capture; public key only in the browser (Unified Checkout URL or Pixel); API key only to get an auth token (`POST api/auth/tokens`) for inquiry, QuickLink and subscription APIs; HMAC secret only for verifying callbacks.
- Create the intention with `POST v1/intention/`: `amount` in cents (EGP piasters, our `TotalMinor`), `currency` matching the integration, `payment_methods` as **integer** integration ids of the connection's mode, `items` whose amounts sum exactly to `amount` (item `name` ≤ 50 chars), `billing_data` with `phone_number`, `special_reference` = our `PaymentAttempts.MerchantOrderId`, `notification_url` with our connection id in the path. The docs say `notification_url` applies to card integration ids only: for other methods set the integration's callback URL in the dashboard to the same per-connection path.
- The browser gets only `clientSecret` and the public key, and goes to `https://accept.paymob.com/unifiedcheckout/?publicKey=…&clientSecret=…` (regional host).
- The processed callback (`POST`, JSON) is the only server truth; the response callback (`GET` redirect with query parameters) only drives the "processing" page.
- HMAC: take, in this order, `amount_cents`, `created_at`, `currency`, `error_occured`, `has_parent_transaction`, `obj.id`, `integration_id`, `is_3d_secure`, `is_auth`, `is_capture`, `is_refunded`, `is_standalone_payment`, `is_voided`, `order.id`, `owner`, `pending`, `source_data.pan`, `source_data.sub_type`, `source_data.type`, `success` (the GET variant uses `id` and `order_id`), concatenate their values with no separator (booleans as `true`/`false`), HMAC-SHA512 with the HMAC secret, compare in constant time with the `hmac` **query parameter**, hex-decoded.
- After the HMAC passes, `owner` must equal the connection's merchant id and `integration_id` must be one of the connection's ids for its mode; otherwise anomaly, no state change.
- Card token callbacks have their own HMAC field list: a separate verifier, never the transaction one.

### Standard — adds

- Dedupe key: Paymob sends new callbacks for the same transaction id after refund, void or capture, so `EventId` = `<obj.id>:<success>:<pending>:<is_voided>:<is_refunded>:<refunded_amount_cents>:<captured_amount>`; the job is idempotent on our target state anyway.
- Before a paid, refunded or voided transition, the job calls `POST api/ecommerce/orders/transaction_inquiry` (auth token plus `merchant_order_id`) or the inquiry by transaction id, and applies that answer; the auth token is cached per connection for less than its validity.
- `special_reference` is unique per intention: a new amount or retry is a new attempt row and a new reference; a stale attempt can never mark a changed order paid.
- Map errors at the adapter: `404` "Integration ID/Name does not exist" (wrong mode, string id, foreign id) → `PROVIDER_CONFIG_INVALID`, alert, no retry; `400` field errors → `PROVIDER_REJECTED` with the field.
- Refund: `POST api/acceptance/void_refund/refund` with `transaction_id` and `amount_cents`; over the remaining amount is `400` from Paymob, so check ours first (`domains/billing/refunds.md`); "insufficient balance" leaves our refund `Retryable`, not failed. The parent transaction's later callback carries `is_refunded: true` and the cumulative `refunded_amount_cents`.
- Some methods have live integration ids only (Apple Pay, Google Pay, bank installments per the docs): test them with a small live amount and an immediate refund, behind a staff flag.
- `expiration` (seconds) is set on the intention to match our attempt expiry, so an abandoned attempt cannot be paid hours later.
- No rate limits are published in the docs we read: keep one concurrency limit per connection and treat `429` as retryable.

### Advanced — adds

- Settlement files matched by transaction id (`domains/fintech/reconciliation.md`), gross versus net of Paymob's fees per the contract.
- Saved cards and MIT charges through Paymob's token flows (`domains/payments-egypt/saved-cards-tokenization.md`); subscription callbacks have their own HMAC recipe.
- A multi-region client has one connection per region; the checkout picks the connection by the order's country, never by the customer's input.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `payment_methods: ["4723313"]` (string) or a live id with a test secret key | Paymob rejects it (seen as `404` "Integration ID does not exist"; confirm in the sandbox) → `PROVIDER_CONFIG_INVALID`, alert, checkout shows "payment unavailable"; no retry loop |
| Items sum 9,950 piasters, `amount` 10,000 | Never sent: the adapter builds items from our order lines with the remainder on the last line, or one summary item |
| HMAC computed over `JSON.stringify` of the body or with `True` instead of `true` | Mismatch → `401`; the verifier reads fields from the parsed body but signs the documented string format |
| `hmac` query parameter missing or not 128 hex chars | `401 WEBHOOK_SIGNATURE_INVALID`, no exception |
| Valid callback whose `owner` is another merchant id | Anomaly, `200`, no change; tenant comes from the URL's connection |
| Response callback says `success=true`, processed callback never arrives | Page polls our status; after 15 minutes the inquiry by `merchant_order_id` resolves the attempt |
| Partial refund twice on one transaction | Two callbacks with different `refunded_amount_cents` → two event ids; the inquiry answer is applied; refund rows unchanged by the callback itself |
| Callback for a test transaction reaching a live connection | `integration_id` not in the live set → anomaly, no change |
| Customer pays an intention after our attempt expired | Paymob `expiration` refused it; if a success still arrives, attempt `PaidOnClosedOrder` and refund path (`domains/payments-egypt/gateway-checkout.md`) |
| Data at 100×: 3,000 callbacks per minute after a Paymob incident | Handler: one HMAC, one insert, one enqueue; inquiries paced per connection by the job queue; auth token reused |
| Twice / parallel: the same processed callback delivered twice at once | Same event id → one `ProcessedWebhooks` row, one job; both answered `200` |

## Example — Standard, Bun + Hono

```ts
const HmacPaths = ["amount_cents", "created_at", "currency", "error_occured", "has_parent_transaction", "id", "integration_id",
  "is_3d_secure", "is_auth", "is_capture", "is_refunded", "is_standalone_payment", "is_voided", "order.id", "owner", "pending",
  "source_data.pan", "source_data.sub_type", "source_data.type", "success"]

function Pick(Obj: Record<string, unknown>, Path: string): string {
  const Value = Path.split(".").reduce<unknown>((V, K) => (V && typeof V === "object" ? (V as Record<string, unknown>)[K] : undefined), Obj)
  return Value === undefined || Value === null ? "" : String(Value)
}

export function PaymobProcessedHmacValid(Body: { obj?: Record<string, unknown> }, GivenHex: string, Secret: string) {
  if (!Body.obj || !/^[0-9a-f]{128}$/i.test(GivenHex)) return false
  const Signed = HmacPaths.map((P) => Pick(Body.obj!, P)).join("")
  const Expected = createHmac("sha512", Secret).update(Signed).digest()
  return timingSafeEqual(Buffer.from(GivenHex, "hex"), Expected)
}

export async function CreatePaymobIntention(Conn: TConnection, Attempt: TPaymentAttempt, Lines: TIntentionItem[]) {
  const Res = await OutboundFetch(`${Conn.Config.BaseUrl}/v1/intention/`, {
    Provider: "Paymob", method: "POST", TimeoutMs: 10_000,
    headers: { Authorization: `Token ${Conn.Secrets.SecretKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: Number(Attempt.AmountMinor), currency: Attempt.Currency, payment_methods: Conn.Config.IntegrationIds,
      items: Lines, billing_data: Attempt.BillingSnapshot, special_reference: Attempt.MerchantOrderId,
      expiration: 1800, notification_url: `${PublicBaseUrl()}/webhooks/paymob/${Conn.Id}`,
    }),
  })
  if (Res.status === 404) throw new AppError("PROVIDER_CONFIG_INVALID", 502, { Provider: "Paymob" })
  if (!Res.ok) throw new AppError("PROVIDER_REJECTED", 502, { Provider: "Paymob", Status: Res.status })
  return PaymobIntention.parse(await Res.json())
}
```

`obj.id` is read as `id` inside `obj`, and `order.id` as the nested order's id. The body is parsed before this check only to read field values; nothing is written before it passes, and the route still caps the body size and answers `401` on failure. `Conn.Config.IntegrationIds` are integers validated at connection time; `PaymobIntention` is a Zod schema that keeps `client_secret`, the intention id and the Paymob order id. The intention call is not retried automatically (`Idempotent` unset): an ambiguous failure is resolved by inquiry with the same `special_reference` before a new attempt.

## Verify

- [ ] `[M]` Paymob's documented sample callback produces the documented HMAC; changing `amount_cents` by 1 fails it.
- [ ] `[M]` The redirect (`GET`) callback alone never marks an order paid.
- [ ] `[S]` A callback whose `owner` differs from the connection's merchant id changes nothing.
- [ ] `[S]` Two partial refunds produce two recorded events and the final refunded total from the inquiry.
- [ ] `[A]` A settlement file of a test day matches every paid attempt.

## Pitfalls

- **One HMAC verifier for transaction and card-token callbacks** → token callbacks always fail or are trusted unverified → one verifier per callback type.
- **Dedupe on `obj.id` alone** → refund and void callbacks of a paid transaction are dropped → include the state flags.
- **Integration ids as strings or of the other mode** → "does not exist" in production → integers per mode, checked at connection time.
- **`special_reference` reused across attempts** → duplicates rejected or a stale attempt pays → one per attempt.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/payments-egypt/saved-cards-tokenization.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `domains/fintech/reconciliation.md`
