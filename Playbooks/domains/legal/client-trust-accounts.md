# Client trust money (law firms)

- **Situation:** a law firm holds money that belongs to clients: expense advances for court fees and experts (أمانة مصاريف / أمانة خبير), settlement or judgment proceeds collected for a client, deposits before a purchase; "we paid client A's court fee from client B's money", "transfer our fees from the client's balance", "the bank balance does not match the clients' balances", a cheque that bounced after we spent it.
- **Skip when:** the firm never holds client money (clients pay courts and experts themselves) or a bank escrow product holds it. Fees and invoices: `domains/legal/legal-billing.md`; wallets for many retail users: `domains/fintech/wallets.md`.
- **Decision:** client money lives in designated trust bank accounts and a trust ledger kept apart from the firm's own books: double-entry journals (`domains/fintech/wallet-double-entry.md`) between `TrustBank` and one `ClientTrust` account per client and matter, whose cached balance and cleared balance never go below zero; money leaves only against that matter's cleared balance, a transfer to the firm requires an issued invoice and the client's authorisation, and a monthly three-way reconciliation (bank = trust ledger = sum of client balances) must tie before the month closes. Professional rules on client money are for the firm's lawyers to confirm; account names, approval roles and codes are defaults when the project has none; segregation, non-negative balances and balanced journals are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One trust bank account, a few clients, payments approved by a partner |
| Standard | Many clients and matters, cheques, collections from opponents, two signatories, monthly three-way reconciliation |
| Advanced | Several trust accounts or currencies, interest on trust money, dormant-balance handling, auditor exports |

Any firm that holds client money uses at least Standard: an error is a professional-conduct matter, not a bookkeeping one.

## Rules

### Minimum — always, never cut

- Ledger account kinds added to the wallet double-entry list: `TrustBank` (one per trust bank account), `ClientTrust` (one per `(ClientId, MatterId)`), `TrustUnallocated`, `FirmOperatingBank`, `FeeRevenue`, `AccountsReceivable`. Journals sum to zero; postings are append-only; corrections are reversing journals.
- `TrustBalances(TenantId, ClientId, MatterId, BalanceMinor, ClearedMinor)`, primary key `(TenantId, MatterId)` (a matter has one client), with `CHECK (0 <= "ClearedMinor" AND "ClearedMinor" <= "BalanceMinor")`, changed only in the same transaction as the journal.
- Paying out (court fee, expert, refund to the client, transfer to the firm) is `UPDATE "TrustBalances" SET "BalanceMinor" = "BalanceMinor" - $1, "ClearedMinor" = "ClearedMinor" - $1 WHERE "TenantId" = $t AND "MatterId" = $m AND "ClearedMinor" >= $1 RETURNING`; no row → `409 TRUST_INSUFFICIENT`. Another client's balance is never a fallback.
- A journal touches `ClientTrust` accounts of one matter only; moving money between clients or matters needs both clients' written authorisation recorded, else `409 TRUST_CROSS_CLIENT`.
- The firm's own money never enters a trust account and trust money never pays the firm's expenses; postings between `TrustBank` and `FirmOperatingBank` exist only for invoiced fees (out) and for covering a shortfall the firm caused (in, partner-approved).
- Transfer to the firm: the invoice is issued and sent to the client first, the client's authorisation (engagement-letter clause or a specific consent) is recorded, and the amount is at most the invoice's open amount → else `409 INVOICE_REQUIRED`.
- Every query and update filters `TenantId` and the matter access predicate of `domains/legal/case-management.md`; a matter, client or payment id outside it → `404`. Amounts are integer piasters validated at the edge.

### Standard — adds

