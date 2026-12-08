# Asset custody (عهدة) tracking

- **Situation:** company laptops, phones, SIM cards, tools, vehicles and keys handed to employees or sites (عهدة شخصية), the custody receipt the employee signs (اقرار استلام عهدة), transfer from one employee to another, return when someone leaves ("اخلاء الطرف"), a lost or damaged laptop, yearly verification by scanning tags, "who has laptop SN-4471?".
- **Skip when:** depreciation and the books (`domains/accounting/fixed-assets.md`), cash floats held by a custodian (`domains/accounting/petty-cash.md`), stock items consumed rather than returned (`domains/inventory/stock-ledger.md`), rentals to customers (`domains/booking/rentals-equipment-vehicles.md`).
- **Decision:** each tracked item is an `Assets` row with a unique tag, and custody is an append-only `AssetCustody` history where a partial unique index allows exactly one open row (`ReturnedAt IS NULL`) per asset; issue, transfer and return are one transaction under the asset row lock that closes the open row and opens the next, the receiver acknowledges each issue with a signed custody receipt, and an employee's clearance on leaving is refused while any custody row is open. Statuses, tag format and codes are defaults when the project has none and the owner's policy wins; one holder at a time, append-only history, the tenant filter and validation at the edge are absolute. Deducting a lost item's value from pay is a legal question for the owner's lawyer, never automatic.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Asset register with tags, issue and return, current holder, history |
| Standard | Signed custody receipts, transfers, offboarding clearance, lost and damaged cases, condition notes and photos |
| Advanced | Periodic verification campaigns with scanning, custody to sites and projects, link to the fixed-asset register, consumable kits |

## Rules

### Minimum — always, never cut

- `Assets(Id, TenantId, Tag, SerialNo, CategoryId, Model, Status, FixedAssetId?, Version)` with unique `(TenantId, Tag)` and `(TenantId, SerialNo)` where not null; statuses `InStock → Assigned → InStock | InRepair | Lost | Disposed`.
- `AssetCustody(Id, TenantId, AssetId, HolderType, HolderId, IssuedAt, IssuedBy, ConditionOut, AcknowledgedAt, AckSignatureId, ReturnedAt, ReceivedBy, ConditionIn)` with unique `("TenantId", "AssetId") WHERE "ReturnedAt" IS NULL`; rows are never deleted or rewritten, only closed.
- Issue: lock the asset (`FOR UPDATE`), require `Status = 'InStock'` → else `409 ASSET_NOT_AVAILABLE { Holder }`; insert the custody row and set `Assigned` in the same transaction.
- Return: the open row gets `ReturnedAt`, `ReceivedBy` (a store keeper or IT, never the holder) and `ConditionIn`; the asset becomes `InStock` or `InRepair`.
- Assets, holders and custody rows are loaded with `TenantId`; branch staff manage only their branch's assets (`backend/auth/scoped-access.md`); a foreign id → `404`.
- Tag, serial ≤ 100 characters after trimming and upper-casing; condition notes ≤ 1,000; photos through the normal upload pipeline (`backend/files/uploads.md`).

### Standard — adds

- Every issue produces a custody receipt (`backend/workflows/document-templates-merge.md`) listing tag, serial, condition and value band, signed by the receiver on the pad or by link (`frontend/signature-pad.md`); until `AcknowledgedAt` is set, the row shows "awaiting acknowledgement" and reminders run.
- Transfer between employees is return plus issue in one transaction under the asset lock, so there is never a moment with two or zero holders; the new holder acknowledges.
- Offboarding clearance (`domains/hr/employee-onboarding-offboarding.md`) checks open custody for the employee; any open row → `409 CUSTODY_OPEN { Assets }` and the final settlement waits (`domains/hr/end-of-service.md`).
- Lost or damaged: a case with the holder's statement, investigation and decision by HR; any charge to the employee follows `domains/hr/penalties-deductions.md` limits and is approved, never derived from the asset's value automatically.
- Assets linked to a fixed asset (`FixedAssetId`) feed disposal and location to the accountant's register (`domains/accounting/fixed-assets.md`); low-value items are tracked here without being capitalised.
- Every change writes an audit row (`backend/data/audit-log.md`); the employee self-service page lists the employee's own open custody.

### Advanced — adds

