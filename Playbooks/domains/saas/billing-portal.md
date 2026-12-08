# Billing portal for tenants

- **Situation:** "let the client manage their subscription themselves", a Billing page in settings: current plan, upgrade or downgrade with the price shown first, invoices to download, change the card, billing email, company tax number on invoices, cancel at period end, "the account is suspended, how do they pay?".
- **Skip when:** the provider's hosted portal (Stripe Customer Portal) does all of it; then keep only the rule that its session is created on the server for the session tenant's own provider customer id with a fixed return URL. Subscription mechanics: `domains/billing/subscriptions.md`; proration math: `domains/billing/proration.md`; failed renewals: `domains/billing/dunning.md`.
- **Decision:** the billing portal is a tenant-scoped area for users with `Billing.Manage` that reads our own subscription, invoice and payment-method rows and changes them only through the billing services: a plan change is previewed as a stored, short-lived quote and confirmed by its id with an idempotency key, applied only after payment confirms; cards are entered only in the provider's hosted fields and we keep a token; issued invoices never change (corrections are credit notes) and billing details apply to future invoices only. The portal stays reachable for `suspended` tenants so they can pay. Routes, names and codes are defaults when the project has none; the owner's billing rules win. Tenant filter, idempotent money calls and no card data on our servers stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Plan shown, invoices downloadable, card change through the provider, cancel by request |
| Standard | Self-serve upgrade, downgrade and cancel with previews, billing contacts and tax details, suspended tenants paying |
| Advanced | Manual payment methods per invoice (Fawry, InstaPay), purchase orders and net terms for enterprise, several billing entities |

## Rules

### Minimum — always, never cut

- Reading invoices needs `Billing.Read`, changing anything `Billing.Manage` (owner always); others see the plan name only (`backend/auth/rbac.md`).
- Every query filters by the session tenant; an invoice, quote or payment method id of another tenant → `404`.
- Card data never reaches our API: the provider's hosted fields or page return a token; we store `ProviderToken`, brand, last 4 and expiry only (`domains/payments-egypt/saved-cards-tokenization.md`). A body with card fields → `400 VALIDATION_FAILED`.
- Invoice PDFs are rendered once at issue, stored privately and served through short-lived signed URLs (`backend/files/pdf-generation.md`, `backend/files/signed-urls-storage.md`); viewing never regenerates them with today's details.
- Money-moving confirms (plan change, seat purchase, paying an invoice) carry `Idempotency-Key` (`backend/reliability/idempotency.md`).

### Standard — adds

- Plan change preview: `POST /billing/plan-change/preview` stores a `PlanChangeQuotes` row (`SubscriptionVersion`, target plan version, `ChargeMinor`, `Currency`, `ExpiresAt` 15 minutes) and returns the proration lines and the next invoice amount (`domains/billing/proration.md`).
- Confirm takes only `QuoteId`: guarded update `UsedAt IS NULL AND ExpiresAt > now()` plus the subscription's `Version` unchanged; otherwise `409 QUOTE_EXPIRED` and the UI fetches a new preview. The client never sends an amount.
- Upgrades apply after the payment confirms (webhook or synchronous success), in the same transaction that refreshes `TenantUsage.Limit` (`domains/saas/plans-limits.md`); downgrades and cancellations default to period end (`PendingPlanVersionId`, `CancelAtPeriodEnd`) and can be undone until then.
- The preview of a downgrade lists every limit the tenant will be over and what stays readable; nothing is deleted (`OverLimit`).
- Billing details (`LegalName`, address, `TaxRegistrationNumber`, `BillingEmails` up to 5) are validated at the edge and copied onto each invoice at issue; changing them never edits an issued invoice. The tax number format and whether it is required for B2B e-invoices: confirm with the owner's accountant (`domains/accounting/e-invoice-egypt.md`).
- Removing the only payment method while auto-renew is on → `409 PAYMENT_METHOD_REQUIRED`, unless the tenant switches to "pay each invoice manually".
- A `suspended` tenant's sessions reach `/billing/*` and the pay-invoice flow; paying the open invoice reactivates through dunning (`domains/billing/dunning.md`).
- Invoices are sent to `BillingEmails`, not to every admin; each portal change writes an audit row (`domains/saas/customer-facing-audit-log.md`).

### Advanced — adds

