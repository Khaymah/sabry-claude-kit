# Double entry behind wallets

- **Situation:** a wallet platform that must prove where customer money is: platform float, money in transit at the gateway, fee revenue, unknown incoming transfers, "مجموع الارصدة مش مساوي اللي في البنك", safeguarding customer funds, books for the accountant.
- **Skip when:** wallet balance is store credit with no real money behind it; or an accounting system receives daily summaries and owns the books (`domains/accounting/general-ledger.md`). The customer-side ledger, holds and limits are `domains/fintech/wallets.md`; this file adds only the other side of each movement.
- **Decision:** every wallet movement is one journal of two or more postings that sum to zero per currency across ledger accounts (customer and merchant wallets as liabilities; gateway clearing, bank safeguarding, payout clearing, fee revenue and suspense as system accounts), checked by a deferred database trigger; so the total owed to wallet holders always equals the cash at the bank plus money in transit, and any gap is visible on a named account. Account names, the posting map and the books' sign display the accountant chose win; balanced journals, append-only postings and the tenant filter stay absolute. Safeguarding ratios and where funds must sit are configuration confirmed with the licence holder and current CBE rules.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Wallets backed by real money through one gateway and one bank account |
| Standard | Payouts, fees, unknown transfers, daily invariant checks, export to the books |
| Advanced | Regulated e-money, several currencies or banks, tens of millions of postings |

## Rules

### Minimum — always, never cut

- `LedgerAccounts (Id, TenantId, Kind, Currency, OwnerId)` with `Kind` in `CustomerWallet`, `MerchantWallet`, `GatewayClearing`, `BankSafeguard`, `PayoutClearing`, `FeeRevenue`, `FeeExpense`, `Suspense`, `OpeningBalance`; unique `(TenantId, Kind, Currency, OwnerId) NULLS NOT DISTINCT`, so each system account (no owner) exists once.
- Domain playbooks add kinds; this is the one list (a new kind is added here first): escrow and marketplaces `Escrow`, `CampaignEscrow`, `CircleEscrow`, `CircleBonusExpense`, `GuaranteeFund`, `MemberReceivable`, `PartnerPrefund`; agents and billers `AgentWallet`, `OfficerCash`, `BranchCash`, `CommissionIncome`, `CommissionExpense`, `BillerClearing`, `AggregatorReceivable`; lending and insurance `LoanReceivable`, `InterestIncome`, `LoanLossAllowance`, `Recoveries`, `InsurancePayable`, `InsuranceReceivable`; cards and merchants `CardSettlement`, `CardholderReceivable`, `MerchantPending`, `MerchantReserve`, `MerchantCashbackReceivable`, `CashbackPending`, `CashbackExpense`; tax and FX `VatPayable`, `FxPosition`, `FxGainLoss`; client trust money (`domains/legal/client-trust-accounts.md`) `TrustBank`, `ClientTrust`, `TrustUnallocated`, `FirmOperatingBank`, `AccountsReceivable`.
- `Journals (Id, TenantId, Kind, ReferenceType, ReferenceId, BusinessDate)` unique `(TenantId, ReferenceType, ReferenceId, Kind)`; `Postings (Id, JournalId, AccountId, AmountMinor, Currency, CreatedAt)`. A replayed event hits the unique key and posts nothing.
- Sign convention, written once: positive is debit, negative is credit. A liability's displayed balance is the negated sum, in one function.
- Balance is enforced twice: the posting function rejects an unbalanced set before inserting, and a `DEFERRABLE INITIALLY DEFERRED` constraint trigger rejects the commit if any journal's postings do not sum to zero per currency.
- The app's database role has no `UPDATE` or `DELETE` on `Journals` and `Postings`; corrections are reversing journals.
- Every posting's account belongs to the journal's tenant; the posting function loads accounts with the tenant filter, and the trigger checks it too.
- The cached `Wallets.Balance` of `wallets.md` changes in the same transaction as the journal that touches that wallet's account.

### Standard — adds

