# Branches and sub-accounts

- **Situation:** "the client has 6 branches", "each branch has its own invoice numbering", a group with two companies under different tax registrations, "the owner wants one login and one bill for both companies", closing a branch, "can we move this customer to the other company?", the plan allows 3 branches.
- **Skip when:** who can see which branch inside one tenant is all you need (`backend/auth/scoped-access.md`); unrelated client companies managed by an agency (`domains/saas/reseller-partner-hierarchies.md`); branch price lists (`domains/retail/branch-pricing.md`).
- **Decision:** a branch is a scope inside one tenant (shared customers and catalogue, per-branch stock, numbering, settings and tax branch code) and is the default; a sub-account is a separate tenant grouped under an `Organizations` row and is used only when the unit is a separate legal entity with its own tax registration and books, or must not see the others' customers. Branches are plan-limited (`MaxBranches`), closed rather than deleted once they have history, and every branch-owned write takes a share lock on an active branch so closing cannot race a new document; organisation admins reach a sub-account only through an audited switch, and group reports read per-tenant rollups. Names, defaults and codes are defaults when the project has none; the owner's structure wins. Tenant filter, branch scope filter and no data moved between tenants in place stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Branches with a name, code and scope filter, counted against the plan |
| Standard | Per-branch numbering, settings overrides, tax branch codes, closing a branch, users in several branches |
| Advanced | Organisations with several legal entities as sub-accounts, consolidated billing, group reports, shared SSO |

## Rules

### Minimum — always, never cut

- Choose by the legal and data boundary, not by size: same company, different locations → branches; different tax registration, separate books or "must not see each other's customers" → sub-accounts. Changing later means a data migration, so ask the owner once and record it.
- `Branches(TenantId, Id, Code, Name, Status active|closed, TaxBranchCode)`; unique `(TenantId, Code)`; `Code` 2–10 chars `[A-Z0-9]`; creating one takes `MaxBranches` with `TakeUnit` (`domains/saas/plans-limits.md`).
- Branch-owned tables carry `BranchId` next to `TenantId` with indexes `(TenantId, BranchId, …)`; reads and writes filter by the user's allowed branches (`backend/auth/scoped-access.md`); a `BranchId` of another tenant or outside the user's scope → `404`.
- Every branch-owned insert reads its branch `FOR SHARE` with `Status = 'active'`; a closed or foreign branch → `404 BRANCH_NOT_FOUND`.
- A branch with history is never deleted; closing needs no open documents, zero stock and no open cashier shift (`409 BRANCH_NOT_EMPTY` with the counts) and locks the branch `FOR UPDATE` first.

### Standard — adds

- Numbering per branch through `NextNumber` with `Kind = "<Kind>:<BranchCode>"` (`backend/data/ids-and-numbers.md`), taken last in the transaction; `INV-CAI-2026-000123`.
- Settings resolve `BranchSettings` → `TenantSettings` → `SystemSettings`; only keys marked branch-overridable (opening hours, receipt footer, default warehouse, tax branch code) can be set per branch.
- E-invoices and e-receipts carry the branch's registered activity and branch code from the tax authority (`domains/accounting/e-invoice-egypt.md`); a branch without one cannot issue tax documents (`409`).
- Closing releases the `MaxBranches` unit by default (the owner may count closed branches); reopening takes one again or fails with `402 PLAN_LIMIT_REACHED`.
- Users only scoped to a closed branch keep their membership and are listed for the admin to reassign; their seat stays until removed.
- Branch transfers of stock and cash follow their own flows (`domains/inventory/transfers.md`), never an edit of `BranchId` on existing rows.

### Advanced — adds

- `Organizations(Id, Name)` and `Tenants.OrganizationId`; `OrganizationMembers(OrganizationId, UserId, Role org_admin|org_viewer)`; an org admin enters a sub-account by an audited switch, like a partner (`domains/saas/reseller-partner-hierarchies.md`) but without partner consent, because the group owns both.
- Consolidated billing: one billing tenant per organisation pays one invoice with a line per sub-account (`domains/saas/billing-portal.md`); seat pools shared by conditional increments at both levels (`domains/saas/seats-licensing.md`).
- Group reports read per-tenant rollups for the organisation's tenant ids, resolved on the server; consolidation of accounts follows `domains/accounting/consolidation.md` and intercompany rules `domains/accounting/intercompany.md`.
- "Move a customer to the other company" copies the record into the target tenant with new ids and an `ExternalRefs` link; the source keeps its history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Plan allows 3 branches, 3 exist, admin adds a fourth | `402 PLAN_LIMIT_REACHED { Key: "MaxBranches", Limit: 3, Used: 3 }` |
| Closing a branch while a cashier creates an invoice in it | Close waits on the invoice's share lock; after commit the close sees one open document → `409 BRANCH_NOT_EMPTY`; or close commits first and the invoice gets `404 BRANCH_NOT_FOUND` |
| Branch with 12 items in stock asked to close | `409 BRANCH_NOT_EMPTY { Stock: 12 }`; transfer or write off first |
| User of tenant A sends a `BranchId` of tenant B | `404`; nothing created |
| Branch manager of Giza posts an invoice for Alexandria | Outside the user's scope: `404` |
| Two companies with different tax registrations modelled as branches | Not allowed by the rule: e-invoices would carry the wrong issuer; migrate to sub-accounts with a plan |
| Old tenants with branches as free text on documents | Migration creates `Branches` from distinct values, maps documents, and tenants over the limit become `OverLimit`, not blocked |
| Org admin opens a sub-account of a different organisation | `404` |
| Data at 100×: 300 branches, 50M documents | Indexes start `(TenantId, BranchId, …)`; branch lists paginated; per-branch counters avoid one hot numbering row |
| Twice / parallel: two admins create branch code `CAI` together | Unique `(TenantId, Code)`: one wins, the other `409`; the plan unit is taken once because the failed insert rolls back its transaction |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Branches = pgTable("Branches", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Code: text("Code").notNull(),
  Name: text("Name").notNull(),
  Status: text("Status").notNull().default("active"),
  TaxBranchCode: text("TaxBranchCode"),
  ClosedAt: timestamp("ClosedAt", { withTimezone: true }),
}, (T) => [uniqueIndex("BranchesCode").on(T.TenantId, T.Code)])

