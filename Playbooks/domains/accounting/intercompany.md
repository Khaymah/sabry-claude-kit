# Intercompany transactions

- **Situation:** a group with several legal companies in one system, "حسابات جارية بين الشركات", one company pays an expense for a sister company, management fees or rent charged to a subsidiary, selling goods between group companies, "the balance between the two companies doesn't match", settling intercompany balances.
- **Skip when:** branches of one legal company (that is a cost centre, `domains/accounting/cost-centres.md`), or only one company exists.
- **Decision:** each legal company keeps its own books (`CompanyId` on accounts, periods, counters and entries), and an intercompany transaction is one record that posts both companies' entries in the same database transaction, each balanced on its own, against due-from / due-to accounts tagged with the counterparty company; a cancellation reverses both sides together, and a reconciliation proves that each pair of balances mirrors in transaction currency. Account names, which charges carry VAT, and acceptance rules the group's accountant states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three companies, expenses paid on behalf and recharged, balance pairs |
| Standard | Intercompany invoices that become bills automatically, settlement, reconciliation report, different currencies |
| Advanced | Separate accountants accept the counterpart side, monthly recharges at volume, transfer-pricing evidence |

## Rules

### Minimum — always, never cut

- `Companies (Id, TenantId, Name, TaxRegistrationNo, FunctionalCurrency)`; `CompanyId` is on `Accounts`, `FiscalPeriods`, `JournalEntries`, `AccountMappings` and `DocumentCounters.Kind`, and every entry balances within its company.
- `IntercompanyTransactions (Id, TenantId, FromCompanyId, ToCompanyId, Kind, Currency, AmountMinor, TxnDate, Status, ReversedAt)` with `CHECK ("FromCompanyId" <> "ToCompanyId")`.
- Posting writes both entries in one transaction, `SourceType = 'Intercompany'`, `SourceId` = the transaction id, `Purpose` = `Issue:From` and `Issue:To`, so the ledger's unique source key still holds (`domains/accounting/general-ledger.md`).
- Due-from and due-to lines carry `PartyType = 'Company'` and `PartyId` = the counterparty; posting to an intercompany account without a counterparty → 422 `IC_COUNTERPARTY_REQUIRED`.
- Both companies' periods are locked `FOR SHARE` in company-id order; either closed → 422 `PERIOD_CLOSED` with the company, and neither side is written (`domains/accounting/period-close.md`).
- A cancellation reverses both entries in one transaction; one side is never reversed alone.
- A user needs posting rights in the initiating company; the counterpart side is written by the service, not by the user's rights in the other company (`backend/auth/scoped-access.md`). Tenant filter on every query; a company id from another tenant → 404.

### Standard — adds

- A sale of goods or services between two Egyptian companies is a taxable supply between separate taxpayers: the seller issues a real tax invoice (and e-invoice), the buyer records it as a bill; confirm VAT and withholding treatment with the group's accountant before enabling auto-posting.
- The intercompany invoice in company A creates the bill in company B in the same transaction, linked by unique `IntercompanyLinkId`; when B later pulls the same document from the e-invoice system, it matches by `AuthorityUuid` instead of creating a second bill (`domains/accounting/e-invoice-egypt.md`).
- Settlement: a bank transfer from B to A posts debit due-to / credit Bank in B and debit Bank / credit due-from in A, as one intercompany transaction of `Kind = 'Settlement'`.
- Reconciliation per company pair and currency: A's due-from(B) in transaction currency equals B's due-to(A); differences list the unmatched transactions; manual entries on intercompany accounts are flagged.
- Different functional currencies: each side converts at its own company's rate for the date (`domains/accounting/multi-currency.md`); the pair is compared in transaction currency, and each company revalues its own side (`domains/accounting/fx-revaluation.md`).
- Eliminations are not posted in either company's books; they happen in consolidation (`domains/accounting/consolidation.md`).

### Advanced — adds