- Posting map (defaults; the accountant's map wins): top-up confirmed Dr `GatewayClearing` Cr `CustomerWallet`; settlement Dr `BankSafeguard` (net) Dr `FeeExpense` (fee) Cr `GatewayClearing` (gross); spend at a merchant Dr `CustomerWallet` Cr `MerchantWallet`; fee charged to a customer Dr `CustomerWallet` Cr `FeeRevenue`; payout created Dr `MerchantWallet` Cr `PayoutClearing`; bank confirms Dr `PayoutClearing` Cr `BankSafeguard`; returned payout reverses the first payout journal.
- Unknown incoming money: Dr `BankSafeguard` Cr `Suspense`; once identified, Dr `Suspense` Cr the owner's wallet. `Suspense` is aged and must trend to zero.
- Daily invariants per tenant and currency: all postings sum to zero; `BankSafeguard + GatewayClearing − PayoutClearing` covers wallet liabilities by the configured ratio; `GatewayClearing` items older than the settlement lag are listed (`domains/fintech/reconciliation.md`). Alerts, never auto-fixes.
- `BusinessDate` is the Africa/Cairo date of the event, stored as `date` beside the timestamp; day reports group by it.
- Export to the books is one summarised journal per day per account kind, keyed `(TenantId, BusinessDate, Kind)` (`domains/accounting/general-ledger.md`).

### Advanced — adds

- `AccountDailyBalances` snapshots per account and day feed statements and invariants without scanning postings.
- `Postings` partitioned by month; FX between currencies only through FX accounts with stored rates (`domains/accounting/multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Code builds a journal of +100.00 and −99.99 | The posting function throws `JOURNAL_UNBALANCED` before insert; the deferred trigger is the backstop at commit |
| Fee 250 bp of 99.99 | Fee rounded once by the stated rule (half-up by default: 9,999 × 250 / 10,000 = 249.975 → 250 piasters = 2.50); the customer posting is 102.49, so the journal balances by construction |
| Settlement net is 3.00 less than gross minus our expected fee | Difference posted to `Suspense` and alerted; never absorbed into `FeeExpense` silently |
| Gateway reverses a top-up after the customer spent it | The reversal would push the wallet below zero: journal refused, case to `Review`; never a negative customer balance |
| Bank transfer arrives with no matching customer | Dr `BankSafeguard` Cr `Suspense`; resolved later by a second journal referencing the first |
| A posting references an account of another tenant | Account lookup by `TenantId` finds nothing: `404 LEDGER_ACCOUNT_NOT_FOUND`; the trigger rejects it if code bypasses the lookup |
| Event at 23:58 Cairo on a DST change day | `BusinessDate` from the Cairo calendar date; the timestamp stays UTC |
| Data at 100×: 50M postings, 2,000 journals a second | Balances from cached wallet columns and daily snapshots; system accounts have no cached balance row, so journals never queue on one hot row; statements keyset-paged 100 per page on index `(AccountId, CreatedAt, Id)`; invariants on per-day aggregates; monthly partitions |
| Twice / parallel: the same top-up webhook processed twice at once | Unique `(TenantId, ReferenceType, ReferenceId, Kind)` on `Journals`: one journal, the second returns quietly |
| Existing wallets with single-sided entries only | Migration posts one opening journal per wallet against `OpeningBalance` so totals tie from that date; history before it is not rebuilt |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostJournal(Tx: TTx, TenantId: string, Head: TJournalHead, Lines: { AccountId: string; AmountMinor: bigint }[]) {
  if (Lines.length < 2) throw new AppError("JOURNAL_UNBALANCED", 500)
  const Accounts = await Tx.select({ Id: LedgerAccounts.Id, Currency: LedgerAccounts.Currency }).from(LedgerAccounts)
    .where(and(eq(LedgerAccounts.TenantId, TenantId), inArray(LedgerAccounts.Id, [...new Set(Lines.map((L) => L.AccountId))])))
  const CurrencyOf = new Map(Accounts.map((A) => [A.Id, A.Currency]))
  if (Lines.some((L) => !CurrencyOf.has(L.AccountId))) throw new AppError("LEDGER_ACCOUNT_NOT_FOUND", 404)
  const Sums = new Map<string, bigint>()
  for (const L of Lines) Sums.set(CurrencyOf.get(L.AccountId)!, (Sums.get(CurrencyOf.get(L.AccountId)!) ?? 0n) + L.AmountMinor)
  if ([...Sums.values()].some((S) => S !== 0n)) throw new AppError("JOURNAL_UNBALANCED", 500)
  const [Journal] = await Tx.insert(Journals).values({ TenantId, ...Head }).onConflictDoNothing().returning({ Id: Journals.Id })
  if (!Journal) return null
  await Tx.insert(Postings).values(Lines.map((L) => ({ JournalId: Journal.Id, AccountId: L.AccountId, AmountMinor: L.AmountMinor, Currency: CurrencyOf.get(L.AccountId)! })))
  return Journal.Id
}
```

The backstop, in a hand-written migration:

```sql
CREATE FUNCTION "AssertJournalBalanced"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "Postings" P WHERE P."JournalId" = NEW."JournalId" GROUP BY P."Currency" HAVING SUM(P."AmountMinor") <> 0)
     OR EXISTS (SELECT 1 FROM "Postings" P JOIN "LedgerAccounts" A ON A."Id" = P."AccountId" JOIN "Journals" J ON J."Id" = P."JournalId"
                WHERE P."JournalId" = NEW."JournalId" AND (A."TenantId" <> J."TenantId" OR A."Currency" <> P."Currency")) THEN
    RAISE EXCEPTION 'journal % is unbalanced or crosses tenants', NEW."JournalId";
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "PostingsBalanced" AFTER INSERT ON "Postings"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "AssertJournalBalanced"();
REVOKE UPDATE, DELETE ON "Journals", "Postings" FROM app_role;
```

A `null` return means the journal already exists (replay); the caller skips the cached balance update too.

The shared wallet helpers, defined once here and called by the other fintech playbooks (`agent-cash-in-out.md`, `bill-payments.md`, `microfinance-loans.md`, `crowdfunding.md`, `savings-groups-gameya.md`, `payouts.md`):

```ts
export async function AccountOf(Tx: TTx, TenantId: string, Kind: string, Currency: string, OwnerId: string | null = null) {
  const [Row] = await Tx.select({ Id: LedgerAccounts.Id }).from(LedgerAccounts).where(and(eq(LedgerAccounts.TenantId, TenantId), eq(LedgerAccounts.Kind, Kind),
    eq(LedgerAccounts.Currency, Currency), OwnerId === null ? isNull(LedgerAccounts.OwnerId) : eq(LedgerAccounts.OwnerId, OwnerId)))
  if (!Row) throw new AppError("LEDGER_ACCOUNT_NOT_FOUND", 404)
  return Row.Id
}

async function MoveWallet(Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Delta: bigint, ReferenceType: string, ReferenceId: string) {
  if (Delta === 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  const Mine = and(eq(Wallets.TenantId, TenantId), eq(Wallets.OwnerId, OwnerId), eq(Wallets.Currency, Currency))
  const [Row] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} + ${Delta}` })
    .where(and(Mine, Delta < 0n ? and(eq(Wallets.Status, "Active"), sql`${Wallets.Balance} - ${Wallets.Held} >= ${-Delta}`) : ne(Wallets.Status, "Closed")))
    .returning({ Id: Wallets.Id, Balance: Wallets.Balance })
  if (!Row) {
    const [Exists] = await Tx.select({ Id: Wallets.Id }).from(Wallets).where(Mine)
    throw Exists ? new AppError(Delta < 0n ? "INSUFFICIENT_FUNDS" : "WALLET_CLOSED", 409) : new AppError("WALLET_NOT_FOUND", 404)
  }
  await Tx.insert(LedgerEntries).values({ TenantId, WalletId: Row.Id, Kind: "Movement", Amount: Delta, BalanceAfter: Row.Balance,
    IdempotencyKey: `${ReferenceType}:${ReferenceId}:${Delta < 0n ? "out" : "in"}`, ReferenceType, ReferenceId })
  return Row
}

