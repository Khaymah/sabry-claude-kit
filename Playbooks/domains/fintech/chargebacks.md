# Card chargebacks

- **Situation:** the gateway reports a chargeback or dispute raised by the cardholder's bank, "العميل عمل اعتراض على العملية", evidence deadline, money pulled from our settlement, won or lost, second-stage dispute, "fraud" chargebacks on card-not-present sales.
- **Skip when:** marketplace buyer-versus-vendor complaints (`domains/marketplace/disputes.md`, which attaches a chargeback to a dispute at Advanced; this file is the chargeback record and the merchant's money side that both use). A refund the merchant chose to give is `domains/payments-egypt/gateway-refunds-voids.md`.
- **Decision:** a chargeback is its own append-only record linked to the original payment, opened from a verified gateway webhook or settlement line, one row per case and stage, carrying the reason code, disputed amount and the provider's evidence deadline; money effects are ledger entries (debit when the provider debits, a reversal when we win, the fee separately), and further refunds on that payment are blocked while it is open. Reason codes, stages, deadlines, fees and evidence formats come from the provider's current docs as configuration; names and codes the project uses win, while signature checks, the tenant filter and "total returned never exceeds paid" stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few cases a year, handled in the gateway portal and recorded by staff |
| Standard | Webhook intake, deadlines, evidence packs, ledger entries |
| Advanced | Several gateways, multi-stage cases, pre-dispute alerts, chargeback-ratio monitoring per merchant account |

## Rules

### Minimum — always, never cut

- `Chargebacks (TenantId, PaymentAttemptId, Provider, ProviderCaseId, Stage, Status, AmountMinor, Currency, ReasonCode, RespondBy)` with unique `(TenantId, Provider, ProviderCaseId, Stage)`; payments and refund rows are never edited because of a chargeback.
- Intake verifies the gateway signature first (`domains/payments-egypt/gateway-checkout.md`), then inserts with `ON CONFLICT DO NOTHING`; a replay changes nothing.
- While a chargeback on a payment is not final, a refund request on it is `409 PAYMENT_UNDER_DISPUTE` (default code), checked with the payment row locked (`domains/billing/refunds.md`).
- Refundable = paid − refunds − chargebacks not won. A chargeback that pushes total returned above paid is stored as received and flagged `OverRecovered` for finance; we never refund more to balance it.
- Money: the provider's debit is a `ChargebackDebit` ledger entry, its fee a separate `ChargebackFee` entry, a win a `ChargebackReversal`; each entry carries `ReferenceType = 'Chargeback'`, `ReferenceId` = the case id, and is unique per `(TenantId, ReferenceType, ReferenceId, Kind)`.
- `RespondBy` is stored as a UTC instant from the provider and shown in Africa/Cairo; evidence files are private, validated uploads, never carry full card numbers (`backend/files/uploads.md`).
- Staff actions (submit evidence, accept) need `Payments.Chargebacks` (`backend/auth/rbac.md`) and are audited.

### Standard — adds

- Status moves forward only: `Open → EvidenceSubmitted → Won | Lost`, `Open → Lost` (deadline missed, provider says so) or `Open → Accepted`; each a conditional `UPDATE … WHERE "Status" = <expected>`.
- In a marketplace the case also opens or attaches to the vendor-order dispute (`domains/marketplace/disputes.md` Advanced), which places the vendor payout hold; this file keeps the chargeback record and its ledger entries.
- An evidence pack is assembled automatically: order and lines, delivery proof (`domains/logistics/proof-of-delivery.md`), the attempt's 3-D Secure result, customer messages, the accepted terms and refund policy version; staff add notes and submit.
- A chargeback on a payment we already refunded submits the refund as evidence; it never triggers a second refund.
- Deadline alerts at 5 and 1 days before `RespondBy` from a job reading `(Status, RespondBy)`; a missed deadline becomes `Lost` only when the provider says so.
- Accepting below an owner threshold may be automatic; the rule and amount are config.
- The customer is flagged; repeated chargebacks feed the fraud rules (`domains/fintech/fraud-velocity-rules.md`), for example no saved-card or BNPL use.
- The order is not rolled back automatically; goods not yet shipped are held and staff decide.

### Advanced — adds

- Later stages (pre-arbitration, arbitration) are new rows with their own deadline, linked to the first.
- Monthly chargeback ratio per merchant account (count ÷ transactions) against the gateway's warning threshold from config; alert before the threshold.
- Pre-dispute alerts where the gateway offers them auto-refund under a ceiling to avoid the chargeback.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Chargeback webhook arrives before our payment callback was processed, or carries a transaction id of another merchant account | The job retries "payment not found yet" with backoff; after the budget it is stored `Unmatched` and alerted, never dropped |
| Chargeback of 600.00 on a 1,000.00 payment already refunded 500.00 | Stored; flagged `OverRecovered` (1,100.00 returned); refund evidence submitted; no new refund |
| Partial chargeback of 250.00 on 1,000.00 | While open, refunds are `409 PAYMENT_UNDER_DISPUTE`; once `Lost` or `Accepted`, refundable is 750.00 minus earlier refunds; once `Won`, 1,000.00 minus earlier refunds |
| Staff requests a refund while the case is open | `409 PAYMENT_UNDER_DISPUTE`; no refund row |
| Case won, then the bank escalates to a second stage | New row for the new stage; a new `ChargebackDebit` entry; the earlier reversal stays |
| Staff of tenant B opens tenant A's chargeback id or evidence | `404`; the signed URL is issued only after the tenant-filtered lookup |
| Evidence upload of 30 MB or an executable | `400 FILE_NOT_ALLOWED` at the edge by size and magic bytes; provider limits come from config |
| `RespondBy` on a Friday or during Eid | The provider's instant is the deadline; alerts count back from it in calendar days, no shifting |
| Data at 100×: 5,000 open cases, millions of payments | Deadline job reads 500 cases per page on partial index `(RespondBy) WHERE "Status" IN ('Open', 'EvidenceSubmitted')`; the refundable sums read index `(TenantId, PaymentAttemptId)` on `Refunds` and `Chargebacks`; the ratio comes from a monthly aggregate, not a scan |
| Twice / parallel: the same webhook delivered twice at once | Unique `(TenantId, Provider, ProviderCaseId, Stage)` and unique ledger `(TenantId, ReferenceType, ReferenceId, Kind)`: one row, one debit |
| Legacy payment with no attempt row | Stored `Unmatched` with the provider reference for manual linking |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyChargebackEvent(Event: VerifiedChargebackEvent) {
  return db.transaction(async (Tx) => {
    const [Attempt] = await Tx.select().from(PaymentAttempts)
      .where(and(eq(PaymentAttempts.Provider, Event.Provider), eq(PaymentAttempts.MerchantAccountId, Event.MerchantAccountId), eq(PaymentAttempts.ProviderTransactionId, Event.TransactionId)))
      .for("update")
    if (!Attempt) throw new RetryableError("PAYMENT_NOT_FOUND_YET")
    const [Case] = await Tx.insert(Chargebacks).values({
      TenantId: Attempt.TenantId, PaymentAttemptId: Attempt.Id, Provider: Event.Provider, ProviderCaseId: Event.CaseId,
      Stage: Event.Stage, Status: "Open", AmountMinor: Event.AmountMinor, Currency: Event.Currency,
      ReasonCode: Event.ReasonCode, RespondBy: Event.RespondBy,
    }).onConflictDoNothing().returning()
    if (!Case) return "Duplicate"
    const [Refunded] = await Tx.select({ Total: sql<string>`COALESCE(SUM(${Refunds.AmountMinor}), 0)` }).from(Refunds)
      .where(and(eq(Refunds.TenantId, Attempt.TenantId), eq(Refunds.PaymentAttemptId, Attempt.Id), ne(Refunds.Status, "Failed")))
    const [Charged] = await Tx.select({ Total: sql<string>`COALESCE(SUM(${Chargebacks.AmountMinor}), 0)` }).from(Chargebacks)
      .where(and(eq(Chargebacks.TenantId, Attempt.TenantId), eq(Chargebacks.PaymentAttemptId, Attempt.Id), ne(Chargebacks.Status, "Won")))
    if (BigInt(Refunded.Total) + BigInt(Charged.Total) > Attempt.AmountMinor) {
      await Tx.update(Chargebacks).set({ OverRecovered: true }).where(and(eq(Chargebacks.Id, Case.Id), eq(Chargebacks.TenantId, Attempt.TenantId)))
    }
    await Tx.insert(LedgerEntries).values({
      TenantId: Attempt.TenantId, AccountKind: "MerchantSettlement", Amount: -Event.AmountMinor,
      ReferenceType: "Chargeback", ReferenceId: Case.Id, Kind: "ChargebackDebit",
    }).onConflictDoNothing()
    await Tx.insert(Outbox).values({ TenantId: Attempt.TenantId, AggregateId: Case.Id, Topic: "ChargebackOpened", Payload: { ChargebackId: Case.Id } })
    return "Opened"
  })
}
```

The attempt is locked, so a refund request on the same payment waits and then sees the open case. `RetryableError` makes the job retry with backoff; the job moves the event to `Unmatched` after its budget.

## Verify

- [ ] `[M]` A chargeback webhook delivered three times creates one case and one ledger debit.
- [ ] `[M]` A refund request on a payment with an open case returns `409 PAYMENT_UNDER_DISPUTE`.
- [ ] `[S]` A case on an already refunded payment is flagged `OverRecovered` and no refund row is added.
- [ ] `[S]` Winning adds one `ChargebackReversal` entry; a repeated "won" event adds none.
- [ ] `[A]` A second-stage event creates a linked row with its own deadline.

## Pitfalls

- **Treating a chargeback as a refund row** → refundable totals and VAT reports double-count → its own record.
- **Refunding the customer when a chargeback lands** → paid twice → evidence of the refund, not money.
- **Deadline stored as a local date string** → a day lost around DST or zones → UTC instant, Cairo display.

## Related

`domains/marketplace/disputes.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `domains/billing/refunds.md` · `domains/fintech/reconciliation.md` · `domains/fintech/fraud-velocity-rules.md` · `backend/reliability/idempotency.md` · `backend/data/audit-log.md`