- Receipts: a cheque or transfer increases `BalanceMinor` on receipt and `ClearedMinor` only when the bank confirms clearing (bank statement line or manual confirmation with the statement reference); spending uses cleared money only.
- Money that arrives without an identified client goes to `TrustUnallocated`, never to the firm; it is allocated later by a second journal that references the first.
- Payments out need two approvers (maker-checker, `backend/workflows/approvals.md`); the approver may not be the requester. Large payments to clients go to a bank account in the client's name, verified at matter opening.
- Collections from opponents: judgment or settlement money is received into the client's trust balance in full, then paid out to the client net of fees only after the fee invoice and the client's approval of the statement.
- Monthly three-way reconciliation per trust bank account (`domains/accounting/bank-reconciliation.md`): bank closing balance (adjusted for listed outstanding items) = `TrustBank` ledger balance = sum of `ClientTrust` balances plus `TrustUnallocated`. A difference blocks the month's close and alerts the managing partner; it is never plugged.
- Bank charges on a trust account are paid by the firm, never shared out over client balances.
- Client statements per matter: opening balance, receipts, payments, closing balance, from postings; a matter closes only at zero trust balance.

### Advanced — adds

- Dormant balances (no movement for the owner's period, default 12 months) are listed for return to the client.
- Interest earned on pooled trust money and who it belongs to: a rule row the firm's lawyers and accountant confirm.
- Trust accounts in several currencies never net against each other.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Court fee 5,000.00 for matter A whose cleared balance is 3,000.00 while client B holds 50,000.00 | `409 TRUST_INSUFFICIENT`; the firm may pay from its own account as a recoverable disbursement (`legal-billing.md`), never from B's balance |
| Client deposits a 20,000.00 cheque, lawyer asks to pay the expert the same day | Balance shows 20,000.00, cleared 0: `409 TRUST_INSUFFICIENT` until clearing is confirmed |
| A cleared cheque is later returned by the bank (rare) after part was spent | The reversal alone would break the `CHECK`; it is posted together with a partner-approved firm cover (`FirmOperatingBank → TrustBank`, client owes the firm) in one transaction; alert to the managing partner |
| Transfer of 30,000.00 fees to the firm before any invoice exists | `409 INVOICE_REQUIRED` |
| Deposit of 7,500.00 with an unreadable reference | Posted to `TrustUnallocated`; listed daily until allocated; never recognised as fee revenue |
| Month-end: bank 1,204,000.00, `TrustBank` ledger 1,204,000.00, client balances plus unallocated 1,203,500.00 | Close blocked; the 500.00 gap is investigated (a posting to the wrong account); nothing is plugged |
| Lawyer not on the matter requests its trust statement, or a matter id of another tenant | `404` |
| Data at 100×: 40k client-matter balances, 2M postings | Balances from `TrustBalances` by primary key; statements keyset-paged on `(AccountId, CreatedAt, Id)`; the reconciliation sums one aggregate per account, not per posting in JS |
| Twice / parallel: two payment requests against the last 10,000.00 of one matter | The guarded update lets one through; the other `409 TRUST_INSUFFICIENT`; one journal |
| Twice: the same bank-statement line imported twice for clearing | Unique `(TenantId, BankLineId)` on clearing records: cleared once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PayFromTrust(Ctx: TCtx, In: { PaymentId: string; MatterId: string; AmountMinor: bigint; PayeeKind: "Court" | "Expert" | "Client" | "Firm"; InvoiceId?: string }) {
  if (In.AmountMinor <= 0n || In.AmountMinor > 999_999_999_999_999n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Matter] = await Tx.select({ ClientId: Matters.ClientId }).from(Matters)
      .where(and(eq(Matters.TenantId, Ctx.TenantId), eq(Matters.Id, In.MatterId), CanAccessMatter(Ctx, Matters.Id)))
    if (!Matter) throw new AppError("MATTER_NOT_FOUND", 404)
    if (In.PayeeKind === "Firm") await AssertInvoicedAndAuthorised(Tx, Ctx.TenantId, In.MatterId, In.InvoiceId, In.AmountMinor)
    const Debited = await Tx.update(TrustBalances)
      .set({ BalanceMinor: sql`${TrustBalances.BalanceMinor} - ${In.AmountMinor}`, ClearedMinor: sql`${TrustBalances.ClearedMinor} - ${In.AmountMinor}` })
      .where(and(eq(TrustBalances.TenantId, Ctx.TenantId), eq(TrustBalances.MatterId, In.MatterId), gte(TrustBalances.ClearedMinor, In.AmountMinor)))
      .returning({ ClearedMinor: TrustBalances.ClearedMinor })
    if (Debited.length === 0) throw new AppError("TRUST_INSUFFICIENT", 409)
    const ClientTrust = await TrustAccountFor(Tx, Ctx.TenantId, Matter.ClientId, In.MatterId)
    const Bank = await AccountOf(Tx, Ctx.TenantId, "TrustBank", "EGP")
    const Lines = [{ AccountId: ClientTrust, AmountMinor: In.AmountMinor }, { AccountId: Bank, AmountMinor: -In.AmountMinor }]
    if (In.PayeeKind === "Firm") Lines.push(
      { AccountId: await AccountOf(Tx, Ctx.TenantId, "FirmOperatingBank", "EGP"), AmountMinor: In.AmountMinor },
      { AccountId: await AccountOf(Tx, Ctx.TenantId, "AccountsReceivable", "EGP"), AmountMinor: -In.AmountMinor })
    const JournalId = await PostJournal(Tx, Ctx.TenantId, { Kind: `TrustPay${In.PayeeKind}`, ReferenceType: "TrustPayment", ReferenceId: In.PaymentId }, Lines)
    if (!JournalId) throw new AppError("PAYMENT_ALREADY_POSTED", 409)
    return { JournalId, ClearedMinor: Debited[0].ClearedMinor }
  })
}
```

`PostJournal` is the balanced, idempotent posting function and `AccountOf` the account lookup of `domains/fintech/wallet-double-entry.md` (trust money is held in EGP here); `TrustAccountFor` returns the client's trust ledger account (an `AccountOf` row of `Kind` `ClientTrust`), created with the matter; a replayed `PaymentId` returns `null`, and the throw rolls back the balance decrement with it. The payment row itself reaches this function only from `Approved` through the guarded `Approved → Executed` update of `backend/workflows/approvals.md`. `AssertInvoicedAndAuthorised` locks the invoice row, throws `409 INVOICE_REQUIRED` unless it is issued, belongs to the matter, has an authorisation on file and an open amount of at least `AmountMinor`, and records the receivable allocation in the same transaction, so a second transfer sees the reduced open amount. The `ClientTrust` ledger account is the wallet-double-entry `LedgerAccounts` row with `Kind = 'ClientTrust'` and `OwnerId` = the matter id.

Other stacks: any accounting core that enforces balanced journals, with the trust sub-ledger as its own set of accounts and the same guarded balance.

## Verify

- [ ] `[M]` A payment above the matter's cleared balance fails even when other matters hold money.
- [ ] `[M]` No code path posts `TrustBank` against `FeeRevenue` or a firm expense account (test over the posting map).
- [ ] `[S]` An uncleared cheque cannot be spent; after clearing it can.
- [ ] `[S]` The three-way reconciliation of a seeded month ties to the piaster, and a planted 500.00 error blocks the close.
- [ ] `[S]` Two parallel payments over the last balance: one journal, one 409.
- [ ] `[A]` Dormant balances older than the owner's period are listed per client.

## Pitfalls

- **One "client balances" number for the whole trust account** → client A's fee paid with client B's money → a balance per client and matter.
- **Spending on deposit instead of on clearing** → a bounced cheque leaves a negative client → cleared balance.
- **Fees taken from trust before invoicing** → the client never saw what was taken → invoice and authorisation first.
- **Plugging the reconciliation difference** → the error stays hidden → close blocked until found.

## Related

`domains/fintech/wallet-double-entry.md` · `domains/legal/legal-billing.md` · `domains/legal/case-management.md` · `domains/accounting/bank-reconciliation.md` · `backend/workflows/approvals.md` · `backend/data/money.md`
