# Medical inventory

- **Situation:** the clinic or hospital pharmacy (صيدلية داخلية), dispensing drugs against a prescription, boxes vs strips vs tablets (علبة/شريط/قرص), consumables used in a procedure (gloves, syringes, sutures), near-expiry drugs, controlled drugs register, a patient returns unused medicine.
- **Skip when:** the clinic stocks nothing it dispenses or consumes per patient; general retail stock without prescriptions uses `domains/inventory/` only.
- **Decision:** stock is a ledger per `(Branch, Product, Batch)` in the smallest unit of issue (an integer, e.g. tablets), with FEFO picking and the expiry rule from `domains/inventory/batches-expiry.md`; dispensing is tied to a prescription line and never exceeds what was prescribed, and consumables are deducted against the visit that used them. Units, statuses and approval rules the owner or the pharmacist in charge states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small clinic stock of consumables, counted by hand monthly |
| Standard | In-house pharmacy dispensing prescriptions, batch and expiry tracking, procedure consumables |
| Advanced | Controlled drugs, ward stock in several locations, automatic reorder, recalls with patient trace |

## Rules

### Minimum — always, never cut

- Batches, FEFO, expiry and recall: `domains/inventory/batches-expiry.md`. Ledger, negative stock and movements: `domains/inventory/stock-ledger.md`. Counts: `domains/inventory/stock-counts.md`. This file adds only the medical specifics.
- Quantities are integers in the base unit (tablet, ml for liquids dispensed by volume, piece). Packaging is a conversion table `ProductUnits(ProductId, Unit, BaseQty)` (box = 30, strip = 10); receiving and dispensing convert at the edge.
- Expired or recalled batches are never dispensed: the predicate is in the picking query.
- Every query, UPDATE and DELETE filters by `TenantId` and the branch or store scope; a prescription line, batch or store id outside the caller's scope → 404. Quantities at the edge are integers 1–100,000 and `Unit` is one of the product's `ProductUnits` rows.

### Standard — adds

- A dispense writes `DispenseLines(PrescriptionLineId, BatchId, QuantityBase)` and the stock movement in one transaction, with the prescription line locked; `sum(QuantityBase) <= PrescribedQuantityBase` or 409 `DISPENSE_EXCEEDS_PRESCRIPTION`.
- Dispensing against a `Superseded` or `Cancelled` prescription is refused (409); the pharmacist sees the current version (`domains/healthcare/prescriptions.md`).
- Partial packs: selling a strip from a box is allowed only for products with `CanSplit = true`; the movement is in base units, so no "opened box" state is needed.
- Procedure consumables: the visit's procedure has a default kit (`ProcedureKits`); completing the procedure records actual quantities used (staff edits the default), moving stock with `ReferenceType = 'Visit'`. Billing of consumables, if any, is a visit line (`visit-billing.md`).
- Patient returns of dispensed medicine go to a `Quarantine` batch status and are not resold unless the owner's policy and the pharmacist allow it.
- Near-expiry report per store at the owner's window (default 90 days for drugs), produced by a job.

### Advanced — adds

