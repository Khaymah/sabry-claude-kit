# Customer credit balance (billing)

- **Situation:** a subscription customer has money on account with us: a downgrade or proration credit, an overpayment, a credit note sent "to balance", goodwill credit from support; "use the credit on the next invoice", "رصيد دائن للعميل", "خصم الرصيد من الفاتورة الجاية", "refund my remaining balance", "the credit was used twice".
- **Skip when:** shop store credit with grants and expiry (`domains/commerce/store-credit.md`); a money wallet with top-ups and transfers (`domains/fintech/wallets.md`); general allocation of receipts to invoices in the books (`domains/accounting/payment-allocation.md`).
- **Decision:** the credit balance is per `(TenantId, CustomerId, Currency)`: an append-only `CustomerBalanceEntries` ledger (signed piasters, typed source, unique per source) plus a cached `CustomerBalances.BalanceMinor` changed only in the same transaction by a guarded relative update that never goes below zero; it is applied automatically when an invoice is issued, before any card is charged, as an allocation (`SourceType = 'CreditBalance'`), and it leaves only as such an allocation or as a refund to an original payment. Sources, caps, codes and auto-apply are defaults when the project has none; the owner's and accountant's rules win, while the ledger, the guarded update, one currency per balance and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Credits are rare and entered by staff, applied by hand to the next invoice |
| Standard | Proration and overpayment credits, auto-apply at issue, goodwill with limits, refunds of balance |
| Advanced | Several currencies per customer, expiring promotional credit, balance transfer between accounts of one group |

## Rules

### Minimum — always, never cut

- `CustomerBalanceEntries (TenantId, CustomerId, Currency, AmountMinor, SourceType, SourceId, ActorId, Reason)`, never updated or deleted, unique `(TenantId, SourceType, SourceId)`: one proration change, one credit note or one overpayment can create credit once.
- `CustomerBalances.BalanceMinor` has `CHECK ("BalanceMinor" >= 0)`; a debit is `SET "BalanceMinor" = "BalanceMinor" - $1 WHERE … AND "BalanceMinor" >= $1`, no row → `409 CREDIT_BALANCE_INSUFFICIENT`.
- A balance is in one currency; an EGP balance never pays a USD invoice and is never converted by a guess (`domains/billing/multi-currency-billing.md`).
- Credit is a tender, not a discount: applying it reduces `OpenMinor`, never the invoice's net or VAT (`domains/commerce/checkout-tax-shipping-totals.md`), and the invoice shows it as "credit applied".
- Customer and invoice are loaded by id and the caller's `TenantId`; a foreign id is `404 CUSTOMER_NOT_FOUND` / `404 INVOICE_NOT_FOUND`. Amounts entered by staff are positive integers in minor units, at most 15 digits → else `400 VALIDATION_FAILED`.

### Standard — adds

- Sources: `Proration` (negative net of `domains/billing/proration.md`), `CreditNote` (a credit note the accountant marks "to balance", `domains/accounting/credit-notes.md`), `Overpayment` (the unallocated rest of a payment), `Goodwill` (staff), `InvoiceApplied` and `RefundOut` (negative), `Reversal`.
- Credit for unused time of an already issued invoice is a credit note against that invoice first (VAT reduced there, `domains/billing/vat-egypt.md`); the credit note's gross becomes the balance. Goodwill credit with no original invoice: the accountant decides whether it is a credit note or a discount on the next invoice; the code follows that one setting.
- Auto-apply at issue: lock the invoice, then the balance row; apply `min(BalanceMinor, OpenMinor)`; a zero remainder marks the invoice `Paid` with no provider call; otherwise the card is charged only the remainder (`domains/payments-egypt/saved-cards-tokenization.md`).
- Goodwill needs the `billing.credit.grant` permission, a reason and an audit row (`backend/data/audit-log.md`); above the role's cap (default 1,000.00 EGP per grant) → `403 CREDIT_ABOVE_ROLE_LIMIT`.
- Refund of a balance goes to the customer's original payments, newest first, each capped by what that payment can still refund (`domains/billing/refunds.md`); goodwill credit is not refundable as cash unless the owner says so. More than refundable → `409 REFUND_EXCEEDS_PAID`.
- A voided invoice that consumed credit returns it with a `Reversal` entry keyed by the invoice, once.
- Billing credit does not expire unless the owner states a rule confirmed by their lawyer; expiry is then a negative entry, never an edit.
- Closing or offboarding a customer requires a zero balance: refund it or record the owner's decision (`domains/saas/tenant-offboarding.md`).

### Advanced — adds

