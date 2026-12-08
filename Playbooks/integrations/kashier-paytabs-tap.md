# Kashier, PayTabs and Tap

- **Situation:** integrating Kashier (Egypt), PayTabs (Egypt and the Gulf) or Tap (Gulf, some Egypt merchants): order hash for the hosted page, "invalid hash", callback or IPN signature fails, amounts in decimals, the wrong regional endpoint, a client moving from one of them to Paymob, one codebase serving several of these gateways.
- **Skip when:** the gateway is Paymob (`integrations/paymob-specifics.md`) or Stripe (`integrations/stripe.md`). The provider-neutral checkout and paid transition: `domains/payments-egypt/gateway-checkout.md`; refunds: `domains/payments-egypt/gateway-refunds-voids.md`.
- **Decision:** each gateway is its own adapter behind the same payment port, with its own signature verifier and its own amount converter: Kashier signs selected fields (`signatureKeys`) with HMAC-SHA256 under the Payment API Key in `x-kashier-signature`; PayTabs signs the raw IPN body with HMAC-SHA256 under the profile's server key in a `Signature` header and must be called on the profile's regional host; Tap sends a `hashstring` header over `x_`-prefixed charge fields with amounts formatted to the currency's decimals. Amounts cross the adapter as decimal strings only and are compared to our minor units after conversion. Recipes were read from each provider's docs in late 2026: confirm them in the current docs and sandbox; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One of the three, hosted page, verified server callback |
| Standard | Production: per-connection secrets, status inquiry before money transitions, refunds, mode checks |
| Advanced | Several of them behind one port, routing per method or country, settlement matching per gateway |

## Rules

### Minimum — always, never cut