- Verification campaigns: each asset in scope is scanned (QR from `backend/files/barcode-qr-generation.md`) by its holder or an auditor; unscanned, wrong-holder and unknown tags form the discrepancy report.
- Custody to sites, rooms or projects (`HolderType = 'Location' | 'Project'`) with a responsible person who signs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Issue a laptop already held by Mona | `409 ASSET_NOT_AVAILABLE { Holder: "Mona" }` |
| Transfer from Ahmed to Sara | Ahmed's row closed and Sara's opened in one transaction; history shows both |
| Ahmed's last working day with a phone still open | Clearance → `409 CUSTODY_OPEN`; settlement waits until returned or a lost-item case is decided |
| Holder tries to confirm his own return | `403 RETURN_BY_HOLDER_FORBIDDEN`; a store keeper or IT receives it |
| Laptop reported lost | Asset `Lost`, custody closed with `ConditionIn = 'Lost'`; HR case opened; no automatic deduction |
| Receipt not signed after 3 days | Reminder to the employee and the issuer; the custody stays valid but flagged |
| Tag `"lp-0041 "` vs `"LP-0041"` | Same tag after normalising → `409 TAG_DUPLICATE` |
| Branch keeper scans an asset of another branch or tenant | `404 ASSET_NOT_FOUND` |
| Data at 100×: 200k assets, "who holds what" for 20k employees | Partial index `("TenantId", "HolderId") WHERE "ReturnedAt" IS NULL`; history per asset by `("TenantId", "AssetId", "IssuedAt")` |
| Twice / parallel: two keepers issue the same laptop at once | Asset row lock plus the partial unique index: one issue; the other `409 ASSET_NOT_AVAILABLE` |
| Twice / parallel: return clicked twice | The second finds no open row and returns the current state; one return in history |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TransferAsset(Ctx: TCtx, AssetId: string, To: { HolderType: "Employee" | "Location"; HolderId: string; ConditionOut: string }) {
  return db.transaction(async (Tx) => {
    const [Asset] = await Tx.select({ Status: Assets.Status }).from(Assets)
      .where(and(eq(Assets.TenantId, Ctx.TenantId), eq(Assets.Id, AssetId))).for("update")
    if (!Asset) throw new AppError("ASSET_NOT_FOUND", 404)
    if (Asset.Status !== "InStock" && Asset.Status !== "Assigned") throw new AppError("ASSET_NOT_AVAILABLE", 409, { Status: Asset.Status })
    if (!(await HolderExists(Tx, Ctx.TenantId, To.HolderType, To.HolderId))) throw new AppError("HOLDER_NOT_FOUND", 404)
    const [Closed] = await Tx.update(AssetCustody)
      .set({ ReturnedAt: sql`now()`, ReceivedBy: Ctx.UserId, ConditionIn: "Transferred" })
      .where(and(eq(AssetCustody.TenantId, Ctx.TenantId), eq(AssetCustody.AssetId, AssetId), isNull(AssetCustody.ReturnedAt)))
      .returning({ HolderId: AssetCustody.HolderId })
    if (Closed?.HolderId === To.HolderId) throw new AppError("SAME_HOLDER", 409)
    const [Row] = await Tx.insert(AssetCustody).values({
      TenantId: Ctx.TenantId, AssetId, HolderType: To.HolderType, HolderId: To.HolderId, IssuedBy: Ctx.UserId, ConditionOut: To.ConditionOut.slice(0, 1_000),
    }).returning({ Id: AssetCustody.Id })
    await Tx.update(Assets).set({ Status: "Assigned", Version: sql`${Assets.Version} + 1` })
      .where(and(eq(Assets.TenantId, Ctx.TenantId), eq(Assets.Id, AssetId)))
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Asset.Custody", EntityType: "Asset", EntityId: AssetId, Changes: { From: Closed?.HolderId ?? null, To: To.HolderId } })
    await Enqueue(Tx, Ctx.TenantId, "SendCustodyReceipt", { CustodyId: Row.Id })
    return { CustodyId: Row.Id }
  })
}

export async function OpenCustodyFor(Tx: TTx, TenantId: string, EmployeeId: string) {
  return Tx.select({ AssetId: AssetCustody.AssetId, Tag: Assets.Tag }).from(AssetCustody)
    .innerJoin(Assets, and(eq(Assets.TenantId, AssetCustody.TenantId), eq(Assets.Id, AssetCustody.AssetId)))
    .where(and(eq(AssetCustody.TenantId, TenantId), eq(AssetCustody.HolderType, "Employee"), eq(AssetCustody.HolderId, EmployeeId), isNull(AssetCustody.ReturnedAt)))
}
```

`TransferAsset` is the transfer path (it accepts an `Assigned` asset); the plain issue endpoint runs the same code but requires `InStock` and answers `409 ASSET_NOT_AVAILABLE { Holder }` otherwise. The `SAME_HOLDER` throw rolls back the close. The clearance step locks the employee row (`FOR UPDATE`), calls `OpenCustodyFor` in the same transaction and throws `409 CUSTODY_OPEN` with the tags when the list is not empty; `HolderExists` reads the employee `FOR SHARE` and refuses one whose clearance has started (`409 HOLDER_IN_CLEARANCE`), so no issue slips in between the check and the clearance. The partial unique index is the last guard if any other path tries to open a second row.

## Verify

- [ ] `[M]` Two parallel issues of one asset: one custody row open, one 409.
- [ ] `[M]` Custody rows cannot be deleted or rewritten by the app role.
- [ ] `[S]` Clearance of an employee with an open custody returns 409 listing the tags.
- [ ] `[S]` A transfer leaves exactly one open row and a closed one with the same timestamp.
- [ ] `[S]` A lost laptop creates an HR case and no payroll deduction by itself.
- [ ] `[A]` A verification campaign lists unscanned and wrong-holder assets.

## Pitfalls

- **Holder stored only as a column on the asset** → no history, disputes cannot be settled → custody rows.
- **Return confirmed by the holder** → items "returned" that never reached the store → receiver is staff.
- **Clearance as a checkbox HR ticks** → leavers keep laptops → query open custody.

## Related

`domains/accounting/fixed-assets.md` · `domains/hr/employee-onboarding-offboarding.md` · `domains/hr/end-of-service.md` · `frontend/signature-pad.md` · `backend/data/audit-log.md` · `domains/hr/penalties-deductions.md`
