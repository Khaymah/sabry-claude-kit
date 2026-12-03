# Pharmacy dispensing

- **Situation:** the community pharmacy counter (صيدلية): selling OTC items, prescription-only drugs against an outside doctor's prescription (روشتة من بره), a photo of the prescription, the pharmacist checks before handing over, the customer buys part of the prescription now and the rest later, chronic monthly prescriptions (روشتة شهري / الامراض المزمنة), phone or WhatsApp delivery orders (طلبات التوصيل), "who dispensed this?".
- **Skip when:** an in-house clinic or hospital pharmacy dispensing our own prescriptions (`domains/healthcare/medical-inventory.md`); a shop with no prescription-only items (`domains/retail/pos-sale-flow.md` alone).
- **Decision:** a pharmacy sale is the retail POS sale of `domains/retail/pos-sale-flow.md`; any line whose product is `Rx` or `Controlled` makes the sale need a captured prescription (`ExternalPrescriptions`, with its image) and a verification by a user holding `Pharmacy.Verify` (a licensed pharmacist), recorded against the exact basket version, before `CloseSale` is allowed; the prescription's fill is consumed by `CloseSale` itself (never at verification), and stock leaves per batch by FEFO through the ledger. The dispensing class of each drug and the return policy come from the client's pharmacist, and prescription validity and repeat limits are dated `LegalRules` rows (confirm with the owner's pharmacist/lawyer), never constants; codes and table names are defaults when the project has none, while the verification gate, the tenant filter and FEFO through the ledger are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One pharmacy, Rx items need a prescription note and the pharmacist's verification |
| Standard | Several branches, prescription images, partial and repeat fills, delivery orders, dispense history per patient |
| Advanced | Interaction checks at verification, insurance at the counter, controlled drugs, chain-wide patient profile |

## Rules

### Minimum — always, never cut

- `DispenseClass` (`Otc`, `Rx`, `Controlled`) is a catalogue field set by the client's pharmacist (`domains/pharmacy/drug-catalog-substitutes.md`); the server, not the till UI, decides whether a sale needs a prescription.
- Verification is a server action by a user with `Pharmacy.Verify`; it stores `VerifiedBy`, `VerifiedAt` and the basket `Version` it saw. Any line change after that bumps `Version` and voids the verification; `CloseSale` refuses an Rx basket whose verified version is not current → `409 DISPENSE_NOT_VERIFIED`.
- Prescription images and dispense history are clinical data: private storage, signed short-lived URLs (`backend/files/signed-urls-storage.md`), and every view written to `RecordAccessLogs` as in `domains/healthcare/patient-records.md`.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; a sale, prescription or patient id outside them → `404`. Edge bounds: prescriber name ≤ 120 chars, `IssuedOn` not in the future and not older than 2 years, image ≤ 10 MB (JPEG, PNG, PDF), `FillsAllowed` 1–12.
- Stock leaves through `PickFefo` and the guarded decrement (`domains/inventory/batches-expiry.md`): expired, recalled or quarantined batches are never dispensed.
- Notifications and delivery messages carry an order number and a status only, never drug names, a diagnosis or the prescription image (`domains/messaging/notifications.md`).

### Standard — adds

- `ExternalPrescriptions(Id, TenantId, BranchId, PatientId null, PrescriberName, PrescriberLicenseNo null, IssuedOn date, ValidUntil date, ImageFileId, FillsAllowed, FillsUsed, MinDaysBetweenFills, NextFillFrom date, Status: Open | Completed | Cancelled)`. Validity and repeat rules are the pharmacist's settings, stored on the row when captured.
- Verification only checks the prescription and pins `Orders.PrescriptionId`; `CloseSale` fills it under `SELECT … FOR UPDATE` of the prescription row, so a voided, abandoned or re-verified basket never uses a fill.
- Transcribed lines `ExternalPrescriptionLines(PrescribedBase per fill, DispensedBase in the current fill)`. A sale continues the current fill while `FillsUsed > 0` and some line is below `PrescribedBase`; otherwise it starts a new fill, which needs `FillsUsed < FillsAllowed` (`409 FILLS_EXHAUSTED`), `ValidUntil >= today` (`409 PRESCRIPTION_EXPIRED`) and `NextFillFrom <= today` (`409 FILL_TOO_EARLY`, Cairo dates), and sets `FillsUsed + 1`, `NextFillFrom = today + MinDaysBetweenFills` and every line's `DispensedBase = 0`. Each sold quantity is added by `UPDATE … SET "DispensedBase" = "DispensedBase" + $q WHERE "DispensedBase" + $q <= "PrescribedBase"` → else `409 DISPENSE_EXCEEDS_PRESCRIPTION`. An early refill needs a `Pharmacy.Verify` override with a reason, audited.
- Delivery orders are sales in `Open` with a reservation on stock (`domains/inventory/reservations.md`), verified before they leave; cash on delivery closes the sale when the rider settles (`domains/logistics/cod-settlement.md`).
- Returns of dispensed medicine go to a `Quarantine` batch, never back to sellable, unless the client's pharmacist's written policy allows unopened, non-cold-chain packs; refunds follow `domains/restaurants/voids-refunds.md` rules for the till.

### Advanced — adds

- Interaction and allergy warnings shown at verification (`domains/pharmacy/interaction-warnings.md`); insured customers priced through `domains/pharmacy/insurance-copay.md`; controlled lines also write the register (`domains/pharmacy/controlled-drugs-register.md`).
- One patient profile across branches of the tenant, so a chronic patient can refill at any branch; still scoped by tenant.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Basket with an `Rx` antibiotic and no prescription captured | `CloseSale` → `409 PRESCRIPTION_REQUIRED` with the line ids; OTC-only baskets close normally |
| Pharmacist verifies, cashier then adds a second Rx item | `Version` changes, verification void; close → `409 DISPENSE_NOT_VERIFIED` until re-verified |
| Cashier without `Pharmacy.Verify` calls verify | `403 VERIFY_NOT_ALLOWED` |
| Monthly prescription with 3 fills, customer comes for a 4th | `409 FILLS_EXHAUSTED`; the pharmacist captures the new prescription |
| Refill 20 days after the last with `MinDaysBetweenFills = 28` | `409 FILL_TOO_EARLY` with `NextFillFrom`; a pharmacist override with a reason allows it and is audited |
| One-fill prescription for 3 boxes, customer buys 1 today and 2 next week | Both sales are fill 1: `DispensedBase` 1 then 3 boxes in base units; asking 3 next week instead → `409 DISPENSE_EXCEEDS_PRESCRIPTION`; any later sale → `409 FILLS_EXHAUSTED` |
| Delivery SMS or WhatsApp to the customer | "طلبك رقم 1042 خرج للتوصيل" only; no item names |
| Pharmacist of branch A opens a prescription image of branch B, or of another tenant, by id | `404`; no signed URL is issued and nothing is logged against that patient |
| Data at 100×: 1,500 branches, 400 sales a day each, 30% with Rx lines | Verification reads lines by `(TenantId, OrderId)`; prescriptions by `(TenantId, PatientId, IssuedOn DESC)` keyset pages of 20; images never pass through the API server (direct signed URLs) |
| Twice / parallel: two tills close sales on the last repeat of one prescription at once | The prescription row lock serialises them: the first starts the fill and dispenses it in full, the second gets `409 FILLS_EXHAUSTED` and its sale stays open |
| Pharmacist re-verifies after the cashier changed the basket, or the sale is voided | No fill used: fills are consumed only at `CloseSale` |
| Twice / parallel: "verify" tapped twice | The second sees the same `Version` already verified and returns the existing verification |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function VerifyDispense(Ctx: TCtx, OrderId: string, PrescriptionId: string | null) {
  if (!Ctx.Can("Pharmacy.Verify")) throw new AppError("VERIFY_NOT_ALLOWED", 403)
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select({ Id: Orders.Id, Status: Orders.Status, Version: Orders.Version, VerifiedVersion: Orders.VerifiedVersion }).from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), inArray(Orders.BranchId, Ctx.BranchIds), eq(Orders.Id, OrderId))).for("update")
    if (!Order) throw new AppError("NOT_FOUND", 404)
    if (Order.Status !== "Open") throw new AppError("ORDER_NOT_OPEN", 409)
    if (Order.VerifiedVersion === Order.Version) return { Verified: true, Version: Order.Version }
    const RxLines = await Tx.select({ LineId: OrderLines.Id }).from(OrderLines)
      .innerJoin(TenantProducts, and(eq(TenantProducts.TenantId, Ctx.TenantId), eq(TenantProducts.Id, OrderLines.ProductId)))
      .innerJoin(Drugs, eq(Drugs.Id, TenantProducts.DrugId))
      .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, Order.Id), eq(OrderLines.Status, "Active"), inArray(Drugs.DispenseClass, ["Rx", "Controlled"])))
    if (RxLines.length > 0) {
      if (!PrescriptionId) throw new AppError("PRESCRIPTION_REQUIRED", 409, { LineIds: RxLines.map((L) => L.LineId) })
      const [Rx] = await Tx.select({ Id: ExternalPrescriptions.Id }).from(ExternalPrescriptions)
        .where(and(eq(ExternalPrescriptions.TenantId, Ctx.TenantId), inArray(ExternalPrescriptions.BranchId, Ctx.BranchIds), eq(ExternalPrescriptions.Id, PrescriptionId)))
      if (!Rx) throw new AppError("NOT_FOUND", 404)
    }
    await Tx.update(Orders).set({ VerifiedVersion: Order.Version, VerifiedBy: Ctx.UserId, VerifiedAt: sql`now()`, PrescriptionId: RxLines.length > 0 ? PrescriptionId : null })
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.Id, Order.Id), eq(Orders.Version, Order.Version)))
    return { Verified: true, Version: Order.Version }
  })
}