export const DebitWallet = (Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Amount: bigint, ReferenceType: string, ReferenceId: string) =>
  MoveWallet(Tx, TenantId, OwnerId, Currency, Amount > 0n ? -Amount : 0n, ReferenceType, ReferenceId)
export const CreditWallet = (Tx: TTx, TenantId: string, OwnerId: string, Currency: string, Amount: bigint, ReferenceType: string, ReferenceId: string) =>
  MoveWallet(Tx, TenantId, OwnerId, Currency, Amount > 0n ? Amount : 0n, ReferenceType, ReferenceId)
```

Wallets are found by owner (`domains/fintech/wallets.md`: one per `(TenantId, OwnerId, Currency)`), so a caller can never debit a wallet id it does not own; an agent's float wallet is owned by its `Agents.Id`. The entry key `<ReferenceType>:<ReferenceId>:out|in` is unique per wallet, so a replayed reference cannot move money twice.

## Verify

- [ ] `[M]` Inserting an unbalanced set of postings directly in SQL fails at commit.
- [ ] `[M]` The app role cannot `UPDATE` or `DELETE` a posting.
- [ ] `[M]` The same top-up processed twice creates one journal.
- [ ] `[S]` After a seeded day of top-ups, spends, fees and payouts, all postings sum to zero and wallet liabilities equal `BankSafeguard + GatewayClearing − PayoutClearing`.
- [ ] `[A]` Statements built from daily snapshots equal statements built from raw postings.

## Pitfalls

- **Single-sided wallet entries only** → the bank gap has no name → a counter-posting for every entry.
- **Netting fees into the customer posting** → fee revenue invisible, totals never tie → separate fee lines.
- **Fixing a wrong posting with `UPDATE`** → audit gone → reversing journal.
- **A plain (non-deferred) row trigger** → the first line of every journal fails → `DEFERRABLE INITIALLY DEFERRED`.

## Related

`domains/fintech/wallets.md` · `domains/fintech/reconciliation.md` · `domains/fintech/payouts.md` · `domains/accounting/journal-entries.md` · `domains/accounting/general-ledger.md` · `backend/data/money.md`
