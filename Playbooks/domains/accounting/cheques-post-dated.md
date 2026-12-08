# Post-dated cheques

- **Situation:** "شيكات اجلة", "اوراق القبض", "اوراق الدفع", "شيكات تحت التحصيل", a customer pays with 12 monthly cheques, depositing cheques on their due date, "الشيك رجع" (bounced), endorsing a customer's cheque to a supplier (تظهير), our own cheque book and issued cheques, replacing a bounced cheque.
- **Skip when:** the business never takes or writes cheques. The short rule in `domains/accounting/accounts-receivable.md` is enough when cheques are rare and always deposited the same day.
- **Decision:** every cheque is one register row with a state machine (`InHand` → `Deposited` → `Cleared` | `Bounced`, plus `Endorsed`, `Returned`, `Replaced`), each move a conditional update that posts its own entry keyed by `(SourceType, ChequeId, Purpose)`; whether a received cheque reduces the customer balance on receipt (notes receivable) or only on clearance is one tenant policy confirmed by the accountant, and a bounce reverses exactly what the earlier moves posted. Account names, the policy, deposit lead days and fee rules the owner or accountant states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Received cheques register, deposit, clear, bounce |
| Standard | Receivable policy, under-collection account, endorsement, issued cheques from cheque books, maturity dashboard |
| Advanced | Bank collection files, exposure in credit limits, replacement and partial replacement, foreign-currency cheques |

## Rules

### Minimum — always, never cut

- `ChequesReceived (Id, TenantId, CustomerId, BankCode, ChequeNo, DrawerAccountNo, AmountMinor, Currency, MaturityDate date, Status, Attempt, DepositBankAccountId, Version)` unique `(TenantId, BankCode, ChequeNo, DrawerAccountNo)`; a second entry of the same cheque → 409 `CHEQUE_DUPLICATE`. One register only: a project that already has the `Cheques` table of `domains/real-estate/payment-plans.md` uses it as this register (`Received` = `InHand`, `Number` = `ChequeNo`, `DueDate` = `MaturityDate`), never a second table.
- Every move is `UPDATE … SET "Status" = $to WHERE "Status" = $from RETURNING`; no row → 409 `CHEQUE_STATE_CONFLICT`. Allowed: `InHand` → `Deposited` | `Endorsed` | `Returned` | `Replaced` (the customer swaps a cheque before deposit, `domains/real-estate/payment-plans.md`); `Deposited` → `Cleared` | `Bounced`; `Endorsed` → `Bounced` (returned by the supplier); `Cleared` → `Bounced` (the bank returns it after crediting us); `Bounced` → `Deposited` (redeposit, `Attempt + 1`) | `Returned` | `Replaced`.
- Each move posts through `PostDocument` with `SourceType = 'ChequeReceived'` and `Purpose` = event plus attempt (`Deposit:2`), so a retried click or job posts once (`domains/accounting/general-ledger.md`).
- Dates are `date` in the tenant zone; a move dated in a closed period follows `domains/accounting/period-close.md`.
- Amounts are positive integer minor units; cheque and drawer numbers are digits only after normalising Arabic-Indic digits, at most 20 characters → else 400 `VALIDATION_FAILED`.
- A cheque is never deleted; a mistake is `Returned` with a reason, and its entries are reversed.

### Standard — adds