- Two-step mode when companies have separate accountants: A posts its side, B's side waits as `Proposed`; the reconciliation shows it "in transit" until B accepts or disputes.
- Monthly recharges (management fees, shared rent) come from `domains/accounting/recurring-journals.md` templates that create intercompany transactions, one per pair and period (unique key).
- Pricing basis (cost plus a mark-up) is stored per agreement as evidence; Egyptian transfer-pricing documentation thresholds are dated rows to confirm with the accountant.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Company A pays 50,000.00 rent for company B | A: debit due-from(B), credit Bank; B: debit Rent expense, credit due-to(A); one transaction id, two balanced entries |
| A's March is open, B's March is closed | 422 `PERIOD_CLOSED` naming company B; nothing posted in A either |
| A cancels the recharge after both sides posted | Both entries reversed in one transaction; reconciliation still zero |
| A (EGP) charges B (USD functional) 1,000.00 USD | A converts at its rate; B books 1,000.00 USD; the pair matches in USD; FX differences sit in each company's own books |
| B's accountant posts a manual entry to due-to(A) | Reconciliation shows a difference with that entry flagged as non-intercompany |
| Same company as sender and receiver | 400 `VALIDATION_FAILED` (constraint mirrored at the edge) |
| Old rows: sister-company balances kept as ordinary customer and supplier balances | Reclassification entries move them to due-from / due-to with the counterparty tag, dated go-live |
| Data at 100×: 20 companies, 40k recharges a month | Reconciliation is one grouped query by `(CompanyId, PartyId, Currency)` on intercompany accounts; recharges posted in batches of 500 transactions per database transaction |
| A company id of another tenant, or a user without rights in company A | 404 `COMPANY_NOT_FOUND`; 403 `COMPANY_ACCESS_DENIED` for the missing right |
| Twice / parallel: the same recharge submitted twice | Idempotency key on the create request (`backend/reliability/idempotency.md`); posting claims `Draft` → `Posted`, so a second post gets 409 `IC_STATE_CONFLICT`; the ledger's unique source key is the last guard: two entries in all, no duplicates |
| Twice / parallel: A posts a recharge while B closes March | B's period share lock vs B's close lock: either both sides commit before the close, or the recharge gets 422 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostIntercompany(Tx: TTx, TenantId: string, Ic: TIntercompany, FromLines: TLine[], ToLines: TLine[]) {
  const Companies = await Tx.select({ Id: CompaniesTable.Id }).from(CompaniesTable)
    .where(and(eq(CompaniesTable.TenantId, TenantId), inArray(CompaniesTable.Id, [Ic.FromCompanyId, Ic.ToCompanyId])))
  if (Companies.length !== 2) throw new AppError("COMPANY_NOT_FOUND", 404)
  const [Claimed] = await Tx.update(IntercompanyTransactions).set({ Status: "Posted" })
    .where(and(eq(IntercompanyTransactions.TenantId, TenantId), eq(IntercompanyTransactions.Id, Ic.Id), eq(IntercompanyTransactions.Status, "Draft")))
    .returning({ Id: IntercompanyTransactions.Id })
  if (!Claimed) throw new AppError("IC_STATE_CONFLICT", 409)
  const Ordered = [Ic.FromCompanyId, Ic.ToCompanyId].sort()
  for (const CompanyId of Ordered) await LockOpenCompanyPeriod(Tx, TenantId, CompanyId, Ic.TxnDate)
  const Tag = (Lines: TLine[], Counterparty: string) => Lines.map((L) => (L.IsIntercompany ? { ...L, PartyType: "Company", PartyId: Counterparty } : L))
  await PostCompanyDocument(Tx, TenantId, Ic.FromCompanyId, { Type: "Intercompany", Id: Ic.Id, Purpose: "Issue:From", Date: Ic.TxnDate }, Tag(FromLines, Ic.ToCompanyId))
  await PostCompanyDocument(Tx, TenantId, Ic.ToCompanyId, { Type: "Intercompany", Id: Ic.Id, Purpose: "Issue:To", Date: Ic.TxnDate }, Tag(ToLines, Ic.FromCompanyId))
}
```

`PostCompanyDocument` is `PostDocument` with the company's periods, mappings and counters; `LockOpenCompanyPeriod` is `LockOpenPeriod` scoped by `CompanyId`, throwing 422 `PERIOD_CLOSED` with the company id. The `Draft` → `Posted` claim comes first, so a second submit of the same transaction gets 409 before anything is posted; locking both periods next, in a fixed order, avoids deadlocks with a parallel recharge in the other direction. The route checks the user's posting right in `FromCompanyId` before the call (403 `COMPANY_ACCESS_DENIED`); `IsIntercompany` comes from the account's flag, loaded with the lines. If the project models each company as its own tenant, the same function runs as a service account allowed only for tenants of one `TenantGroups` row, each write carrying its own tenant filter.

## Verify

- [ ] `[M]` A closed period in either company blocks both sides.
- [ ] `[M]` Every intercompany transaction has exactly two entries, each balanced within its company.
- [ ] `[S]` The pair reconciliation is zero for every company pair after a month of recharges and settlements.
- [ ] `[S]` An intercompany invoice never produces two bills in the buyer company, also after the e-invoice pull.
- [ ] `[A]` A proposed counterpart side appears as "in transit" until accepted.

## Pitfalls

- **One entry with lines for two companies** → each company's trial balance is unbalanced → two entries, each balanced.
- **Posting the other side later by hand** → pairs never match → both sides in one transaction.
- **Eliminating intercompany balances inside a company's books** → statutory statements wrong → eliminate only in consolidation.

## Related

`domains/accounting/consolidation.md` · `domains/accounting/general-ledger.md` · `domains/accounting/period-close.md` · `domains/accounting/multi-currency.md` · `domains/accounting/e-invoice-egypt.md` · `backend/auth/scoped-access.md`
