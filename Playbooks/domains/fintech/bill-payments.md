# Bill payments and top-ups

- **Situation:** the app pays bills through an aggregator (Fawry, Masary, Aman, Bee and similar APIs): electricity, water, gas, landline and internet, mobile recharge, prepaid electricity meter tokens, school fees, "ادفع فاتورة الكهربا من المحفظة", the aggregator timed out and we do not know if the bill was paid, a bill paid twice, the token never arrived.
- **Skip when:** our customers pay us at a Fawry outlet (`domains/payments-egypt/fawry-reference-pay.md`); we are the biller receiving payments (`domains/accounting/accounts-receivable.md`).
- **Decision:** a bill payment debits the wallet into `BillerClearing` (fee to `FeeRevenue`) in one transaction that also writes a `BillPayments` row and an Outbox job; the aggregator is called after commit with our payment id as its client reference, and the payment moves `Pending → Submitted → Succeeded | Failed`, or to `Unknown` on a timeout, which is resolved only by the aggregator's status inquiry, never by a refund or a new attempt. Aggregator contracts, biller catalogues, fees, commission and settlement timing are configuration from the owner's contract and the aggregator's current API docs; names and codes the project uses win, while the debit-before-call order, one call per payment id and no refund on `Unknown` stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed-amount billers or recharges, one aggregator |
| Standard | Bill inquiry, partial payments, fees, unknown-status resolution, receipts and tokens, daily settlement |
| Advanced | Several aggregators with routing, commission reconciliation, scheduled auto-pay, saved bills |

## Rules

### Minimum — always, never cut