export async function FillPrescription(Tx: TTx, Ctx: TCtx, PrescriptionId: string, Items: { LineId: string; QuantityBase: number }[], EarlyReason: string | null) {
  const Today = CairoToday()
  const Scope = and(eq(ExternalPrescriptions.TenantId, Ctx.TenantId), inArray(ExternalPrescriptions.BranchId, Ctx.BranchIds), eq(ExternalPrescriptions.Id, PrescriptionId))
  const [Rx] = await Tx.select({ FillsUsed: ExternalPrescriptions.FillsUsed, FillsAllowed: ExternalPrescriptions.FillsAllowed, NextFillFrom: ExternalPrescriptions.NextFillFrom,
    ValidUntil: ExternalPrescriptions.ValidUntil, Status: ExternalPrescriptions.Status }).from(ExternalPrescriptions).where(Scope).for("update")
  if (!Rx) throw new AppError("NOT_FOUND", 404)
  const LineScope = and(eq(ExternalPrescriptionLines.TenantId, Ctx.TenantId), eq(ExternalPrescriptionLines.PrescriptionId, PrescriptionId))
  const Open = await Tx.select({ Id: ExternalPrescriptionLines.Id }).from(ExternalPrescriptionLines)
    .where(and(LineScope, lt(ExternalPrescriptionLines.DispensedBase, ExternalPrescriptionLines.PrescribedBase))).limit(1)
  if (Rx.FillsUsed === 0 || Open.length === 0) {
    if (Rx.Status !== "Open" || Rx.FillsUsed >= Rx.FillsAllowed) throw new AppError("FILLS_EXHAUSTED", 409)
    if (Rx.ValidUntil < Today) throw new AppError("PRESCRIPTION_EXPIRED", 409)
    if (Rx.NextFillFrom > Today && (!EarlyReason || !Ctx.Can("Pharmacy.Verify"))) throw new AppError("FILL_TOO_EARLY", 409, { NextFillFrom: Rx.NextFillFrom })
    await Tx.update(ExternalPrescriptions).set({ FillsUsed: sql`${ExternalPrescriptions.FillsUsed} + 1`, NextFillFrom: sql`${Today}::date + ${ExternalPrescriptions.MinDaysBetweenFills}` }).where(Scope)
    await Tx.update(ExternalPrescriptionLines).set({ DispensedBase: 0 }).where(LineScope)
  }
  for (const I of Items) {
    const [Ok] = await Tx.update(ExternalPrescriptionLines).set({ DispensedBase: sql`${ExternalPrescriptionLines.DispensedBase} + ${I.QuantityBase}` })
      .where(and(LineScope, eq(ExternalPrescriptionLines.Id, I.LineId), sql`${ExternalPrescriptionLines.DispensedBase} + ${I.QuantityBase} <= ${ExternalPrescriptionLines.PrescribedBase}`))
      .returning({ Id: ExternalPrescriptionLines.Id })
    if (!Ok) throw new AppError("DISPENSE_EXCEEDS_PRESCRIPTION", 409, { LineId: I.LineId })
  }
}
```

`CloseSale` calls `FillPrescription` under its order lock when the order has a `PrescriptionId`, after checking `VerifiedVersion = Version` (else `409 DISPENSE_NOT_VERIFIED`); `Items` (1–50 lines, quantities 1–100,000) come from the order's own lines, never the request; an early fill also writes the audit row with `EarlyReason`. The last fill with every line complete sets `Status = 'Completed'` in the same transaction. Every line edit runs `SET "Version" = "Version" + 1`. Typechecked against drizzle-orm 0.44.7 (tables as stubs); the fill rules were run against PostgreSQL 16.

Other stacks: the same version stamp works with any ORM; the check belongs in the close transaction, not the UI.

## Verify

- [ ] `[M]` An Rx basket cannot close without a verification at its current version (API test bypassing the UI).
- [ ] `[M]` A delivery notification body contains no product name (snapshot test on templates).
- [ ] `[S]` Ten parallel closes against a prescription with one fill left → one succeeds; re-verifying a basket uses no fill.
- [ ] `[S]` Opening a prescription image writes one access-log row; another branch's id returns 404.
- [ ] `[A]` A controlled line writes a register entry in the same transaction as the sale.

## Pitfalls

- **Prescription check in the till UI only** → any API client sells Rx drugs freely → server gate on close.
- **Verification not tied to the basket version** → items slipped in after the pharmacist looked → version stamp.
- **Drug names in SMS or push** → clinical data on lock screens and in provider logs → order number only.
- **Returned medicine put back on the shelf** → broken cold chain or tampered packs resold → quarantine by default.

## Related

`domains/retail/pos-sale-flow.md` · `domains/healthcare/medical-inventory.md` · `domains/healthcare/patient-records.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/reservations.md` · `domains/pharmacy/strip-box-unit-sales.md` · `backend/data/audit-log.md`
