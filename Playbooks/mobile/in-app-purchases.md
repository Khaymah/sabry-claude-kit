# In-app purchases and subscriptions

- **Situation:** selling a premium plan, coins, credits or unlocks inside an iOS or Android app, Apple / Google subscriptions, "restore purchases", the store refunded a user, "paid but the feature is still locked", receipts and server verification.
- **Skip when:** physical goods or real-world services (orders, rides, bookings): stores allow a payment gateway there (`domains/payments-egypt/gateway-checkout.md`). Digital content and features used inside the app must go through the store's billing in most cases; check the current store rules for the product.
- **Decision:** the server is the source of truth for entitlements: the app sends the store's signed transaction (StoreKit 2 JWS) or purchase token (Google Play) to our API, which verifies it with the store, records it unique by store transaction id, grants the entitlement in the same transaction, and only then lets the app finish or acknowledge it; store server notifications (App Store Server Notifications V2, Google RTDN) drive renewals, refunds and revocations.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One non-consumable unlock or a few consumables, server verification |
| Standard | Subscriptions, store notifications, refunds, restore, production |
| Advanced | Cross-platform entitlements with web billing, offers, family sharing, reconciliation with store reports |

## Rules

### Minimum — always, never cut

- Never grant from the client's "purchase succeeded" callback; grant only after server verification.
- `StorePurchases` unique on `(Store, TransactionId)`: Apple `transactionId` (each renewal has its own; `originalTransactionId` links them); Google `orderId` (renewals get `..0`, `..1` suffixes), or the `purchaseToken` when there is no `orderId` (promo codes). A second report of the same purchase is a no-op that returns the current entitlements. This key has no `TenantId` on purpose: a store transaction is granted once in the whole system, so a receipt replayed under another tenant hits the same row.
- Purchases are bound to our user: Apple `appAccountToken` and Google `obfuscatedExternalAccountId` set to the user's UUID at purchase; a verified purchase whose token names another user is not granted (`409`) and is logged.
- Product ids map to entitlements in a server-side allow-list; unknown products are rejected (`422`); the price recorded comes from store data (Apple's signed transaction `price` in milli-units plus `currency`; Google from the Play order or the product's configured price), never from the client.
- Verification uses the current APIs: Apple App Store Server API with the StoreKit 2 signed transaction (the legacy `verifyReceipt` endpoint is deprecated); Google Play Developer API `purchases.products` for one-time products and `purchases.subscriptionsv2` for subscriptions.
- Google purchases are acknowledged by the server after granting (unacknowledged purchases are refunded after 3 days); Apple transactions are finished by the app only after the server answers.
- Store notifications are verified (Apple App Store Server Notifications V2: the `signedPayload` JWS and its certificate chain; Google RTDN: a Pub/Sub push subscription with its OIDC token checked) and deduplicated (`notificationUUID` for Apple, the Pub/Sub `messageId` for Google; `backend/reliability/idempotency.md`), then processed in a job.
- A Google RTDN carries only the purchase token and a notification type: the job always fetches the current state from the Play Developer API before changing an entitlement. Apple V2 payloads carry signed transaction and renewal info, verified like any signed transaction.
- Only completed purchases are granted: Google `purchaseState = 0` (pending cash or carrier payments, common in Egypt, are `2` and wait for the RTDN), Apple transactions without `revocationDate`. Sandbox transactions on the production server are granted only to accounts flagged as store testers; anyone else gets `422 IAP_SANDBOX_NOT_ALLOWED` (TestFlight builds buy in sandbox for free).
- Inputs are bounded before any store call: `Store` an enum, `SignedTransaction` at most 16 KB, `PurchaseToken` at most 1,000 characters, `ProductId` checked against the allow-list first, so arbitrary input never reaches the store API or our logs. Tokens and signed payloads are never logged in full.
- Amounts are stored in minor units with the currency (`backend/data/money.md`), converted with the currency exponent: Google micros for EGP `priceAmountMicros / 10_000n`, Apple milli-units for EGP `price / 10n`.

### Standard — adds

- `Entitlements (TenantId, UserId, Key, Source, SourcePurchaseId, ExpiresAt, Status)` derived from purchases; the app reads `GET /me/entitlements` and never decides access from local receipts alone.
- Subscriptions follow notifications (renewed, grace period, billing retry, expired, revoked) plus a daily job that re-checks subscriptions expiring within 48 hours, because notifications can be lost.
- Refunds and revocations (Apple `REFUND` / `REVOKE` notifications; Google `voidedPurchaseNotification` or the Voided Purchases API) remove the entitlement; refunded consumables already spent become a negative adjustment on the user's credit ledger and flag the account (default when the owner has no rule).
- Consumables credit a ledger entry with the purchase id as a unique reference, so a replay never credits twice.
- Restore purchases re-verifies current transactions; an entitlement stays with the account in `appAccountToken`, and restoring on another account shows "purchased by another account" unless the owner allows transfer.
- Environment comes from the signed payload: sandbox purchases (App Review uses sandbox against production servers) are granted only to the tester's account and excluded from revenue reports.
- Family Sharing (`inAppOwnershipType = FAMILY_SHARED`) is granted or not per product configuration.

### Advanced — adds