- Kashier order hash (hosted page): HMAC-SHA256, hex, of the path `/?payment=<mid>.<orderId>.<amount>.<currency>` (plus `.<customerReference>` when used) with the Payment API Key, computed on our server from our order; test the implementation with the sample vector in Kashier's hashing docs before going live.
- Kashier webhooks: sort `data.signatureKeys` alphabetically, build `key=value` pairs from `data` with only the values URL-encoded, join with `&`, HMAC-SHA256 with the Payment API Key (not the Secret Key), compare hex (case-insensitive, constant time) with `x-kashier-signature`. Act on `status`, `amount`, `currency` and `merchantOrderId` only when each is listed in `signatureKeys`.
- PayTabs: every API call goes to the host of the profile's region (`https://secure-egypt.paytabs.com` for Egypt; other regions have their own); a wrong host fails authentication. The server key goes in the `authorization` header; `profile_id` and `cart_id` in the body.
- PayTabs IPN and callback: HMAC-SHA256 of the **raw** body with the profile's server key, lowercase hex, compared with the `Signature` header in constant time. The browser return post is signed differently and is a hint only; PayTabs notes that PayLinks and dashboard invoices may sign with another key than the profile's, so test each channel you use.
- Tap: `Authorization: Bearer <secret key>`; webhook `hashstring` = HMAC-SHA256 with the secret key over `x_id<id>x_amount<amount>x_currency<currency>x_gateway_reference<ref>x_payment_reference<ref>x_status<status>x_created<created>` for charges, authorizes and refunds (`created` is `transaction.created` for charges and authorizes, the refund's own `created` for refunds; invoices use their own list), with `amount` formatted to 2 decimals for EGP, SAR, AED, USD and 3 for KWD, BHD, OMR, JOD, and an empty value when `gateway_reference` is missing.
- All three take or return amounts in major units: the adapter formats `TotalMinor` with the currency exponent (`backend/data/money.md`) and parses responses back with `ToMinor`; a value with more decimals than the currency allows is a mismatch, never rounded.
- Our unique attempt id is the provider's order reference (`merchantOrderId` for Kashier, `cart_id` for PayTabs (length limit per its docs), our reference fields for Tap); one per attempt, never reused for a changed amount.

### Standard — adds

- Before a paid, refunded or voided transition, the job confirms with the gateway's status or query API using our credentials, then applies the provider-neutral transition; a signed callback alone is enough only where the owner accepts that risk for low amounts.
- Kashier: events (`pay`, `authorize`, `capture`, `refund`, `partial_refund`, `void`, `reject`, `reversal`) are retried while unacknowledged; answer `200` with no body after recording, or `409` for one already processed (Kashier counts both as acknowledged). Dedupe on `transactionId` plus `status`. Each webhook is configured per mode (`test` or `live`); the connection's mode must match.
- PayTabs: dedupe on `tran_ref` plus the response status; `tran_type` (`sale`, `auth`, `capture`, `refund`, `void`) decides the transition. Retries of failed IPNs are not clearly documented: the 15-minute inquiry job is mandatory.
- Tap: dedupe on the charge id plus `status`; Tap's webhook must reach a public URL, so local tests use a tunnel.
- Secrets per connection (`integrations/per-tenant-connections-credentials.md`): Kashier MID, Payment API Key and Secret Key; PayTabs profile id, region and server key (the client key is only for the browser); Tap secret and publishable keys. Test and live are separate connections.
- Provider errors map to our codes at the adapter (`PAYMENT_DECLINED`, `PROVIDER_REJECTED`, `PROVIDER_UNAVAILABLE`); a hash error from Kashier (`INVALID_HASH_CHECK`) is a configuration bug: alert, no retry.

### Advanced — adds

- One payment port, adapters chosen per connection; the checkout never branches on gateway names.
- Routing by method or currency (PayTabs for KSA cards, Kashier for Egyptian wallets) is configuration with a fallback order, never a code change.
- Settlement files per gateway into `SettlementLines`, matched by the provider reference (`domains/fintech/reconciliation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Kashier webhook where `amount` is not in `signatureKeys` | Amount treated as unsigned: the job reads it from the status API before acting |
| Kashier hash computed with the Secret Key instead of the Payment API Key | Every webhook fails → `401` and an alert after 5 failures in 10 minutes; a configuration test on connect catches it first |
| PayTabs call for a KSA profile sent to the Egypt host | Authentication error mapped to `PROVIDER_CONFIG_INVALID`; connection region fixed, no retry storm |
| PayTabs IPN body re-serialised by a JSON middleware before hashing | Signature mismatch → `401`; the route reads raw bytes |
| Tap charge in KWD `12.5` | Formatted `12.500` in the hashstring; parsed to `12500` minor units; compared with our order |
| Tap webhook with no `gateway_reference` | Empty value in that slot; the hash still verifies |
| Callback amount `150.00` EGP for an order of `15000` piasters | Match; `150.001` is a mismatch flag, never rounded |
| Cross-tenant: a signed callback for merchant A posted to merchant B's connection URL | Signature fails under B's key → `401`; nothing recorded beyond a security event |
| Test-mode event reaching a live connection | Mode mismatch recorded as an anomaly; no state change |
| Data at 100×: 2,000 callbacks per minute across three gateways | Per-gateway handlers each do one verify, one insert, one enqueue; status inquiries paced per connection |
| Twice / parallel: the same Kashier event delivered twice at once | One `ProcessedWebhooks` row on `(Provider, ConnectionId, EventId)`; the loser of the insert answers `409`, Kashier stops |

## Example — Standard, TypeScript

```ts
export function KashierSignatureValid(Data: Record<string, unknown>, Header: string, PaymentApiKey: string) {
  const Keys = z.array(z.string().max(64)).max(50).safeParse(Data.signatureKeys)
  if (!Keys.success || !/^[0-9a-f]{64}$/i.test(Header)) return false
  const Payload = [...Keys.data].sort().map((K) => `${K}=${encodeURIComponent(String(Data[K] ?? ""))}`).join("&")
  const Expected = createHmac("sha256", PaymentApiKey).update(Payload).digest()
  return timingSafeEqual(Buffer.from(Header.toLowerCase(), "hex"), Expected)
}

export function PayTabsSignatureValid(Raw: Buffer, Header: string, ServerKey: string) {
  if (!/^[0-9a-f]{64}$/i.test(Header)) return false
  return timingSafeEqual(Buffer.from(Header.toLowerCase(), "hex"), createHmac("sha256", ServerKey).update(Raw).digest())
}

export function TapHashValid(Charge: TTapCharge, Header: string, SecretKey: string) {
  if (!/^[0-9a-f]{64}$/i.test(Header)) return false
  const Amount = MinorToDecimalString(Charge.AmountMinor, Charge.Currency)
  const Signed = `x_id${Charge.Id}x_amount${Amount}x_currency${Charge.Currency}x_gateway_reference${Charge.GatewayReference ?? ""}` +
    `x_payment_reference${Charge.PaymentReference ?? ""}x_status${Charge.Status}x_created${Charge.Created}`
  return timingSafeEqual(Buffer.from(Header.toLowerCase(), "hex"), createHmac("sha256", SecretKey).update(Signed).digest())
}
```

`MinorToDecimalString` (`backend/data/money.md`) turns minor units into the decimal string with the currency's exponent (the inverse of `ToMinor`), so the Tap amount is formatted exactly as Tap expects. `TTapCharge` is built from the parsed webhook body (charge id, `transaction.created`, references) after a Zod check with length limits. Kashier's `encodeURIComponent` must produce the same encoding Kashier uses (its sample shows `%20` for a space and `%7C` for `|`); keep the documented sample payload as a unit test. Each verifier runs in its route before any write; failures return `401` and log only the provider and connection id.

## Verify

- [ ] `[M]` Kashier's documented hash sample (`/?payment=mid-0-1.99.20.EGP` with key `11111`) yields `606a8a1307d64caf4e2e9bb724738f115a8972c27eccb2a8acd9194c357e4bec`.
- [ ] `[M]` A PayTabs IPN with one byte changed returns 401; a Tap webhook with the amount `12.5` instead of `12.500` for KWD fails.
- [ ] `[S]` A signed success callback whose status API answer is "failed" does not mark the order paid.
- [ ] `[S]` A test-mode Kashier event sent to a live connection changes nothing.
- [ ] `[A]` Switching an Egyptian card route from Kashier to PayTabs is a configuration change with passing contract tests.

## Pitfalls

- **One "gateway HMAC" helper for all three** → each signs a different string with a different key → one verifier per gateway, with its documented sample as a test.
- **Sending minor units to a major-unit API** → the customer is charged 100× → convert in the adapter, test with a non-round amount.
- **Hard-coding the PayTabs Egypt host** → a Gulf profile cannot authenticate → region on the connection.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `backend/data/money.md` · `domains/fintech/reconciliation.md`