- Controlled drugs: every movement needs a second user's confirmation (`ConfirmedBy` ≠ `CreatedBy`), the register shows a running balance per batch, and stock counts for them are daily.
- Ward stock: transfers from the main pharmacy through `domains/inventory/transfers.md`; administration to a patient is the consuming movement.
- Recall trace: from a batch to every patient who received it, through `DispenseLines`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Prescription for 20 tablets; box of 30 (3 strips of 10), `CanSplit` | 2 strips dispensed: movement of 20 base units from the earliest-expiry batch |
| Same, `CanSplit = false` | 409 `PACK_NOT_SPLITTABLE`; dispensing never exceeds the line, so the doctor supersedes the prescription with 30 tablets (one box) and that is dispensed |
| 20 tablets needed: 8 in batch A (expires next month), 30 in B | 8 from A, 12 from B; two dispense lines |
| Second dispense of the same line after 15 of 20 were given | Max 5 more; 6 → 409 `DISPENSE_EXCEEDS_PRESCRIPTION` |
| Batch expires today | Dispensable today, not tomorrow (date in `Africa/Cairo`) |
| Procedure completed with no consumables entered | The default kit is deducted; staff can correct within the day with a reversing movement, audited |
| Patient returns an unopened box | Stock movement into a quarantine batch; the dispense line keeps its history; no automatic resale |
| Old stock rows with quantities in boxes (before base units) | Migration multiplies by `BaseQty` in a reviewed script after a count; never mixed units in one column |
| Pharmacist sends a `LineId` from another tenant or a store outside their scope | 404 `NOT_FOUND`; the locked lookup carries `TenantId`, nothing is read or moved |
| Controlled drug movement confirmed by the same user | 403 `CONFIRM_SELF` |
| Data at 100×: 3,000 products × 40 stores, 20 dispenses/s, 50M dispense lines | FEFO pick uses the partial index from `batches-expiry.md`; the per-line sum reads index `(TenantId, PrescriptionLineId)` (a handful of rows); history pages by keyset on `(TenantId, StoreId, CreatedAt, Id)` |
| Twice / parallel: two pharmacists dispense the same prescription line at once | The line is locked; the second sees the first's quantity and gets 409 if it would exceed the prescription |
| Twice / parallel: dispense and recall of the batch at the same moment | Both lock the batch row; if recall commits first the pick moves to the next batch; if dispense commits first the patient appears in the recall trace |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Dispense(Ctx: TCtx, LineId: string, Unit: string, Qty: number) {
  if (!Number.isInteger(Qty) || Qty <= 0 || Qty > 100_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "invalid_value" }])
  return db.transaction(async (Tx) => {
    const [Line] = await Tx.select().from(PrescriptionLines)
      .innerJoin(Prescriptions, eq(Prescriptions.Id, PrescriptionLines.PrescriptionId))
      .where(and(eq(Prescriptions.TenantId, Ctx.TenantId), eq(PrescriptionLines.Id, LineId)))
      .for("update", { of: [Prescriptions, PrescriptionLines] })
    if (!Line) throw new AppError("NOT_FOUND", 404)
    if (Line.Prescriptions.Status !== "Issued") throw new AppError(Line.Prescriptions.Status === "Superseded" ? "PRESCRIPTION_SUPERSEDED" : "PRESCRIPTION_NOT_ACTIVE", 409)
    const Base = await ToBaseUnits(Tx, Line.PrescriptionLines.DrugId, Unit, Qty)
    const [Done] = await Tx.select({ Sum: sql<number>`coalesce(sum(${DispenseLines.QuantityBase}), 0)::int` })
      .from(DispenseLines).where(and(eq(DispenseLines.TenantId, Ctx.TenantId), eq(DispenseLines.PrescriptionLineId, LineId)))
    if (Done.Sum + Base > Line.PrescriptionLines.QuantityBase) throw new AppError("DISPENSE_EXCEEDS_PRESCRIPTION", 409, { Left: Line.PrescriptionLines.QuantityBase - Done.Sum })
    const Picks = await PickFefo(Tx, Ctx.TenantId, Ctx.StoreId, Line.PrescriptionLines.DrugId, Base)
    await Tx.insert(DispenseLines).values(Picks.map((P) => ({ TenantId: Ctx.TenantId, PrescriptionLineId: LineId, BatchId: P.BatchId, QuantityBase: P.Quantity, DispensedBy: Ctx.UserId })))
    return Picks
  })
}
```

`PickFefo` is the guarded FEFO decrement from `domains/inventory/batches-expiry.md`; it throws `409 OUT_OF_STOCK` when sellable batches fall short, rolling back the dispense.

Other stacks: the same lock on the prescription and its line before summing; locking the prescription row is what makes a concurrent supersede wait (`domains/healthcare/prescriptions.md`).

## Verify

- [ ] `[M]` An expired batch is never picked, even when it is the only stock.
- [ ] `[S]` Ten parallel dispenses of 5 on a line of 20 → four succeed, total 20.
- [ ] `[S]` Dispensing against a superseded prescription returns 409.
- [ ] `[S]` Receiving 2 boxes of 30 adds 60 base units.
- [ ] `[A]` A controlled-drug movement without a second confirmer is not posted.

## Pitfalls

- **Stock in boxes, dispensing in tablets** → fractional stock or rounding losses → base units as integers.
- **Dispensing without the prescription link** → over-dispensing and no recall trace → dispense lines on the prescription line.
- **Consumables never deducted** → stock counts always short → deduct the procedure kit on completion.

## Related

`domains/inventory/batches-expiry.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/transfers.md` · `domains/healthcare/prescriptions.md` · `backend/data/concurrency.md`
