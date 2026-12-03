# Scrap and write-offs

- **Situation:** damaged goods ("تالف", "هالك"), expired stock to destroy ("اعدام بضاعة منتهية"), breakage in the warehouse, theft found on the shelf, obsolete items written off, a destruction committee, "the damaged items are still showing as available", selling the scrap afterwards, write-off approval by value.
- **Skip when:** a count difference with no known cause (`domains/inventory/stock-counts.md`); a one-off correction of a data-entry mistake (`domains/inventory/stock-adjustment-approvals.md`); a customer return graded as damaged in the returns flow (`domains/logistics/reverse-logistics.md` records the disposition and calls this posting).
- **Decision:** a write-off is a document (`WriteOffs` + lines with a reason and evidence) that holds the goods out of sale from the moment it is submitted (a reservation with `OwnerType = 'WriteOff'`), needs approval by value with requester ≠ approver, and on posting issues each line at its average cost (`IssueAtAverage`, `Reason = 'Damage'`) and posts one journal entry debiting the write-off expense for that reason and crediting inventory, all in one transaction; it is never undone by deleting, only by a new adjustment. Thresholds, reason list and account roles are defaults when the project has none; movements instead of edits, cost from the ledger at posting, and approval checked on the server are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small shop: manager writes off damaged items with a reason |
| Standard | Approval by value, goods held while pending, journal entry per write-off, photos and destruction records |
| Advanced | Destruction committees for regulated goods, scrap sales, insurance claims, write-off analytics by reason and branch |

## Rules

### Minimum — always, never cut

- A write-off posts movements; it never lowers `StockLevels.Quantity` or `ValueMinor` directly (`domains/inventory/stock-ledger.md`).
- Each line: variant, quantity (integer 1–1,000,000 base units), reason from a closed list (`Damaged`, `Expired`, `Theft`, `Obsolete`, `QualityReject`), batch or serials when the item is tracked (`domains/inventory/batches-expiry.md`, `domains/inventory/serial-numbers-warranty.md`); at most 500 lines, a variant once per line set → else `400 VALIDATION_FAILED` with `Details`.
- Cost is taken at posting from the ledger (`IssueAtAverage`), never typed by the user and never the sales price.
- Tenant and branch from the session; a write-off, branch or variant of another tenant or outside the user's branches → `404`.
- Status changes are guarded updates (`Draft → PendingApproval → Approved → Posted`, plus `Rejected`, `Cancelled`); posting twice → `409 INVALID_STATE` (`backend/workflows/state-machines.md`).

### Standard — adds