- One entitlement model across iOS, Android and web billing, so a plan bought on iOS works on Android and web.
- Monthly reconciliation of `StorePurchases` against the stores' financial reports.
- Introductory offers, offer codes and win-back offers configured in the stores, eligibility checked by the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| App crashes after the store charge, before calling our API | Transaction stays unfinished; on next launch the listener sends it again; granted once |
| Same transaction sent by the app and by a notification at the same moment | One insert wins on `(Store, TransactionId)`; the other is a no-op; entitlement granted once |
| Purchase token whose account id is another user | `409`, nothing granted, security log entry |
| Google purchase never acknowledged (server down for 3 days) | Acknowledge retried by a job from the moment of grant; alert before the 3-day limit |
| Credits refunded by Apple after the user spent them | Entitlement removed, negative ledger adjustment, account flagged for review |
| Renewal notification lost | Daily re-check finds the new expiry; access never lapses for a paying user |
| App Review buys in sandbox on the production server | Verified against the sandbox environment, granted to the review account, excluded from revenue |
| Forged receipt from a modified app | Store verification fails; `422`, nothing granted |
| Upgrade from monthly to yearly mid-period | Store handles proration; our entitlement updates from the notification; on Google the new purchase token carries `linkedPurchaseToken`, and the entitlement of the old token is ended, not doubled |
| Old rows: purchases verified with the legacy `verifyReceipt` API | Kept as is; new verifications use the App Store Server API; `originalTransactionId` links them |
| Data at 100×: renewal day with 100k notifications (~30/s for an hour) | The webhook verifies, inserts into `StoreNotifications` unique on `(Store, NotificationId)` and answers `200` in milliseconds; jobs at a bounded concurrency (for example 10) call the store APIs within their quota; `StorePurchases` looked up by the unique `(Store, TransactionId)` index |
| Attacker: a TestFlight user buys premium in sandbox, or replays another user's signed transaction | Sandbox → `422 IAP_SANDBOX_NOT_ALLOWED` unless a tester account; another user's token → `409`, logged |
| Twice / parallel: user taps "restore" twice | Both verify the same transactions; unique keys keep one row each; same entitlements returned |

## Example — Standard, Bun + Hono + Drizzle

```ts
App.post("/iap/verify", RequireAuth, async (C) => {
  const User = C.get("User")
  const Body = IapVerifySchema.parse(await C.req.json())
  const Purchase = Body.Store === "Apple"
    ? await AppleStore.VerifySignedTransaction(Body.SignedTransaction)
    : await GooglePlay.VerifyProductPurchase(Body.ProductId, Body.PurchaseToken)
  if (Purchase.AccountToken !== User.Id) throw new AppError("IAP_ACCOUNT_MISMATCH", 409)
  if (Purchase.Environment === "Sandbox" && !User.IsStoreTester) throw new AppError("IAP_SANDBOX_NOT_ALLOWED", 422)
  if (Purchase.State !== "Purchased") throw new AppError("IAP_NOT_COMPLETED", 409)
  const Product = IAP_PRODUCTS[Purchase.ProductId]
  if (!Product) throw new AppError("IAP_UNKNOWN_PRODUCT", 422)
  const Granted = await db.transaction(async (Tx) => {
    const [Row] = await Tx.insert(StorePurchases).values({
      TenantId: User.TenantId, UserId: User.Id, Store: Purchase.Store, TransactionId: Purchase.TransactionId,
      ProductId: Purchase.ProductId, Environment: Purchase.Environment, AmountMinor: Purchase.AmountMinor,
      Currency: Purchase.Currency, PurchasedAt: Purchase.PurchasedAt,
    }).onConflictDoNothing().returning()
    if (Row) await GrantEntitlement(Tx, User, Product, Row.Id)
    return Row
  })
  if (Purchase.Store === "Google" && !Purchase.Acknowledged) {
    await Boss.send("AcknowledgeGooglePurchase", { TransactionId: Purchase.TransactionId }, { singletonKey: `Ack:${Purchase.TransactionId}`, retryLimit: 10, retryBackoff: true })
  }
  return C.json({ Data: await GetEntitlements(User.TenantId, User.Id) })
})
```

`AppleStore.VerifySignedTransaction` wraps Apple's `app-store-server-library` (`SignedDataVerifier`); `GooglePlay.VerifyProductPurchase` calls the Android Publisher API with a service account from secrets. Both return one normalised shape with `AmountMinor` already converted and `State` from Google's `purchaseState` or Apple's revocation fields; both run before the database transaction, so no row lock waits on the store. The acknowledge queue is created with `policy: "exclusive"`, or pg-boss ignores the `singletonKey` (`backend/reliability/background-jobs.md`). The acknowledge job is enqueued even on a replay (`Granted` empty), so a crash between the grant and the enqueue is repaired by the app's next report.

Other stacks: RevenueCat or Adapty can own verification and notifications; then our server consumes their signed webhooks with the same unique keys and entitlement table.

## Verify

- [ ] `[M]` Sending the same transaction twice grants once.
- [ ] `[M]` A transaction with another user's account token is rejected and logged.
- [ ] `[M]` Google purchases are acknowledged by the server within minutes of granting.
- [ ] `[S]` A refund notification removes the entitlement; spent credits become a negative adjustment.
- [ ] `[S]` A sandbox purchase on production is granted only to the tester and absent from revenue.
- [ ] `[A]` Monthly totals match the store financial reports.

## Pitfalls

- **Unlocking on the client callback** → modified apps unlock for free → server verification.
- **Finishing the Apple transaction before our grant** → a paid purchase the server never saw → finish after the server answers.
- **Leaving Google acknowledgement to the app** → automatic refunds when the app dies → server acknowledges.
- **Ignoring refund notifications** → refunded users keep premium → revoke on notification.

## Related

`backend/data/money.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `domains/billing/subscriptions.md` · `domains/fintech/wallets.md` · `backend/reliability/outbound-calls.md`
