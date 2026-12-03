# Apple Pay and Google Pay

- **Situation:** "add Apple Pay / Google Pay to checkout", the Apple Pay button does not appear, domain verification fails, it works in test but not live, wallet payments through Paymob, Stripe, PayTabs or Tap, a mobile app selling physical goods versus digital unlocks.
- **Skip when:** digital goods or features sold inside an iOS or Android app: those go through the stores' in-app purchase (`mobile/in-app-purchases.md`). Card checkout rules that wallets inherit: `domains/payments-egypt/gateway-checkout.md`.
- **Decision:** wallets are a payment method of the card gateway we already use: the gateway decrypts the wallet token, we never do; the amount shown in the wallet sheet and sent with the token comes from our server's payment attempt; the order is paid only by the same verified callback or status inquiry as a card. Apple Pay needs each web domain verified with the file Apple or the gateway gives us, served exactly at `/.well-known/apple-developer-merchantid-domain-association`; Google Pay uses `PAYMENT_GATEWAY` tokenization with the gateway's `gateway` and `gatewayMerchantId`. Wallet rules come from Apple, Google and the gateway's current docs (checked late 2026): confirm each with the gateway, which decides most of the flow; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Wallet buttons on the gateway's hosted page (nothing on our domain) |
| Standard | Wallet buttons on our own checkout page: domain verification, eligibility checks, server-side token forwarding |
| Advanced | Several gateways or domains, mobile apps with native wallet sheets, wallet-specific reporting |

## Rules

### Minimum — always, never cut