- Policy `ChequeReceivablePolicy`: `OnClearance` (default, matches the receivables playbook): receipt and deposit post nothing, clearance posts debit Bank, credit Receivables (customer party) and allocates; `OnReceipt` (the common Egyptian "اوراق قبض" practice): receipt posts debit `ChequesReceivable`, credit Receivables; deposit moves it to `ChequesUnderCollection`; clearance debits Bank.
- Bounce reverses the receivable effect of what was posted for this attempt (under `OnReceipt`: debit Receivables, credit `ChequesUnderCollection`; under `OnClearance`: nothing was posted) and reverses allocations made from the cheque (`domains/accounting/accounts-receivable.md`); a bank fee posts debit `BankCharges`, credit Bank, and a re-charge to the customer is a debit note only when the owner enables it.
- Endorsement to a supplier (`InHand` → `Endorsed`) posts debit Payables (supplier), credit `ChequesReceivable` and is allowed only under `OnReceipt`; under `OnClearance` → 422 `ENDORSE_NOT_ALLOWED`. An endorsed cheque that bounces revives both debts: debit Receivables (customer), credit Payables (supplier). A late bounce after `Cleared` posts debit Receivables (customer), credit Bank under either policy and reverses the allocations.
- Depositing before `MaturityDate` needs a permitted role and a reason → else 409 `CHEQUE_NOT_MATURE` (the law may allow presentation on sight; confirm with the owner's lawyer, the business rule here is the customer relationship).
- Maturity dashboard: cheques to deposit by date, using the working-day calendar (`backend/data/working-days-holidays-calendar.md`); a daily job reminds, it never deposits.
- Clearance and bounce are confirmed from the bank statement match (`domains/accounting/bank-reconciliation.md`), not from the cashier's memory.
- Issued cheques: `ChequeBooks (Id, TenantId, BankAccountId, FromNo, ToNo)` and `ChequesIssued (Id, TenantId, BookId, ChequeNo, SupplierId, AmountMinor, MaturityDate, Status)` unique `(TenantId, BookId, ChequeNo)`; issue posts debit Payables, credit `ChequesPayable`; presentment posts debit `ChequesPayable`, credit Bank; a spoiled leaf is kept as `Void`, its number never reused.

### Advanced — adds

- Credit exposure = ledger balance + received cheques not yet `Cleared`; credit limits check exposure (`domains/commerce/b2b-price-lists-credit-terms.md`).
- Replacement: a new cheque (or cash) linked by `ReplacesChequeId`; partial replacement leaves the remainder on the customer's balance.
- Foreign-currency cheques follow `domains/accounting/multi-currency.md`; the clearing rate is the bank's, the difference is realised FX.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer hands 12 cheques of 10,000.00 for a 120,000.00 unit | 12 rows `InHand`; under `OnReceipt` 12 entries of 10,000.00 to `ChequesReceivable`; under `OnClearance` none until each clears |
| The same cheque typed again with spaces or Arabic digits in the number | Normalised; 409 `CHEQUE_DUPLICATE` with the existing id |
| Cheque due 15 May deposited on 2 May | 409 `CHEQUE_NOT_MATURE` unless a permitted role confirms with a reason |
| Cheque bounces after its invoice was allocated | Allocation reversed, invoice back to `Open`, customer balance restored; aging as of earlier dates unchanged |
| Redeposit after a bounce, then it clears | `Attempt = 2`; entries `Deposit:2` and `Clear:2`; nothing from attempt 1 is posted again |
| Cheque endorsed to a supplier bounces | Debit Receivables (customer), credit Payables (supplier); the cheque row goes `Bounced` with the endorsement kept |
| Bounce notice for an April deposit arrives after April closed | The bounce is dated the day it is recorded, in the open period; an April date gets 422 `PERIOD_CLOSED` (`domains/accounting/period-close.md`); April's figures never change |
| Old rows: cheques kept in Excel with a single `IsCollected` flag | Imported `InHand` or `Cleared` by that flag; opening `ChequesReceivable` entry equals the sum of `InHand` under `OnReceipt` |
| Data at 100×: 80k cheques in hand across branches | Dashboard reads index `(TenantId, Status, MaturityDate)` with keyset pagination; totals by date in one grouped query |
| Cheque id of another tenant in a deposit call, or amount `"0"` | 404 `CHEQUE_NOT_FOUND` through the tenant filter; 400 `VALIDATION_FAILED` for the amount |
| Twice / parallel: two cashiers deposit the same cheque | The conditional update lets one move it; the other gets 409 `CHEQUE_STATE_CONFLICT`; one entry |
| Twice / parallel: bank-statement match and a manual "cleared" click | Same conditional move; the second gets 409; the source key keeps one `Clear:n` entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TMove = "Deposit" | "Clear" | "Bounce"
const FROM: Record<TMove, string> = { Deposit: "InHand", Clear: "Deposited", Bounce: "Deposited" }
const TO: Record<TMove, string> = { Deposit: "Deposited", Clear: "Cleared", Bounce: "Bounced" }

export async function MoveCheque(Tx: TTx, TenantId: string, ChequeId: string, Move: TMove, EventDate: string, Policy: "OnReceipt" | "OnClearance", DepositBankAccountId?: string) {
  const DepositBank = Move === "Deposit" ? await BankAccountLedgerId(Tx, TenantId, DepositBankAccountId) : null
  const [C] = await Tx.update(ChequesReceived).set({ Status: TO[Move], Version: sql`${ChequesReceived.Version} + 1`, ...(DepositBank ? { DepositBankAccountId } : {}) })
    .where(and(eq(ChequesReceived.TenantId, TenantId), eq(ChequesReceived.Id, ChequeId), eq(ChequesReceived.Status, FROM[Move])))
    .returning()
  if (!C) throw new AppError("CHEQUE_STATE_CONFLICT", 409)
  const M = await MappedAccounts(Tx, TenantId, Policy === "OnReceipt" ? ["Receivables", "ChequesReceivable", "ChequesUnderCollection"] : ["Receivables"])
  const Bank = Move === "Clear" ? await BankAccountLedgerId(Tx, TenantId, C.DepositBankAccountId) : ""
  const Party = { PartyType: "Customer", PartyId: C.CustomerId }
  const Pair = (Dr: string, Cr: string, DrParty = false, CrParty = false) => [
    { AccountId: Dr, DebitMinor: C.AmountMinor, CreditMinor: 0n, ...(DrParty ? Party : {}) },
    { AccountId: Cr, DebitMinor: 0n, CreditMinor: C.AmountMinor, ...(CrParty ? Party : {}) },
  ]
  const Lines = Policy === "OnReceipt"
    ? { Deposit: Pair(M.ChequesUnderCollection, M.ChequesReceivable), Clear: Pair(Bank, M.ChequesUnderCollection), Bounce: Pair(M.Receivables, M.ChequesUnderCollection, true) }[Move]
    : { Deposit: [], Clear: Pair(Bank, M.Receivables, false, true), Bounce: [] }[Move]
  if (Lines.length) await PostDocument(Tx, TenantId, { Type: "ChequeReceived", Id: C.Id, Purpose: `${Move}:${C.Attempt}`, Date: EventDate }, Lines)
  if (Move === "Clear" && Policy === "OnClearance") await AllocateCheque(Tx, TenantId, C)
  if (Move === "Bounce") await ReverseChequeAllocations(Tx, TenantId, C.Id, EventDate)
}
```

`ReverseChequeAllocations` writes reversing allocation rows for whatever this cheque allocated (`domains/accounting/accounts-receivable.md`); under `OnClearance` a bounce before clearance has none. `MappedAccounts` throws 422 `ACCOUNT_MAPPING_MISSING`; `BankAccountLedgerId` reads the bank account's ledger account with the tenant filter and throws 404 `BANK_ACCOUNT_NOT_FOUND` for a missing or foreign id, so a deposit cannot point at another tenant's account; the deposit stores the account, and the clearance reads it from the row. The deposit-before-maturity check and the redeposit (`Bounced` → `Deposited`, `Attempt + 1`) are separate guarded moves; under `OnReceipt` the redeposit posts debit `ChequesUnderCollection`, credit Receivables (customer party) as `Deposit:2`.

## Verify

- [ ] `[M]` Entering the same cheque twice with different spacing fails with 409.
- [ ] `[M]` Parallel deposit of one cheque yields one move and at most one entry.
- [ ] `[S]` Under `OnReceipt`, `ChequesReceivable` + `ChequesUnderCollection` balances equal the sum of `InHand` + `Deposited` cheques.
- [ ] `[S]` A bounce restores the customer's balance and the invoice's open amount exactly.
- [ ] `[A]` Credit exposure includes uncleared cheques and blocks an order above the limit.

## Pitfalls

- **Crediting the customer on receipt and also on clearance** → balance reduced twice → one policy, one posting per event.
- **Deleting the bounced cheque and re-entering it** → history and attempt count lost → `Bounced` → redeposit.
- **Reusing a spoiled cheque-book number** → two cheques with one number at the bank → `Void` leaves stay.

## Related

`domains/accounting/accounts-receivable.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/bank-reconciliation.md` · `domains/accounting/customer-statements.md` · `domains/accounting/general-ledger.md` · `domains/real-estate/payment-plans.md`
