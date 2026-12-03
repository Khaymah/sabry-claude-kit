# Projects and BOQ

- **Situation:** a contractor or developer runs construction projects: the bill of quantities (المقايسة / جدول الكميات) with sections, item codes, units (م3، م2، طن، مقطوعية), quantities and unit rates; tender BOQ vs contract BOQ, Excel BOQ import, lump-sum vs remeasured contracts, provisional sums, "الكمية زادت عن المقايسة".
- **Skip when:** the app only stores the BOQ as a PDF or Excel attachment and no claim, cost or variation is computed from it.
- **Decision:** a BOQ is a versioned set of item rows per work contract; quantities are integer milli-units and rates integer piasters, each item's amount is computed once (`QtyMilli × RateMinor ÷ 1000`, half-up) and stored; the contract version is frozen at signing and only a variation order creates the next version, while every item keeps a stable `ItemKey` so certified quantities carry across versions. Codes, units, tolerance and status names the owner or the project already uses win over these defaults; integer quantities and money, the tenant filter and frozen versions are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One project, the BOQ typed or imported, progress tracked against it |
| Standard | Several projects, main contracts and subcontracts, claims and variations built on the BOQ |
| Advanced | Thousands of items per BOQ, multi-currency portions, rate build-ups feeding cost budgets, take-off imports |

## Rules

### Minimum — always, never cut

- `WorkContracts (TenantId, ProjectId, Number, Direction, CounterpartyId, PricingBasis, Currency, Status, CurrentBoqVersionId, Version)`: `Direction` is `Receivable` (a client pays us) or `Payable` (we pay a subcontractor); `PricingBasis` is `Remeasured` or `LumpSum`. One project has one or more of each.
- `BoqVersions (TenantId, WorkContractId, VersionNo, Kind, Status, SourceVariationId, TotalMinor)`, unique `(TenantId, WorkContractId, VersionNo)`; `Kind` in `Tender`, `Contract`, `Revised`; `Status` `Draft` or `Frozen`.
- `BoqItems (TenantId, BoqVersionId, ItemKey, Code, SectionCode, Description, UnitCode, ItemType, QtyMilli, RateMinor, AmountMinor, CostCode)`, unique `(TenantId, BoqVersionId, Code)` and `(TenantId, BoqVersionId, ItemKey)`. `ItemType` in `Measured`, `LumpSum`, `ProvisionalSum`, `PrimeCost`, `Daywork`.
- Quantities are `bigint` thousandths of the item unit (`12.5 م3` = `12500`), parsed from a decimal string at the edge with at most 3 decimals; a lump-sum item is `UnitCode = 'LS'`, `QtyMilli = 1000`, and progress on it is milli-units of that 1000 (45% = `450`) (`backend/data/units-of-measure.md`).
- `AmountMinor = (QtyMilli × RateMinor + 500) ÷ 1000` in `BigInt`, stored on the row with `CHECK ("AmountMinor" = round("QtyMilli"::numeric * "RateMinor" / 1000))`; the version total is the sum of stored amounts. Never multiply decimals in JS or Excel and trust the result (`backend/data/money.md`).
- Edge bounds: `QtyMilli` 0 to 10^12, `RateMinor` 0 to 10^12, computed amount at most 10^15 piasters, `Code` at most 40 characters, description at most 2,000; anything else is `400 VALIDATION_FAILED` listing every bad row.
- A `Frozen` version is never updated: every item write carries `WHERE` version `Status = 'Draft'` and a trigger rejects the rest; an attempt is `409 BOQ_FROZEN`.
- Every read and write filters `TenantId`; a subcontractor portal user sees only the BOQ of contracts where he is the counterparty (`backend/auth/scoped-access.md`).

### Standard — adds

