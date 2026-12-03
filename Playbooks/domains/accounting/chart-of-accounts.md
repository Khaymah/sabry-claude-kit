# Chart of accounts

- **Situation:** "دليل الحسابات", account tree, account codes, adding, renaming, moving or deactivating an account, header (group) vs posting accounts, default accounts per tenant, mapping sales/VAT/cash to accounts.
- **Skip when:** the app only exports transactions to an external accounting system (Odoo, QuickBooks, an accountant's spreadsheet) and posts nothing itself; then store the external account code per mapping and nothing more.
- **Decision:** accounts are tenant-owned rows in a tree with a fixed `Type` (Asset, Liability, Equity, Income, Expense) inherited from the root, and only leaf accounts flagged `IsPosting` receive journal lines; an account that has lines is never deleted or retyped, only renamed (history keeps its id) or deactivated for new postings. Codes, numbering scheme and default tree the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One company, a seeded flat list, a handful of mapped accounts |
| Standard | Real books per tenant: tree, header vs posting, deactivation, system-account mapping |
| Advanced | Several companies or branches, consolidation, cost centres, regulator account mapping |

## Rules

### Minimum — always, never cut

- `Accounts (Id, TenantId, Code, Name, NameAr, Type, ParentId, IsPosting, IsActive, Version)` with `UNIQUE ("TenantId", "Code")`; every read and write filtered by `TenantId` (`backend/data/multi-tenancy.md`).
- `Type` is one of five values and decides the normal balance (Asset, Expense = debit; Liability, Equity, Income = credit). Never infer it from the code prefix at runtime.
- Journal lines reference `AccountId`, never `Code`, so a renamed or re-coded account keeps its history.
- Posting to an account with `IsPosting = false` or `IsActive = false` → 422 (or the project's business-rule status). The check runs inside the posting transaction, not only in the UI picker.
- An account that has any journal line cannot be deleted; `DELETE` → 409 `ACCOUNT_IN_USE`. A foreign key from `JournalLines.AccountId` with `ON DELETE RESTRICT` enforces it.

### Standard — adds

- A child has the same `Type` as its parent; enforced on create and on move. Moving a posted account to a parent of another type → 409.
- A header (`IsPosting = false`) has no lines; turning a posting account with lines into a header → 409. Turning an empty header into posting is allowed only if it has no children.
- Renaming (`Name`, `NameAr`) is always allowed and audited (`backend/data/audit-log.md`); changing `Code` on a used account is allowed only if the owner enabled it, and audited with old and new code.
- Deactivation blocks new postings and hides the account from pickers; reports still show it while it has a balance or activity in the period. Deactivating an account with a non-zero balance → 409 unless the owner allows it (then warn).
- System roles are a mapping table `AccountMappings (TenantId, Role, AccountId)`, unique `(TenantId, Role)` (`(TenantId, CompanyId, Role)` with several companies, `domains/accounting/general-ledger.md`); posting code looks up roles through `MappedAccounts(Tx, TenantId, Roles)` below, never a hard-coded code. A role with no mapping → `422 ACCOUNT_MAPPING_MISSING` listing the roles, and nothing posts. The closed role list (one place; a playbook that needs a new role adds it here):
  - Sales and receivables: `Receivables`, `SalesRevenue`, `DeferredRevenue`, `ChequesReceivable`, `ChequesUnderCollection`.
  - Payables and purchases: `Payables`, `ChequesPayable`, `SupplierAdvances`, `AccruedExpenses`, `GoodsReceivedNotBilled`, `GoodsReturnedNotCredited`, `ConsignmentPayable`, `PurchasePriceVariance`.
  - Tax, cash and staff: `VatOutput`, `VatInput`, `VatPayable`, `VatCredit`, `Cash`, `BankCharges`, `EmployeeAdvances`, `EmployeeReimbursements`.
  - Inventory: `Inventory`, `CostOfSales`, `CogsVariance`, `InventoryWriteOff`, `InventoryShrinkage`, `InventoryAdjustment`, `InventoryProvision`, `InventoryProvisionExpense`, `ExpiryLoss`.
  - Manufacturing: `RawMaterials`, `WorkInProgress`, `FinishedGoods`, `AbsorbedLabour`, `AbsorbedOverhead`, `ProductionVariance`, `ScrapLoss`.
  - Equity and system: `RetainedEarnings`, `FxGainLoss`, `Rounding`, `SmallDifferences`, `HistoricalClearing`, `OpeningSuspense`.
- A new tenant gets a seeded default tree and mappings in the signup transaction (`backend/data/seeding.md`); the seed is a versioned template, not copied from another tenant.
- Edits use `Version` (`backend/data/concurrency.md`): a stale save → 409 `EDIT_CONFLICT`.

### Advanced — adds

- Tree queries use a materialised `Path` (`"1000/1100/1110"`) or a closure table, refreshed in the same transaction as a move.
- Cost centres and branches are dimensions on the journal line, not extra accounts per branch.
- Consolidation maps each company's accounts to a group chart by `GroupAccountId`; unmapped accounts block the consolidated report.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rename "Cash" to "Main Cash" after a year of postings | Allowed; all past entries and reports show the new name; audit row keeps the old one |
| Delete an account with one journal line from three years ago | 409 `ACCOUNT_IN_USE`; offer deactivate |
| Deactivate an account that is mapped as `VatOutput` | 409 until the mapping points elsewhere; a posting must never hit an inactive mapped account |
| Posting to a header account (`1100 Banks`) | 422; the line must use a leaf like `1110 CIB EGP` |
| Move `Rent Expense` under `Current Assets` | 409: type mismatch with the new parent |
| Import a chart where codes repeat or a parent code is missing | Whole import rejected with row errors before any insert (`backend/files/import-export.md`) |
| Arabic and English names, search typed in Arabic | `NameAr` searched with the normalised Arabic rules (`backend/data/search.md`) |
| Old rows: postings that already hit a header account before this rule | Migration report lists them; they are reclassified by a journal entry, never by editing the lines |
| Account of tenant B referenced in tenant A's entry | Posting: 422 `ACCOUNT_NOT_POSTABLE`, the same answer as an unknown id; reading tenant B's account by id: 404 |
| Data at 100×: 20k accounts, 50 levels deep | Tree read with one recursive query or a `Path` prefix (`LIKE '1000/1100/%'`) on an index `(TenantId, Path text_pattern_ops)`, since a plain btree under a non-C collation cannot serve `LIKE` prefixes; no query per node |
| Create or move an account with a `ParentId` of tenant B | Parent looked up with the tenant filter → `404`; no cross-tenant tree |
| Twice / parallel: two admins create code `4100` at the same moment | Unique `(TenantId, Code)`; the second gets 409 `ACCOUNT_CODE_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Accounts = pgTable("Accounts", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Code: text("Code").notNull(),
  Name: text("Name").notNull(),
  NameAr: text("NameAr").notNull(),
  Type: text("Type", { enum: ["Asset", "Liability", "Equity", "Income", "Expense"] }).notNull(),
  ParentId: uuid("ParentId"),
  IsPosting: boolean("IsPosting").notNull(),
  IsActive: boolean("IsActive").notNull().default(true),
  Version: integer("Version").notNull().default(1),
}, (T) => [uniqueIndex().on(T.TenantId, T.Code), index().on(T.TenantId, T.ParentId)])

export async function AssertPostable(Tx: TTx, TenantId: string, AccountIds: string[]) {
  const Rows = await Tx.select({ Id: Accounts.Id }).from(Accounts).where(and(
    eq(Accounts.TenantId, TenantId), inArray(Accounts.Id, AccountIds),
    eq(Accounts.IsPosting, true), eq(Accounts.IsActive, true)))
  if (Rows.length !== new Set(AccountIds).size) throw new AppError("ACCOUNT_NOT_POSTABLE", 422)
}

export async function DeactivateAccount(Tx: TTx, TenantId: string, Id: string, Version: number) {
  const [Row] = await Tx.update(Accounts).set({ IsActive: false, Version: sql`${Accounts.Version} + 1` })
    .where(and(eq(Accounts.TenantId, TenantId), eq(Accounts.Id, Id), eq(Accounts.Version, Version),
      sql`NOT EXISTS (SELECT 1 FROM "AccountMappings" M WHERE M."AccountId" = ${Id} AND M."TenantId" = ${TenantId})`))
    .returning({ Id: Accounts.Id })
  if (!Row) throw new AppError("ACCOUNT_DEACTIVATE_CONFLICT", 409)
}

export async function MappedAccounts<R extends TAccountRole>(Tx: TTx, TenantId: string, Roles: readonly R[]) {
  const Rows = await Tx.select({ Role: AccountMappings.Role, AccountId: AccountMappings.AccountId }).from(AccountMappings)
    .where(and(eq(AccountMappings.TenantId, TenantId), inArray(AccountMappings.Role, [...Roles])))
  const ByRole = Object.fromEntries(Rows.map((M) => [M.Role, M.AccountId])) as Record<R, string>
  const Missing = Roles.filter((Role) => !ByRole[Role])
  if (Missing.length > 0) throw new AppError("ACCOUNT_MAPPING_MISSING", 422, { Roles: Missing })
  return ByRole
}
```

`MappedAccounts` is the one lookup every posting playbook calls; one query per document, whatever the number of roles. `TAccountRole` is the closed list above.

Other stacks: the same constraints in SQL; ORMs only change syntax.

## Verify

- [ ] `[M]` Deleting a used account fails at the database even when the API check is bypassed.
- [ ] `[M]` A posting to a header or inactive account is rejected inside the transaction.
- [ ] `[S]` Renaming an account changes every report and leaves journal lines untouched.
- [ ] `[S]` No posting code contains a literal account code; `grep -rnE "\"[1-5][0-9]{3}\"" src/posting` is empty.
- [ ] `[A]` Moving a subtree updates every `Path` under it in one transaction.

## Pitfalls

- **Lines keyed by account code** → re-coding rewrites history → reference the id.
- **Type derived from the first digit** → a tenant with its own scheme gets wrong signs on reports → stored `Type`.
- **Hard-coded system accounts** → each tenant's custom tree breaks posting → `AccountMappings`.

## Related

`domains/accounting/journal-entries.md` · `domains/accounting/general-ledger.md` · `backend/data/audit-log.md` · `backend/data/multi-tenancy.md` · `backend/data/seeding.md`
