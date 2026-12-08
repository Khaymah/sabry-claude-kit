# Saved cards and recurring charges

- **Situation:** "احفظ الكارت", one-click pay with a saved card, card on file for subscriptions or installment auto-collection, merchant-initiated charges (MIT), expiring cards, "امسح الكارت بتاعي", Paymob, Kashier or Geidea card tokens.
- **Skip when:** the provider owns the whole recurring schedule (Stripe Billing, a gateway's subscription product) and we only mirror its webhooks; or no card is ever stored. Retry schedules after a failed renewal are `domains/billing/dunning.md`.
- **Decision:** we keep only the provider's token and display data (brand, last 4, expiry month and year, fingerprint when given) per customer and provider merchant account; the first save is a customer-initiated 3-D Secure payment with recorded consent, and later charges are server-side merchant-initiated calls through the token with our idempotency key, for an amount read from our invoice or installment row. Save-card flags, MIT endpoints, CIT/MIT indicators and recurring-agreement fields differ per provider: they live in the adapter and are verified against the provider's current docs; names and codes the project uses win, while no card data, server-side amounts, the tenant and customer filter and idempotent charges stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-click repeat purchases with a saved card, customer present |
| Standard | Recurring merchant-initiated charges, expiry handling, default card, removal at the provider |
| Advanced | Several providers, network tokens or account updater, token migration between providers |

## Rules

### Minimum — always, never cut

- Card numbers and CVV are entered only in the provider's hosted fields or page. We never receive, store or log a PAN, CVV or full token response; logs show last 4 at most.
- `SavedCards (TenantId, CustomerId, Provider, MerchantAccountId, TokenEncrypted, Brand, Last4, ExpMonth, ExpYear, Fingerprint, ConsentVersion, ConsentAt, AgreementType, Status)`, with partial unique `(TenantId, CustomerId, Provider, Fingerprint) WHERE "Status" = 'Active'`.
- Tokens are encrypted at rest (`security/secrets.md`) and bound to the merchant account that created them; a token is never used for another tenant or merchant account.
- A card is chosen by `SavedCardId` loaded with `TenantId` and `CustomerId` in the `WHERE`; someone else's card id is `404 CARD_NOT_FOUND`.
- Charges run on the server with the amount from our row and an idempotency key per `(InvoiceId or InstallmentId, AttemptNumber)`, unique `(TenantId, IdempotencyKey)` on `PaymentAttempts` and passed to the provider (`backend/reliability/idempotency.md`). The browser never sends an amount for a saved-card charge.
- The result is applied by the same verified transition as checkout (`domains/payments-egypt/gateway-checkout.md`); a timeout leaves the attempt `Submitted` and an inquiry decides, never a new charge.
- Consent records the wording version, time and agreement type (one-click only, fixed recurring, or unscheduled) shown when the card was saved; merchant-initiated charges are allowed only under a recurring consent: a merchant-initiated charge on a one-click-only card is `409 CARD_NO_RECURRING_CONSENT` with no provider call.

### Standard — adds

- Customer-present one-click may still need CVV or a 3-D Secure challenge as the bank decides; handle the challenge redirect like checkout.
- Declines: soft (insufficient funds) follow dunning; hard (lost, stolen, closed, invalid token) set the card `Invalid` and stop charging it. A soft decline that asks for authentication sends the customer a pay link (`domains/payments-egypt/payment-links.md`), never a blind retry.
- Expiry: a card is valid through the last day of `ExpMonth`. A daily job (Cairo date) warns 14 days before the month ends and marks expired cards `Expired`; a renewal never tries an expired card.
- One default card per customer: partial unique `(TenantId, CustomerId) WHERE "IsDefault" AND "Status" = 'Active'`.
- Saving a card whose fingerprint is already active reuses the row and refreshes the token.
- At most 5 active cards per customer (owner's value): the sixth is `409 CARD_LIMIT_REACHED`. "Add card" is rate-limited and passes the fraud rules (`domains/fintech/fraud-velocity-rules.md`), because it is a card-testing target.
- Removal sets `Removed` and enqueues the provider's delete-token call through the outbox; recurring items on that card become "needs a payment method" and the customer is told.
- A price change on a recurring plan is announced before the first charge at the new price, per the owner's notice rule.

### Advanced — adds

- Network tokens or an account updater refresh expiry and number changes without asking the customer.
- Moving to a new provider uses that provider's migration service or re-collects cards with fresh consent; tokens are not portable.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer sends a `SavedCardId` of another customer or tenant | `404 CARD_NOT_FOUND`; no provider call |
| Recurring job runs twice for the same invoice | Same key `(InvoiceId, AttemptNumber)`: one provider charge, the second returns the first result |
| Card `12/2026`, renewal due 1 January 2027 Cairo | The charge compares `ExpYear`/`ExpMonth` with the Cairo month itself (the expiry job may not have run yet): `409 CARD_EXPIRED`, no attempt; customer asked to update; dunning starts from the owner's rule |
| Merchant-initiated charge times out | Attempt `Submitted`; inquiry by our reference resolves it; no second charge |
| Bank answers "authentication required" on a recurring charge | Invoice `ActionRequired`; the customer gets a pay link; the card stays `Active` |
| Customer removes the card while a charge is in flight | The result is still applied to its invoice; the card is removed afterwards |
| Provider deleted the token on its side | Charge fails with invalid token: card `Invalid`, customer notified, no retries on it |
| Legacy table with full card numbers | Purge them; ask customers to re-enter cards through hosted fields (or use the provider's import service) |
| Data at 100×: 200k renewals on the 1st of the month | Due rows read 1,000 per page by partial index `(NextBillingAt) WHERE "Status" = 'Active'`; at most 20 provider calls in flight (or the provider's stated rate limit); runs spread over hours, no burst at 00:00 |
| Twice / parallel: customer presses "save card" twice | Partial unique on the fingerprint: one active row; a provider that returns no fingerprint gets the save request's idempotency key instead, so the retry returns the first row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ChargeSavedCard(TenantId: string, CustomerId: string, SavedCardId: string, InvoiceId: string, AttemptNumber: number, Now: Date) {
  const Attempt = await db.transaction(async (Tx) => {
    const [Card] = await Tx.select().from(SavedCards)
      .where(and(eq(SavedCards.Id, SavedCardId), eq(SavedCards.TenantId, TenantId), eq(SavedCards.CustomerId, CustomerId), eq(SavedCards.Status, "Active")))
    if (!Card) throw new AppError("CARD_NOT_FOUND", 404)
    if (Card.AgreementType === "OneClick") throw new AppError("CARD_NO_RECURRING_CONSENT", 409)
    if (Card.ExpYear * 12 + Card.ExpMonth < CairoMonthIndex(Now)) throw new AppError("CARD_EXPIRED", 409)
    const [Invoice] = await Tx.select().from(Invoices)
      .where(and(eq(Invoices.Id, InvoiceId), eq(Invoices.TenantId, TenantId), eq(Invoices.CustomerId, CustomerId))).for("update")
    if (!Invoice || Invoice.Status !== "Open") throw new AppError("INVOICE_NOT_PAYABLE", 409)
    const Key = `${InvoiceId}:${AttemptNumber}`
    const [Row] = await Tx.insert(PaymentAttempts).values({
      TenantId, InvoiceId, SavedCardId, Provider: Card.Provider, Method: "SavedCard", IdempotencyKey: Key,
      AmountMinor: Invoice.OpenMinor, Currency: Invoice.Currency, Status: "Requested",
    }).onConflictDoNothing().returning()
    if (Row) return Row
    const [Existing] = await Tx.select().from(PaymentAttempts).where(and(eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.IdempotencyKey, Key)))
    return Existing
  })
  if (Attempt.Status !== "Requested") return Attempt
  const Submitted = await db.update(PaymentAttempts).set({ Status: "Submitted" })
    .where(and(eq(PaymentAttempts.Id, Attempt.Id), eq(PaymentAttempts.TenantId, TenantId), eq(PaymentAttempts.Status, "Requested")))
    .returning({ Id: PaymentAttempts.Id })
  if (!Submitted.length) return Attempt
  const Result = await CardAdapters[Attempt.Provider].ChargeToken({ AttemptId: Attempt.Id, IdempotencyKey: Attempt.IdempotencyKey, AmountMinor: Attempt.AmountMinor, Currency: Attempt.Currency, Initiator: "Merchant" })
  if (Result.Kind === "Unknown") return Attempt
  return ApplyPaymentResult(Result.Verified, new Date())
}
```

The provider call happens after commit and carries the same key on every retry; only the worker whose `Requested → Submitted` update returned a row calls the provider, so two parallel runs make one call; `Unknown` (timeout, `5xx`) leaves `Submitted` for the inquiry job. The adapter decrypts the token itself, so it never passes through route code. `CairoMonthIndex` is `Year * 12 + Month` of the Africa/Cairo date.

## Verify

- [ ] `[M]` `grep` of logs and tables finds no 13–19 digit card numbers.
- [ ] `[M]` Charging another customer's card id returns `404` and makes no provider call.
- [ ] `[M]` The renewal job run twice in parallel produces one provider charge per invoice.
- [ ] `[S]` A hard decline marks the card `Invalid`; the next cycle does not try it.
- [ ] `[S]` Removing a card triggers one provider delete call even if the request is repeated.
- [ ] `[A]` An account-updater expiry change updates the row without customer action.

## Pitfalls

- **Charging from the browser with a token and amount** → anyone can charge any amount → server-side with our row's amount.
- **Retrying a timeout with a new key** → double charge → same key, inquire first.
- **Using the customer-present flow for renewals** → banks decline or demand 3-D Secure → merchant-initiated with the recurring agreement.
- **Keeping cards after "delete my card"** → consent and privacy breach → remove here and at the provider.

## Related

`domains/payments-egypt/gateway-checkout.md` · `domains/payments-egypt/payment-links.md` · `domains/billing/subscriptions.md` · `domains/billing/dunning.md` · `domains/fintech/installments.md` · `security/secrets.md` · `backend/reliability/outbound-calls.md`