export async function LockActiveBranch(Tx: TTx, TenantId: string, BranchId: string, Mode: "share" | "update") {
  const [Branch] = await Tx.select({ Id: Branches.Id, Code: Branches.Code }).from(Branches)
    .where(and(eq(Branches.Id, BranchId), eq(Branches.TenantId, TenantId), eq(Branches.Status, "active"))).for(Mode)
  if (!Branch) throw new AppError("BRANCH_NOT_FOUND", 404)
  return Branch
}

export async function NextBranchNumber(Tx: TTx, TenantId: string, BranchId: string, Kind: string, Year: number) {
  const Branch = await LockActiveBranch(Tx, TenantId, BranchId, "share")
  const Seq = await NextNumber(Tx, TenantId, `${Kind}:${Branch.Code}`, Year)
  return `${Kind === "Invoice" ? "INV" : Kind.slice(0, 3).toUpperCase()}-${Branch.Code}-${Year}-${String(Seq).padStart(6, "0")}`
}

export async function CloseBranch(Tx: TTx, TenantId: string, UserId: string, BranchId: string, Reason: string) {
  await LockActiveBranch(Tx, TenantId, BranchId, "update")
  const [Open] = await Tx.execute<{ Docs: number; Stock: number; Shifts: number }>(sql`
    SELECT
      (SELECT count(*)::int FROM "Invoices" WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId} AND "Status" IN ('draft', 'open')) AS "Docs",
      (SELECT count(*)::int FROM "StockLevels" WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId} AND "Quantity" <> 0) AS "Stock",
      (SELECT count(*)::int FROM "CashierShifts" WHERE "TenantId" = ${TenantId} AND "BranchId" = ${BranchId} AND "ClosedAt" IS NULL) AS "Shifts"`)
  if (Open.Docs || Open.Stock || Open.Shifts) throw new AppError("BRANCH_NOT_EMPTY", 409, Open)
  await Tx.update(Branches).set({ Status: "closed", ClosedAt: sql`now()` })
    .where(and(eq(Branches.Id, BranchId), eq(Branches.TenantId, TenantId)))
  await ReleaseUnit(Tx, TenantId, "MaxBranches")
  await WriteAudit(Tx, { TenantId, ActorId: UserId, Action: "Branch.Closed", EntityType: "Branch", EntityId: BranchId, Changes: { Status: ["active", "closed"] }, Reason })
}
```

`TenantId` comes from the session and `BranchId` is checked against the user's allowed scopes before these calls. The share lock in `NextBranchNumber` (and in any branch-owned insert) and the update lock in `CloseBranch` serialise closing against new documents; the counts read after the lock therefore include every committed document. The three counts use indexes starting `(TenantId, BranchId)`.

## Verify

- [ ] `[M]` Creating past `MaxBranches` returns `402`; closing frees the unit.
- [ ] `[M]` No branch-owned write succeeds on a closed branch or one outside the user's scope.
- [ ] `[S]` Two branches number invoices independently without gaps under parallel creates.
- [ ] `[S]` Closing races a new invoice: either the close fails with the count or the invoice fails with 404, never both succeed.
- [ ] `[A]` An org admin sees group totals from rollups and opens a sub-account only through an audited switch.

## Pitfalls

- **Legal entities as branches** → tax documents issued under the wrong registration → sub-accounts.
- **Deleting a branch with history** → orphaned invoices and broken reports → close it.
- **One numbering row for all branches** → contention and mixed series → per-branch counter kinds.
- **Editing `BranchId` to "move" stock or records** → stock and audit history disagree → transfer flows or copy between tenants.

## Related

`backend/auth/scoped-access.md` · `domains/saas/plans-limits.md` · `backend/data/ids-and-numbers.md` · `domains/accounting/consolidation.md` · `domains/saas/reseller-partner-hierarchies.md` · `domains/retail/branch-pricing.md`