- The `Contract` version is frozen in the signing transaction and becomes `CurrentBoqVersionId`; a `Revised` version is created only by incorporating an approved variation (`domains/construction/variation-orders.md`): copy the current items in one `INSERT … SELECT`, apply the variation lines, freeze, move the pointer, all under a lock on the work contract row.
- `Remeasured` contracts pay measured quantities, which may pass the BOQ quantity up to the contract's `QtyOverrunBps` (a contract term, no default in code); beyond it the claim line is `409 BOQ_QTY_EXCEEDED` until a variation covers it. `LumpSum` contracts pay at most each item's amount by progress.
- `ProvisionalSum` and `PrimeCost` items are budgets, not work: they are certified only through an instruction or variation that turns them into measured items.
- Excel import (`backend/files/import-export.md`): our computed amount wins; any row whose file amount differs from it is listed with both values for the QS to accept, and the import is all-or-nothing per version.
- Each item maps to a `CostCode` so budgets and actuals line up (`domains/construction/project-costing-budget-actual.md`).
- Version diff (added, removed, quantity and rate changes per `ItemKey`) is a query between two versions, never a stored copy.

### Advanced — adds

- Rate build-up rows per item (material, labour, equipment, subcontract, overhead, profit) seed the cost budget; they never change the contract rate.
- Items in a second currency carry `Currency` per item and are claimed and paid in it (`domains/accounting/multi-currency.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `"12.5"` م3 at `"1250.75"` EGP | `QtyMilli 12500`, `RateMinor 125075`, amount `1563438` piasters (15,634.38, half-up from .5) |
| Excel row says 15,634.37 for that item | Import report shows the row with file 15,634.37 and computed 15,634.38; the stored amount is ours |
| Quantity `"3.1416"`, `"-5"`, or a rate that makes the amount pass 10^15 | `400 VALIDATION_FAILED` with the row and field; nothing imported |
| Two items with code `02.03.010` in one file | `400 VALIDATION_FAILED` listing both rows |
| QS edits a rate on the signed contract BOQ | `409 BOQ_FROZEN`; the path is a variation order |
| Variation omits 300 م3 of an item already certified at 950 of 1,000 م3 | New quantity 700 is below certified 950: `409 BOQ_QTY_BELOW_CERTIFIED` |
| Remeasured item measured at 1,120 of 1,000 with `QtyOverrunBps = 1000` | Above 1,100: `409 BOQ_QTY_EXCEEDED` for the extra 20 until a variation; up to 1,100 is certifiable |
| Lump-sum item claimed at 104% | Capped at `QtyMilli 1000`: `409 BOQ_QTY_EXCEEDED` |
| Subcontractor opens another contract's BOQ version id | Scoped query finds nothing: `404 BOQ_NOT_FOUND` |
| Data at 100×: 20,000 items, 40 versions | Index `(TenantId, BoqVersionId, Code)`; a new version is one `INSERT … SELECT` (seconds, not 20,000 round trips); screens page by section; totals by one `SUM` |
| Twice / parallel: two QS press "freeze" on the same draft | `UPDATE … WHERE "Status" = 'Draft' RETURNING`: one freezes, the other gets `409 BOQ_FROZEN` |
| Twice / parallel: two variations incorporated at once | Both lock the work contract row; the second builds from the version the first created; `VersionNo` unique, no lost item |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ItemAmount(QtyMilli: bigint, RateMinor: bigint) {
  if (QtyMilli < 0n || QtyMilli > 10n ** 12n || RateMinor < 0n || RateMinor > 10n ** 12n) throw new AppError("VALIDATION_FAILED", 400)
  const Amount = (QtyMilli * RateMinor + 500n) / 1000n
  if (Amount > 10n ** 15n) throw new AppError("VALIDATION_FAILED", 400)
  return Amount
}

export async function CreateRevisedVersion(Tx: TTx, TenantId: string, WorkContractId: string, VariationId: string) {
  const [Contract] = await Tx.select({ Id: WorkContracts.Id, CurrentBoqVersionId: WorkContracts.CurrentBoqVersionId })
    .from(WorkContracts).where(and(eq(WorkContracts.TenantId, TenantId), eq(WorkContracts.Id, WorkContractId))).for("update")
  if (!Contract?.CurrentBoqVersionId) throw new AppError("WORK_CONTRACT_NOT_FOUND", 404)
  const [Next] = await Tx.insert(BoqVersions).values({
    TenantId, WorkContractId, Kind: "Revised", Status: "Draft", SourceVariationId: VariationId, TotalMinor: 0n,
    VersionNo: sql`(SELECT max("VersionNo") + 1 FROM "BoqVersions" WHERE "TenantId" = ${TenantId} AND "WorkContractId" = ${WorkContractId})`,
  }).returning({ Id: BoqVersions.Id })
  await Tx.execute(sql`
    INSERT INTO "BoqItems" ("TenantId", "BoqVersionId", "ItemKey", "Code", "SectionCode", "Description", "UnitCode", "ItemType", "QtyMilli", "RateMinor", "AmountMinor", "CostCode")
    SELECT "TenantId", ${Next.Id}, "ItemKey", "Code", "SectionCode", "Description", "UnitCode", "ItemType", "QtyMilli", "RateMinor", "AmountMinor", "CostCode"
    FROM "BoqItems" WHERE "TenantId" = ${TenantId} AND "BoqVersionId" = ${Contract.CurrentBoqVersionId}`)
  return Next.Id
}

export async function FreezeVersion(Tx: TTx, TenantId: string, WorkContractId: string, VersionId: string) {
  const [Frozen] = await Tx.update(BoqVersions)
    .set({ Status: "Frozen", TotalMinor: sql`(SELECT coalesce(sum("AmountMinor"), 0) FROM "BoqItems" WHERE "TenantId" = ${TenantId} AND "BoqVersionId" = ${VersionId})` })
    .where(and(eq(BoqVersions.TenantId, TenantId), eq(BoqVersions.Id, VersionId), eq(BoqVersions.WorkContractId, WorkContractId), eq(BoqVersions.Status, "Draft")))
    .returning({ Id: BoqVersions.Id })
  if (!Frozen) throw new AppError("BOQ_FROZEN", 409)
  await Tx.update(WorkContracts).set({ CurrentBoqVersionId: VersionId, Version: sql`${WorkContracts.Version} + 1` })
    .where(and(eq(WorkContracts.TenantId, TenantId), eq(WorkContracts.Id, WorkContractId)))
}
```

The caller applies the variation's lines to the draft between the two calls, all in one transaction that started with the work contract lock, so two incorporations serialise and `max("VersionNo") + 1` cannot collide. Other stacks: the same columns; Excel's `ROUND(qty*rate, 2)` is only a cross-check.

## Verify

- [ ] `[M]` `UPDATE "BoqItems"` on a frozen version fails at the database.
- [ ] `[M]` 12.5 × 1,250.75 stores 15,634.38; the version total equals the sum of item amounts.
- [ ] `[S]` Incorporating a variation creates version N+1 with every `ItemKey` kept; certified quantities still line up.
- [ ] `[S]` A remeasured claim above the overrun tolerance is refused until a variation exists.
- [ ] `[A]` A 20,000-item version copy finishes in one statement under a second on production-size data.

## Pitfalls

- **Quantities as `real`** → 0.1 م3 drift in cumulative claims → integer milli-units.
- **Editing the contract BOQ in place** → past certificates no longer reproduce → frozen versions plus variations.
- **New item ids per version** → cumulative quantities reset after a variation → stable `ItemKey`.

## Related

`domains/construction/variation-orders.md` · `domains/construction/subcontractor-progress-claims.md` · `domains/construction/project-costing-budget-actual.md` · `backend/data/units-of-measure.md` · `backend/data/money.md` · `backend/files/import-export.md` · `backend/data/versioned-records-history.md`