- Paying one open invoice by Fawry reference or InstaPay with manual matching (`domains/payments-egypt/fawry-reference-pay.md`, `domains/payments-egypt/wallets-instapay.md`).
- Enterprise net terms: invoice due in 30 days, PO number per invoice, no card required.
- Several billing entities under one organisation (`domains/saas/branches-sub-accounts.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Preview shown, plan price version changes before confirm | Quote still holds its price until `ExpiresAt`; after it, `409 QUOTE_EXPIRED` and a fresh preview |
| Two admins confirm different plan changes at the same moment | First bumps the subscription `Version`; the second's quote no longer matches: `409 QUOTE_EXPIRED` |
| "Confirm upgrade" double-clicked | Same `Idempotency-Key` returns the first result; one charge job (`DedupeKey PlanChange:<QuoteId>`) |
| Payment for the upgrade fails | Plan unchanged; quote used; invoice open; the UI offers to retry payment, not to re-confirm |
| Tenant suspended for non-payment opens Billing | Allowed; pays the open invoice; dunning reactivates the tenant |
| Billing admin of A requests `/billing/invoices/<B's id>/pdf` | `404`; no signed URL issued |
| Tax number changed after the March invoice was issued | March invoice unchanged; April uses the new number; fixing March needs a credit note and a new invoice (`domains/accounting/credit-notes.md`) |
| Downgrade from 10 to 3 branches with 8 in use | Preview lists `MaxBranches` over by 5; at period end the tenant is `OverLimit`; nothing deleted |
| Member without `Billing.Manage` calls the preview endpoint | `403` |
| Data at 100×: tenant with 8 years of monthly invoices and usage lines | Keyset list 25 per page on `(TenantId, IssuedAt DESC, Id)`; stored PDFs; no on-the-fly rendering |
| Twice / parallel: payment webhook arrives twice for the upgrade | `ProcessedWebhooks` unique key: plan changed once (`security/incoming-webhook-verification.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PlanChangeQuotes = pgTable("PlanChangeQuotes", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  SubscriptionId: uuid("SubscriptionId").notNull(),
  SubscriptionVersion: integer("SubscriptionVersion").notNull(),
  ToPlanVersionId: uuid("ToPlanVersionId").notNull(),
  ChargeMinor: bigint("ChargeMinor", { mode: "bigint" }).notNull(),
  Currency: text("Currency").notNull(),
  ExpiresAt: timestamp("ExpiresAt", { withTimezone: true }).notNull(),
  UsedAt: timestamp("UsedAt", { withTimezone: true }),
})

export async function ConfirmPlanChange(TenantId: string, UserId: string, QuoteId: string) {
  return db.transaction(async (Tx) => {
    const [Quote] = await Tx.update(PlanChangeQuotes).set({ UsedAt: sql`now()` })
      .where(and(eq(PlanChangeQuotes.Id, QuoteId), eq(PlanChangeQuotes.TenantId, TenantId),
        isNull(PlanChangeQuotes.UsedAt), gt(PlanChangeQuotes.ExpiresAt, sql`now()`)))
      .returning()
    if (!Quote) throw new AppError("QUOTE_EXPIRED", 409)
    const Bumped = await Tx.update(Subscriptions).set({ Version: sql`${Subscriptions.Version} + 1` })
      .where(and(eq(Subscriptions.Id, Quote.SubscriptionId), eq(Subscriptions.TenantId, TenantId), eq(Subscriptions.Version, Quote.SubscriptionVersion)))
      .returning({ Id: Subscriptions.Id })
    if (!Bumped.length) throw new AppError("QUOTE_EXPIRED", 409)
    await EnqueueMany(Tx, TenantId, [{ Name: "Billing.ChargePlanChange", Data: { QuoteId: Quote.Id }, DedupeKey: `PlanChange:${Quote.Id}` }])
    await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "Plan.ChangeRequested", EntityType: "Subscription", EntityId: Quote.SubscriptionId, Changes: { ToPlanVersionId: [null, Quote.ToPlanVersionId] } })
    return { QuoteId: Quote.Id, ChargeMinor: Quote.ChargeMinor.toString(), Currency: Quote.Currency, Status: "PendingPayment" as const }
  })
}
```

The route reads `TenantId` and `UserId` from the session, requires `Billing.Manage` and wraps the call in the idempotency middleware, so a repeated key replays the stored response instead of reaching `QUOTE_EXPIRED`. `Billing.ChargePlanChange` charges the saved token after commit; its webhook applies the new plan version. Amounts leave the API as strings (`backend/data/money.md`). `Version` and `PendingPlanVersionId` are columns this page adds to `domains/billing/subscriptions.md`'s `Subscriptions`; every subscription write bumps `Version`, which is what makes an old quote stale. The `DedupeKey` names one quote, so it never blocks a later plan change.

## Verify

- [ ] `[M]` No request body or log line contains a card number; only provider tokens are stored.
- [ ] `[M]` Tenant A cannot download tenant B's invoice by id.
- [ ] `[S]` An expired or reused quote returns `409 QUOTE_EXPIRED`; the client cannot send its own amount.
- [ ] `[S]` A suspended tenant can pay and is reactivated.
- [ ] `[A]` A Fawry-paid invoice is matched once even when the notification repeats.

## Pitfalls

- **Amount sent by the client on confirm** → upgrades at a price the user edited → server quote by id.
- **Applying the upgrade before payment confirms** → free upgrades on failed cards → apply in the payment confirmation.
- **Re-rendering old invoice PDFs with current details** → tax documents change after issue → render once at issue.
- **Blocking suspended tenants from every page** → they cannot pay → billing area allow-listed.

## Related

`domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/billing/dunning.md` · `domains/saas/plans-limits.md` · `domains/saas/seats-licensing.md` · `domains/saas/tenant-offboarding.md` · `integrations/stripe.md`