- `BillPayments (Id, TenantId, CustomerId, WalletId, BillerId, BillingAccount, AmountMinor, FeeMinor, Currency, Status, IdempotencyKey, ProviderRef, Receipt, Attempts)` unique `(TenantId, CustomerId, IdempotencyKey)`; `BillingAccount` (meter, phone, subscriber number) validated per biller pattern at the edge.
- Pay transaction: conditional wallet debit of amount + fee (`409 INSUFFICIENT_FUNDS`), journal Dr `CustomerWallet` Cr `BillerClearing` amount Cr `FeeRevenue` fee (`domains/fintech/wallet-double-entry.md`), insert `BillPayments` as `Pending`, `Enqueue` the submit job (`backend/reliability/background-jobs.md`). The network call never runs inside it.
- The submit job sends our payment `Id` as the aggregator's client reference and moves `Pending → Submitted` by conditional update before calling; a second run sees `Submitted` and inquires instead of paying.
- A definitive failure (`Failed`) reverses once, guarded by `UPDATE … WHERE "Status" IN ('Submitted','Unknown')`: Dr `BillerClearing` Cr `CustomerWallet` amount, and the fee too unless the owner's policy keeps it.
- A timeout, 5xx or malformed answer is `Unknown`: a job inquires with backoff (1, 5, 15, 60 minutes, then hourly for the aggregator's inquiry window); after the window it goes to a manual queue. Staff resolve only with the aggregator's written confirmation.
- Amount for an inquiry-type biller comes from the stored `BillInquiries` row (amount due, expiry), never from the request; partial payment only where the biller allows it, within its min and max: otherwise `400 VALIDATION_FAILED` on `Amount`.
- Aggregator callbacks are signature-verified and deduped in `ProcessedWebhooks (Provider, ConnectionId, EventId)` (`security/incoming-webhook-verification.md`); a callback only moves a payment that matches our id, amount and biller.

### Standard — adds

- Inquiry runs outside any transaction, stores the result for 10 minutes keyed by `(BillerId, BillingAccount)`, and is rate-limited per customer, because aggregators charge or throttle inquiries.
- The fee comes from a quote (`domains/fintech/fee-pricing-engine.md`), consumed in the pay transaction.
- Possible duplicate: the same customer paying the same biller, account and amount within 30 minutes with a new key gets `409 POSSIBLE_DUPLICATE` unless the request carries `ConfirmDuplicate: true`. This is a product guard, separate from idempotency.
- Receipts and prepaid meter tokens are stored encrypted, shown only to the payer, re-sendable from the app; never in logs or push payloads beyond the last 4 digits.
- Daily settlement: the aggregator's statement is loaded into `SettlementLines` and matched by our payment id (`domains/fintech/reconciliation.md`); our `BillerClearing` balance for the day must equal the statement total; commission earned is Dr `AggregatorReceivable` Cr `CommissionIncome` from the statement, never estimated.
- Bill payments count toward the customer's limits through the `BillPay` scope of `domains/fintech/p2p-transfer-limits.md`.

### Advanced — adds

- Routing across aggregators per biller by success rate and cost; a payment is bound to one aggregator for life, never re-sent to another while `Unknown`.
- Scheduled auto-pay for saved bills runs on the Cairo date with its own key per `(SavedBillId, Period)`, pays at most the inquired amount up to the customer's cap, and notifies on each run.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Aggregator times out after we sent the payment | `Unknown`; the wallet stays debited; inquiry job resolves it; the customer sees "processing" |
| Inquiry says `Unknown` was actually paid | `Succeeded` with receipt; nothing reversed |
| Aggregator later reports `Failed` for a payment staff already refunded by hand | Guarded reversal finds no `Unknown`/`Submitted` row: nothing posted twice; reconciliation flags the earlier manual step |
| Bill paid elsewhere between our inquiry and payment | Aggregator rejects: `Failed`, reversed once; the customer is told the bill is no longer due |
| Partial amount on a biller that does not allow it, or 0.50 below its minimum | `400 VALIDATION_FAILED` on `Amount`; nothing debited |
| Prepaid token never reached the customer | Re-send from the stored, encrypted token; no second payment |
| Attacker takes over a wallet and drains it into recharges for many different numbers | New-device cooling on `Out` limits; the fraud rules count distinct recharge targets per hour (`domains/fintech/fraud-velocity-rules.md`); refused attempts return `422 PAYMENT_DECLINED` |
| Attacker replays a pay request, or a forged "failed" callback to get a refund after the bill was paid | Replay returns the first result by key; callback without a valid signature is `401` and ignored; even a valid one cannot reverse a `Succeeded` payment |
| Customer reads another customer's or tenant's bill payment id | `404 BILL_PAYMENT_NOT_FOUND`; every query filters `TenantId` and `CustomerId` |
| Data at 100×: 500 payments a second on the first days of the month | Pay transaction touches one wallet, one quote and two inserts; submit workers are capped per aggregator rate limit; `Unknown` inquiries batched by aggregator where its API allows |
| Twice / parallel: the submit job delivered twice | The `Pending → Submitted` conditional update admits one worker; the other inquires; one aggregator payment |
| Twice / parallel: customer taps pay twice | Same idempotency key: one debit, the second returns the first payment |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PayBill(TenantId: string, CustomerId: string, Input: { BillerId: string; BillingAccount: string; AmountMinor: bigint; QuoteId: string; Currency: string; Key: string; BusinessDate: string; Limits: TLimitCheck[] }) {
  return db.transaction(async (Tx) => {
    const [Existing] = await Tx.select().from(BillPayments)
      .where(and(eq(BillPayments.TenantId, TenantId), eq(BillPayments.CustomerId, CustomerId), eq(BillPayments.IdempotencyKey, Input.Key)))
    if (Existing) return Existing
    const Quote = await ConsumeQuote(Tx, TenantId, CustomerId, Input.QuoteId, "BillPay", Input.AmountMinor)
    await ConsumeLimits(Tx, TenantId, Input.AmountMinor, Input.Limits)
    const [Payment] = await Tx.insert(BillPayments).values({ TenantId, CustomerId, BillerId: Input.BillerId, BillingAccount: Input.BillingAccount,
      AmountMinor: Input.AmountMinor, FeeMinor: Quote.FeeMinor, Currency: Input.Currency, Status: "Pending", IdempotencyKey: Input.Key }).returning()
    const Wallet = await DebitWallet(Tx, TenantId, CustomerId, Input.Currency, Input.AmountMinor + Quote.FeeMinor, "BillPayment", Payment.Id)
    await Tx.update(BillPayments).set({ WalletId: Wallet.Id }).where(and(eq(BillPayments.Id, Payment.Id), eq(BillPayments.TenantId, TenantId)))
    const Customer = await AccountOf(Tx, TenantId, "CustomerWallet", Input.Currency, CustomerId)
    const Clearing = await AccountOf(Tx, TenantId, "BillerClearing", Input.Currency)
    const Fee = await AccountOf(Tx, TenantId, "FeeRevenue", Input.Currency)
    await PostJournal(Tx, TenantId, { Kind: "BillPay", ReferenceType: "BillPayment", ReferenceId: Payment.Id, BusinessDate: Input.BusinessDate }, [
      { AccountId: Customer, AmountMinor: Input.AmountMinor + Quote.FeeMinor },
      { AccountId: Clearing, AmountMinor: -Input.AmountMinor },
      { AccountId: Fee, AmountMinor: -Quote.FeeMinor },
    ].filter((L) => L.AmountMinor !== 0n))
    await Enqueue(Tx, TenantId, "SubmitBillPayment", { PaymentId: Payment.Id }, `bill:${Payment.Id}`)
    return Payment
  })
}

export async function FailBillPayment(TenantId: string, PaymentId: string, RefundFee: boolean, BusinessDate: string) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.update(BillPayments).set({ Status: "Failed" })
      .where(and(eq(BillPayments.Id, PaymentId), eq(BillPayments.TenantId, TenantId), inArray(BillPayments.Status, ["Submitted", "Unknown"])))
      .returning()
    if (!Row) return null
    const Back = Row.AmountMinor + (RefundFee ? Row.FeeMinor : 0n)
    await CreditWallet(Tx, TenantId, Row.CustomerId, Row.Currency, Back, "BillPaymentReversal", Row.Id)
    const Customer = await AccountOf(Tx, TenantId, "CustomerWallet", Row.Currency, Row.CustomerId)
    const Clearing = await AccountOf(Tx, TenantId, "BillerClearing", Row.Currency)
    const Fee = await AccountOf(Tx, TenantId, "FeeRevenue", Row.Currency)
    await PostJournal(Tx, TenantId, { Kind: "BillPayReversal", ReferenceType: "BillPayment", ReferenceId: Row.Id, BusinessDate }, [
      { AccountId: Clearing, AmountMinor: Row.AmountMinor },
      { AccountId: Fee, AmountMinor: RefundFee ? Row.FeeMinor : 0n },
      { AccountId: Customer, AmountMinor: -Back },
    ].filter((L) => L.AmountMinor !== 0n))
    return Row
  })
}
```

`DebitWallet`, `CreditWallet` and `AccountOf` are defined once in `domains/fintech/wallet-double-entry.md` (the wallet is found by its owner, so a body cannot name someone else's wallet); `PostJournal` is `domains/fintech/wallet-double-entry.md`; `ConsumeQuote` is `domains/fintech/fee-pricing-engine.md` (when VAT on the fee is configured, the quote's `VatMinor` is debited too and credited to `VatPayable` as there); `ConsumeLimits` with the `BillPay` scope is `domains/fintech/p2p-transfer-limits.md`. For an inquiry biller the route takes `AmountMinor` from the stored `BillInquiries` row, never the body; the parallel same-key insert hits the unique index and the route maps it to the replay. The submit job calls the aggregator only after its `Pending → Submitted` update commits, and passes `Payment.Id` as the client reference (`backend/reliability/outbound-calls.md`).

Other stacks: debit and Outbox in one transaction, a guarded status machine, and a reversal that runs at most once.

## Verify

- [ ] `[M]` Killing the worker right after the aggregator call leaves the payment `Submitted`; the next run inquires and never pays again.
- [ ] `[M]` A timeout never refunds the customer automatically.
- [ ] `[M]` A failure callback delivered three times credits the wallet once.
- [ ] `[S]` Wallet debits for the day equal `BillerClearing` credits and match the aggregator statement total.
- [ ] `[S]` Paying the same bill twice within 30 minutes with a new key returns `409 POSSIBLE_DUPLICATE` without the confirm flag.
- [ ] `[A]` An `Unknown` payment is never routed to a second aggregator.

## Pitfalls

- **Calling the aggregator inside the debit transaction** → a rollback after the bill was paid, or a lock held for 30 seconds → commit, then call.
- **Refunding on timeout** → the bill is paid and the money returned → `Unknown` until inquiry says otherwise.
- **New client reference on retry** → the aggregator pays twice → our payment id, always.
- **Trusting the amount sent by the app for inquiry billers** → underpayment marked as paid → amount from the stored inquiry.

## Related

`domains/fintech/wallets.md` · `domains/fintech/wallet-double-entry.md` · `domains/fintech/fee-pricing-engine.md` · `domains/fintech/reconciliation.md` · `domains/fintech/p2p-transfer-limits.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/background-jobs.md` · `security/incoming-webhook-verification.md`