- One balance per currency per customer; reports show each currency separately.
- Transfer between two customers of one corporate group is two entries in one transaction, approved by a second person.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Balance 120.00, next invoice 100.00 | 100.00 applied, invoice `Paid` without a provider call, 20.00 remains |
| Balance 30.00, invoice 100.00, saved card on file | 30.00 applied, the card is charged 70.00 with the invoice's idempotency key |
| Two invoices for one customer issued in parallel, balance 50.00 | Balance row locked: the first takes 50.00, the second applies 0 and charges in full |
| Proration job retried for the same change | Unique `(TenantId, 'Proration', ChangeId)`: one credit entry |
| Invoice voided after 100.00 of credit was applied | One `Reversal` entry returns 100.00; a second void attempt changes nothing |
| USD balance, EGP invoice | Not applied; balance stays; the invoice is charged normally |
| Staff grants 5,000.00 goodwill with a 1,000.00 role cap | `403 CREDIT_ABOVE_ROLE_LIMIT`; no entry |
| Amount `-50`, `"10.5"`, `1e9` (not a string of digits) | `400 VALIDATION_FAILED`; nothing written |
| Staff of tenant A posts a credit for tenant B's customer id | `404 CUSTOMER_NOT_FOUND`; no entry |
| Old customers with a `Credit` column and no entries | Migration writes one opening entry per customer keyed `('Opening', CustomerId)` equal to the column; reports then read only the ledger |
| Data at 100×: 2M entries, 50k invoices issued in one billing run | Apply reads one cached balance row per invoice; history on index `(TenantId, CustomerId, Currency, CreatedAt)`; no sums over the ledger in the run |
| Twice / parallel: refund of the balance clicked twice | Guarded update: the second finds the balance already reduced → `409 CREDIT_BALANCE_INSUFFICIENT`; one refund row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyCreditBalance(Tx: TTx, TenantId: string, InvoiceId: string, Today: string) {
  const [Inv] = await Tx.select({ CustomerId: Invoices.CustomerId, Currency: Invoices.Currency, OpenMinor: Invoices.OpenMinor, Status: Invoices.Status })
    .from(Invoices).where(and(eq(Invoices.Id, InvoiceId), eq(Invoices.TenantId, TenantId))).for("update")
  if (!Inv) throw new AppError("INVOICE_NOT_FOUND", 404)
  if (Inv.Status !== "issued" || Inv.OpenMinor === 0n) return 0n
  const Owner = and(eq(CustomerBalances.TenantId, TenantId), eq(CustomerBalances.CustomerId, Inv.CustomerId), eq(CustomerBalances.Currency, Inv.Currency))
  const [Bal] = await Tx.select({ BalanceMinor: CustomerBalances.BalanceMinor }).from(CustomerBalances).where(Owner).for("update")
  const Available = Bal?.BalanceMinor ?? 0n
  const Apply = Available < Inv.OpenMinor ? Available : Inv.OpenMinor
  if (Apply === 0n) return 0n
  const [Entry] = await Tx.insert(CustomerBalanceEntries).values({
    TenantId, CustomerId: Inv.CustomerId, Currency: Inv.Currency, AmountMinor: -Apply, SourceType: "InvoiceApplied", SourceId: InvoiceId,
  }).onConflictDoNothing().returning({ Id: CustomerBalanceEntries.Id })
  if (!Entry) return 0n
  await Tx.update(CustomerBalances).set({ BalanceMinor: sql`${CustomerBalances.BalanceMinor} - ${Apply}` })
    .where(and(Owner, gte(CustomerBalances.BalanceMinor, Apply)))
  await Tx.update(Invoices).set({
    OpenMinor: sql`${Invoices.OpenMinor} - ${Apply}`,
    PaymentStatus: sql`CASE WHEN ${Invoices.OpenMinor} = ${Apply} THEN 'Paid' ELSE 'PartiallyPaid' END`,
  }).where(and(eq(Invoices.Id, InvoiceId), eq(Invoices.TenantId, TenantId), gte(Invoices.OpenMinor, Apply)))
  await Tx.insert(Allocations).values({ TenantId, SourceType: "CreditBalance", SourceId: Entry.Id, InvoiceId, AmountMinor: Apply, AllocationDate: Today })
  return Apply
}
```

It runs inside the issue transaction, after the invoice number is taken and before the charge job is enqueued, so the charge reads the reduced `OpenMinor`. Locks are always invoice first, then balance. `CustomerBalances` has primary key `(TenantId, CustomerId, Currency)`; crediting uses the same guarded relative update with `+`, inserting the row on first use with `ON CONFLICT DO UPDATE`. The `InvoiceApplied` entry is keyed by the invoice, so credit is applied to an invoice once, at issue; credit that arrives later waits for the next invoice.

## Verify

- [ ] `[M]` Sum of `CustomerBalanceEntries` per customer and currency equals `CustomerBalances.BalanceMinor` after a parallel test of 100 credits and applications.
- [ ] `[M]` Applying credit never changes an invoice's net or VAT, only its open amount.
- [ ] `[S]` Issuing two invoices at once against a 50.00 balance applies 50.00 in total.
- [ ] `[S]` Voiding an invoice twice returns its credit once.
- [ ] `[S]` Goodwill above the role cap returns `403`; another tenant's customer returns `404`.

## Pitfalls

- **Credit applied as a discount line** → VAT base shrinks and the tax return is wrong → a tender allocation, VAT handled by a credit note.
- **Balance overwritten from app code (`SET "BalanceMinor" = 70`)** → parallel invoices spend the same credit → guarded relative update.
- **Refunding balance to "any card"** → money sent somewhere it never came from → refund against original payments only.
- **Netting currencies** → USD credit pays EGP invoices at a made-up rate → one balance per currency.

## Related

`domains/billing/proration.md` · `domains/billing/refunds.md` · `domains/accounting/accounts-receivable.md` · `domains/accounting/credit-notes.md` · `domains/fintech/wallets.md` · `backend/data/money.md` · `backend/data/concurrency.md`