- Submit reserves each line (`domains/inventory/reservations.md`, `OwnerType = 'WriteOff'`, `ExpiresAt` = submit + the owner's approval window, default 7 days, extendable); short stock → `409 OUT_OF_STOCK` at submit, not at posting. Cancel or reject releases the hold. With bins, the goods also move to the quarantine bin (`domains/inventory/bin-locations.md`).
- Approval by estimated value (quantity × current average at submit, shown to the approver) against per-role limits; the requester cannot approve (`backend/workflows/approvals.md`). The posted amount is the cost at posting, which can differ slightly from the estimate.
- Posting converts the reservation (`FromReserved`), writes one movement per line (`ReferenceType = 'WriteOffLine'`, `ReferenceId` = line id), and posts through `PostDocument` with `SourceType = 'WriteOff'`, `Purpose = 'WriteOff'`: debit the account role for the reason (`InventoryWriteOff`, `Theft` → `InventoryShrinkage`), credit `Inventory` (`domains/accounting/general-ledger.md`, `domains/accounting/journal-entries.md`). Lines with zero cost post no journal line.
- Evidence: at least one photo or document per write-off above the owner's threshold (`backend/data/attachments-model.md`); expired food, medicine and cosmetics usually need destruction minutes. Whether a destroyed item's cost is tax-deductible, and how its input VAT is treated, depends on that paperwork: confirm with the owner's accountant and keep the requirement as a dated settings row.
- A later find of written-off goods is a positive adjustment at the cost written off, by its own document; the write-off stays posted.
- Serialised units move to `Scrapped`; batches written off in full become `Expired` or `Recalled` as the reason says.

### Advanced — adds

- Scrap sales: the scrap (metal, cardboard, damaged units sold "as is") is sold as a zero-cost scrap item; the proceeds are other income, never a reversal of the write-off.
- Insurance or carrier claims link to the write-off; the recovery is income when received.
- Monthly report by reason, branch, supplier and value; a branch whose `Theft` write-offs exceed the owner's limit triggers a count (`domains/inventory/stock-counts.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Write-off submitted for 10 units while the till sells the same item | The 10 are reserved at submit; the till can sell only `Quantity − Reserved` |
| Only 6 on hand when submitting 10 | `409 OUT_OF_STOCK` at submit; nothing reserved |
| Average cost changes between submit (estimate 4,200) and posting (4,350) | Posted at 4,350 from the ledger; the approver's estimate is kept for the audit trail |
| Requester tries to approve their own write-off | `403 SELF_APPROVAL_FORBIDDEN` (`backend/workflows/approvals.md`); status unchanged |
| Approval window lapses with no decision | The hold expires and stock is sellable again; approving later re-reserves in the approval transaction, or fails with `409 OUT_OF_STOCK` if the goods are gone; a hold that expires between approval and posting makes the post fail with `409 OUT_OF_STOCK`, nothing posted |
| Write-off id of another tenant, or a branch outside the user's list | `404`, no existence leak |
| Quantity `0`, `-3`, `2.5`, 900 lines, a 5,000-character note | `400 VALIDATION_FAILED` at the edge, every failing field in `Details` |
| Item with zero cost (free sample) written off | Movements written, no journal lines for it; listed with value 0 |
| Write-off posted in a closed accounting month | The entry is dated in the first open period (`domains/accounting/period-close.md`); the movement keeps its real time |
| Data at 100× (500-line write-off, 40,000 write-offs a year) | Lines locked in variant order, one movement insert and one level update per line within one short transaction; list screens keyset-paginate on `(TenantId, BranchId, CreatedAt, Id)` |
| Twice / parallel: two managers press "post" together | Guarded `Approved → Posted` lets one through; the other gets `409 INVALID_STATE`; one set of movements, one entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostWriteOff(Db: Db, Ctx: Ctx, WriteOffId: string, PostingDate: string) {
  return Db.transaction(async (Tx) => {
    const [Doc] = await Tx.update(WriteOffs).set({ Status: "Posted", PostedBy: Ctx.UserId, PostedAt: new Date() })
      .where(and(eq(WriteOffs.TenantId, Ctx.TenantId), eq(WriteOffs.Id, WriteOffId), eq(WriteOffs.Status, "Approved"), inArray(WriteOffs.BranchId, Ctx.BranchIds)))
      .returning({ BranchId: WriteOffs.BranchId })
    if (!Doc) throw new AppError("INVALID_STATE", 409)
    const Lines = await Tx.select({ Id: WriteOffLines.Id, VariantId: WriteOffLines.VariantId, Quantity: WriteOffLines.Quantity, Reason: WriteOffLines.Reason })
      .from(WriteOffLines).where(and(eq(WriteOffLines.TenantId, Ctx.TenantId), eq(WriteOffLines.WriteOffId, WriteOffId))).orderBy(asc(WriteOffLines.VariantId))
    const Held = await Tx.update(Reservations).set({ Status: "Converted" })
      .where(and(eq(Reservations.TenantId, Ctx.TenantId), eq(Reservations.OwnerType, "WriteOff"), eq(Reservations.OwnerId, WriteOffId), eq(Reservations.Status, "Active")))
      .returning({ Id: Reservations.Id })
    if (Held.length !== Lines.length) throw new AppError("OUT_OF_STOCK", 409, { Reason: "HoldExpired" })
    const ByRole = new Map<string, bigint>()
    for (const L of Lines) {
      const { TotalCostMinor } = await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Doc.BranchId, VariantId: L.VariantId, Quantity: L.Quantity, FromReserved: L.Quantity,
        Reason: "Damage", ReferenceType: "WriteOffLine", ReferenceId: L.Id, UserId: Ctx.UserId })
      const Role = L.Reason === "Theft" ? "InventoryShrinkage" : "InventoryWriteOff"
      ByRole.set(Role, (ByRole.get(Role) ?? 0n) + TotalCostMinor)
    }
    const Total = [...ByRole.values()].reduce((S, V) => S + V, 0n)
    if (Total === 0n) return { TotalCostMinor: "0" }
    const M = await MappedAccounts(Tx, Ctx.TenantId, ["Inventory", ...ByRole.keys()])
    const Debits = [...ByRole].filter(([, V]) => V > 0n).map(([Role, V]) => ({ AccountId: M[Role], DebitMinor: V, CreditMinor: 0n }))
    await PostDocument(Tx, Ctx.TenantId, { Type: "WriteOff", Id: WriteOffId, Purpose: "WriteOff", Date: PostingDate }, [
      ...Debits, { AccountId: M.Inventory, DebitMinor: 0n, CreditMinor: Total },
    ])
    return { TotalCostMinor: String(Total) }
  })
}
```

The guarded status update is the first statement, so a second post finds no row. Lines are issued in `VariantId` order so two write-offs touching the same items cannot deadlock. The holds are converted before any issue, with the `Status = 'Active'` guard: a hold the expiry job already released matches no row, so the post fails with `409 OUT_OF_STOCK` and rolls back instead of subtracting `Reserved` twice (one hold per line, `domains/inventory/reservations.md`). `PostingDate` is today's `Africa/Cairo` date from the server clock. `MappedAccounts` reads `AccountMappings` by role with the tenant filter and throws `ACCOUNT_MAPPING_MISSING` (`domains/accounting/chart-of-accounts.md`).

Other stacks: Odoo "scrap orders" and ERPNext "Material Issue" with a write-off account do the same; keep the approval and the hold, which they leave to configuration.

## Verify

- [ ] `[M]` Posting a write-off changes stock only through movements, and posting it again returns 409.
- [ ] `[S]` Submitted lines cannot be sold while pending; rejecting releases them.
- [ ] `[S]` The journal entry equals the sum of the movements' `TotalCostMinor`, split by reason role.
- [ ] `[S]` The requester cannot approve; an approver over their limit cannot either.
- [ ] `[A]` A scrap sale books other income and leaves the write-off untouched.

## Pitfalls

- **Damaged goods left sellable until approval** → the till sells broken items or the posting fails short → reserve at submit.
- **Cost typed on the form or taken from the price list** → inventory account and stock value disagree → cost from `IssueAtAverage`.
- **Deleting a wrong write-off** → audit and tax evidence lost → a new adjustment document.
- **Scrap proceeds credited back to inventory** → negative values on items with no stock → other income.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/inventory/reservations.md` · `backend/workflows/approvals.md` · `domains/accounting/general-ledger.md` · `domains/accounting/journal-entries.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/stock-adjustment-approvals.md`