- Prefer the gateway's hosted page or SDK with wallets enabled; it keeps the token flow and most PCI scope on the gateway.
- The amount, currency and our attempt reference are read from our `PaymentAttempts` row on the server; the browser receives a ready request object and never chooses the amount.
- The wallet token is sent once from the browser to our server, forwarded unchanged to the gateway in the same request, and never logged, stored or put in a job payload.
- A wallet "success" in the browser is a hint; the order follows the gateway's verified callback like any card payment.
- Show a wallet button only when the device says it can pay (`ApplePaySession.canMakePayments()` / `PaymentRequest`, Google's `isReadyToPay`), and always keep the card form as a fallback: in-app browsers (social apps) often cannot show wallets.

### Standard — adds

- Apple Pay on the web: every domain and subdomain that shows the button (apex and `www` separately, each tenant domain in white-label) hosts the domain-association file at `/.well-known/apple-developer-merchantid-domain-association` over HTTPS with a `200`, no redirect, then is registered with Apple through the gateway's dashboard or API, or through our own Apple Merchant ID when we integrate directly.
- One gateway per domain for Apple Pay: two gateways hand out different association files for the same path, and only one can be served.
- When we integrate Apple Pay directly, merchant validation is a server-to-server call from our backend with our merchant identity certificate; the certificate and its key live in the secret store and are renewed before expiry with a dated reminder (`devops/cert-renewal.md`).
- Google Pay request: `apiVersion: 2`, `apiVersionMinor: 0`, `tokenizationSpecification: { type: "PAYMENT_GATEWAY", parameters: { gateway, gatewayMerchantId } }` with the values the gateway documents, `transactionInfo` with `totalPriceStatus: "FINAL"` and `totalPrice` as a decimal string formatted from our minor units.
- Google Pay environment `TEST` returns test tokens the live gateway rejects; `PRODUCTION` needs the merchant id and approval from Google's Pay & Wallet Console (check Google's current go-live steps). Environment and merchant id come from the connection's mode, never from a front-end constant.
- Some gateways issue wallet integration ids only in live mode (check yours; Paymob's docs have said so for Apple Pay): go-live testing uses a small real amount refunded immediately, behind a staff-only flag.
- Card brands, `PAN_ONLY` versus `CRYPTOGRAM_3DS` and whether the gateway adds 3-D Secure for `PAN_ONLY` tokens are the gateway's rules: write them in the adapter's notes, test both on a real device.
- Refunds go back through the gateway to the underlying card; the refund code path is the card one (`domains/payments-egypt/gateway-refunds-voids.md`).

### Advanced — adds

- Native apps use the gateway's mobile SDK wallet sheet; the app asks our server for the attempt first, exactly like web.
- Report conversion per method (`Wallet = ApplePay | GooglePay | Card`) from the gateway's response, not from which button was clicked.
- A white-label tenant domain is verified as part of onboarding; checkout hides Apple Pay until its verification status is `Verified`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Association file served through a `301` from apex to `www` | Apple verification fails; Nginx serves the file directly on each host with `200` |
| New subdomain `shop.client.com` added later | Apple Pay hidden there until the file is served and the domain registered; card checkout unaffected |
| Customer changes shipping after the wallet sheet opened | The sheet's shipping callback asks our server for a new total; a changed total creates a new attempt; the old token cannot pay the new amount |
| Browser sends a token with an amount field edited | Ignored: our server forwards the token with the attempt's amount; the gateway's amount is compared on callback |
| `TEST` environment token reaching the live gateway | Gateway rejects it → `PAYMENT_DECLINED` with a configuration alert; production uses the connection's mode |
| Wallet button inside a social app's in-app browser | `canMakePayments` false → only the card form; no broken button |
| Token logged by an error handler | Never: the route strips the token from error context; a log grep after tests finds none |
| Cross-tenant: tenant A's checkout page posts a token to tenant B's attempt id | Attempt loaded with A's tenant → `404`; nothing sent to the gateway |
| Data at 100×: 40% of 10k orders a day paid by wallet | Same path as cards: one attempt row, one gateway call, one callback each; no extra provider calls per wallet |
| Twice / parallel: double tap on the wallet sheet's pay button | The attempt row is locked and reused (`domains/payments-egypt/gateway-checkout.md`); the second token post loses the conditional `Pending` → `Submitted` update → `409 PAYMENT_ATTEMPT_ALREADY_SUBMITTED`; one gateway call, one charge |

## Example — Standard, Bun + Hono

```ts
CheckoutRoutes.post("/orders/:OrderId/google-pay-request", async (C) => {
  const Auth = C.get("Auth")
  const OrderId = z.uuid().safeParse(C.req.param("OrderId"))
  if (!OrderId.success) throw new AppError("ORDER_NOT_FOUND", 404)
  const Attempt = await StartOrReuseAttempt(Auth, OrderId.data, "GooglePay")
  const Conn = await LoadConnection(Auth.TenantId, Attempt.ConnectionId)
  const Request = {
    apiVersion: 2,
    apiVersionMinor: 0,
    allowedPaymentMethods: [{
      type: "CARD",
      parameters: { allowedAuthMethods: Conn.Config.GooglePayAuthMethods, allowedCardNetworks: Conn.Config.GooglePayNetworks },
      tokenizationSpecification: { type: "PAYMENT_GATEWAY", parameters: { gateway: Conn.Config.GooglePayGateway, gatewayMerchantId: Conn.Config.GooglePayGatewayMerchantId } },
    }],
    merchantInfo: { merchantId: Conn.Config.GooglePayMerchantId, merchantName: Conn.Config.DisplayName },
    transactionInfo: { totalPriceStatus: "FINAL", totalPrice: MinorToDecimalString(Attempt.AmountMinor, Attempt.Currency), currencyCode: Attempt.Currency, countryCode: "EG" },
  }
  return C.json({ Request, Environment: Conn.Mode === "Live" ? "PRODUCTION" : "TEST", AttemptId: Attempt.Id })
})

CheckoutRoutes.post("/payment-attempts/:AttemptId/wallet-token", bodyLimit({ maxSize: 64 * 1024 }), async (C) => {
  const Auth = C.get("Auth")
  const AttemptId = z.uuid().safeParse(C.req.param("AttemptId"))
  if (!AttemptId.success) throw new AppError("PAYMENT_ATTEMPT_NOT_FOUND", 404)
  const Body = z.object({ Token: z.string().min(1).max(32_000) }).parse(await C.req.json())
  const Attempt = await LoadOwnAttempt(Auth, AttemptId.data)
  if (!Attempt) throw new AppError("PAYMENT_ATTEMPT_NOT_FOUND", 404)
  const Claimed = await ClaimPendingAttempt(Auth.TenantId, Attempt.Id)
  if (!Claimed) throw new AppError("PAYMENT_ATTEMPT_ALREADY_SUBMITTED", 409)
  const Result = await Gateways[Attempt.Provider].PayWithWalletToken(Attempt, Body.Token)
  return C.json({ Status: Result.Pending ? "Processing" : "Submitted" })
})
```

The request is a `POST` because it creates or reuses an attempt; the front end passes `Request` to the Google Pay client and keeps `AttemptId`. `StartOrReuseAttempt` is the locked attempt logic of `domains/payments-egypt/gateway-checkout.md` and checks the order belongs to the caller's tenant and customer; `LoadOwnAttempt` does the same for the attempt (another tenant's id → `404`). `ClaimPendingAttempt` is `UPDATE … SET "Status" = 'Submitted' WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Pending' RETURNING`, committed before the gateway call, so a second token gets `409`; a `Submitted` attempt is resolved by the callback or the 15-minute inquiry, and a new tap starts a new attempt. `countryCode` is the merchant's country from configuration in a multi-country project. The adapter's `PayWithWalletToken` uses the gateway's documented wallet endpoint; the response is never treated as "paid", which still waits for the callback. `MinorToDecimalString` (`backend/data/money.md`) is the inverse of `ToMinor`.

Other stacks: Nginx serves the Apple file with `location = /.well-known/apple-developer-merchantid-domain-association { alias /srv/apple/<domain>.txt; default_type text/plain; }` per server block, no redirect.

## Verify

- [ ] `[M]` The wallet request's amount equals the attempt's amount; changing it in the browser does not change what the gateway charges.
- [ ] `[M]` No wallet token appears in logs, job payloads or the database after an end-to-end test.
- [ ] `[S]` `curl -I https://<each domain>/.well-known/apple-developer-merchantid-domain-association` returns `200` with no redirect.
- [ ] `[S]` A sandbox connection renders `TEST`, a live one `PRODUCTION` with the configured merchant id.
- [ ] `[A]` A new white-label domain shows Apple Pay only after its verification is recorded.

## Pitfalls

- **Decrypting Apple Pay tokens ourselves "to save a fee"** → full PCI scope and key management → let the gateway decrypt.
- **Marking the order paid when the wallet sheet closes with success** → paid orders without money when the gateway later declines → callback only.
- **Hard-coding `environment: "TEST"` in the front end** → live checkout silently fails → mode from the connection.

## Related

`domains/payments-egypt/gateway-checkout.md` · `integrations/paymob-specifics.md` · `integrations/stripe.md` · `mobile/in-app-purchases.md` · `frontend/payment-return-ui.md` · `devops/nginx-tls.md`
