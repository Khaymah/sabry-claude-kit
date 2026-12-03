# Dental charts and treatment plans

- **Situation:** a dental clinic (عيادة اسنان): the tooth chart (شارت الاسنان), conditions per tooth and surface (caries, filling, crown, missing), a treatment plan with prices the patient accepts (خطة العلاج), root canal over three sessions (حشو عصب), crowns waiting on the lab (التركيبات), the plan changes halfway, children's milk teeth, orthodontics paid monthly, "the price list went up after he accepted the plan".
- **Skip when:** a general clinic with no tooth-level records (visits and notes only: `domains/healthcare/patient-records.md`).
- **Decision:** the chart is built from append-only findings and performed procedures keyed by FDI tooth number and a fixed surface set, with a current-state row per tooth maintained in the same transaction for fast display; a treatment plan is a versioned document of planned procedures whose prices are frozen when the patient accepts it, and performing a planned procedure (or one stage of it) creates the visit invoice line at the accepted price. When multi-stage procedures are billed (on start, per stage, on completion) and orthodontic payment schedules are the owner's rules; tooth notation and surface codes are defaults when the project has none, while append-only clinical history, frozen accepted prices and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One dentist, chart of findings and done work, prices per procedure |
| Standard | Plans with acceptance and versions, staged procedures, lab cases, several dentists sharing patients |
| Advanced | Insurance pre-approval per plan, orthodontic contracts with monthly installments, imaging linked to teeth |

## Rules

### Minimum — always, never cut

- Teeth are FDI codes: permanent 11–18, 21–28, 31–38, 41–48; primary 51–55, 61–65, 71–75, 81–85; anything else → `400 VALIDATION_FAILED`. Surfaces from `M`, `D`, `B`, `L`, `O` (posterior only), `I` (anterior only) → else `400 SURFACE_INVALID`.
- `ToothFindings(TenantId, PatientId, Tooth, Surfaces, Finding, VisitId, RecordedBy, RecordedAt, CorrectsId null)` and `ToothProcedures(… ProcedureCode, PlanItemId null, Stage, PerformedBy)` are clinical entries: never updated or deleted, corrected by a new row (`domains/healthcare/patient-records.md`), read under its access rules and logged.
- `ToothStates(TenantId, PatientId, Tooth, Status: Present | Missing | Extracted | Implant | Unerupted, UpdatedAt)` is a cache changed only in the transaction of the finding or procedure that changes it.
- Procedures on a tooth whose state is `Missing` or `Extracted` → `409 TOOTH_MISSING`, except codes marked as allowed on missing teeth (implant, bridge pontic).
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; a patient, plan or item id outside them → `404`. Notes ≤ 2,000 chars, at most 100 items per plan.

### Standard — adds

- `TreatmentPlans(Id, TenantId, BranchId, PatientId, Version, Status: Draft | Presented | Accepted | Superseded | Completed, AcceptedAt, AcceptedSignatureId, SupersedesId)` and `PlanItems(Id, TenantId, PlanId, PatientId, Tooth, Surfaces, ProcedureCode, ProcedureName, PriceMinor, StagesTotal, StagesDone, NeedsLabCase, Status: Planned | InProgress | Done | Cancelled, Phase)`. Prices are copied from the price list into the items when the plan is presented and become read-only on acceptance.
- Acceptance is a signed consent with the plan's rendered copy (`domains/healthcare/consent-forms.md`) and a conditional update `WHERE "Status" = 'Presented'`.
- Changing an accepted plan creates version N+1 copied from it; done and in-progress items carry over unchanged and cannot be removed → `409 PLAN_ITEM_PERFORMED`; accepting the new version supersedes the old one.
- Performing a stage: `UPDATE "PlanItems" SET "StagesDone" = "StagesDone" + 1 WHERE "StagesDone" < "StagesTotal" AND "Status" IN ('Planned','InProgress') RETURNING`; the invoice line for that stage uses the stage's share of `PriceMinor` (split with the remainder on the last stage, `backend/data/money.md`) when billing is per stage.
- Lab work (crowns, dentures) is a `LabCases` row per item with the lab, sent and due dates; the final stage cannot be performed before the case is `Received` → `409 LAB_CASE_NOT_RECEIVED`.
- Plan discounts follow the role limits of `visit-billing.md`, applied at presentation.

### Advanced — adds

- Orthodontic contracts: total fee, down payment and monthly installments through `domains/fintech/installments.md`; visits consume no per-visit price.
- X-rays and intraoral photos attached to teeth by reference (`domains/healthcare/radiology-orders.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Finding on tooth `19` or `56` | `400 VALIDATION_FAILED`; no such FDI tooth |
| Surface `O` on tooth 11 | `400 VALIDATION_FAILED` (`invalid_value` on `Surfaces`); incisors take `I` |
| Adult with retained milk tooth 55 | Allowed; primary codes are not age-checked |
| Price list rises 20% after the plan was accepted | Accepted items keep their prices; new plan versions use the new list |
| Plan v2 drops a filling already done | `409 PLAN_ITEM_PERFORMED` naming the item |
| Root canal 3 stages at 1,500.00, per-stage billing, patient stops after stage 2 | Lines of 500.00 and 500.00 billed; stage 3 never billed; item stays `InProgress` and appears on the "unfinished treatments" list |
| Crown cementation recorded before the lab returned the crown | `409 LAB_CASE_NOT_RECEIVED` |
| Extraction of 36, later a filling planned on 36 | `409 TOOTH_MISSING` when performed; the chart shows 36 extracted |
| Assistant of branch A opens the chart of a patient of another tenant | `404`; no findings returned, nothing logged against that patient |
| Data at 100×: patient with 20 years of history, 3,000 findings | Chart reads 32–52 `ToothStates` rows by `(TenantId, PatientId)`; history per tooth pages by `(TenantId, PatientId, Tooth, RecordedAt DESC)` |
| Twice / parallel: two assistants record the last stage of the same item | The conditional stage update lets one pass; the other gets `409 PLAN_ITEM_DONE` and writes no invoice line |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ANTERIOR = new Set([1, 2, 3])

export function ValidateTooth(Tooth: number, Surfaces: string[]) {
  const Q = Math.floor(Tooth / 10)
  const P = Tooth % 10
  const Valid = Number.isInteger(Tooth) && ((Q >= 1 && Q <= 4 && P >= 1 && P <= 8) || (Q >= 5 && Q <= 8 && P >= 1 && P <= 5))
  if (!Valid) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Tooth", Code: "invalid_fdi" }])
  const Allowed = ANTERIOR.has(P) ? ["M", "D", "B", "L", "I"] : ["M", "D", "B", "L", "O"]
  if (new Set(Surfaces).size !== Surfaces.length || Surfaces.some((S) => !Allowed.includes(S))) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Surfaces", Code: "invalid_value", Params: { Allowed } }])
}

export async function PerformStage(Ctx: TCtx, ItemId: string, VisitId: string) {
  return db.transaction(async (Tx) => {
    const [Item] = await Tx.update(PlanItems).set({ StagesDone: sql`${PlanItems.StagesDone} + 1`, Status: sql`CASE WHEN ${PlanItems.StagesDone} + 1 = ${PlanItems.StagesTotal} THEN 'Done' ELSE 'InProgress' END` })
      .where(and(eq(PlanItems.TenantId, Ctx.TenantId), eq(PlanItems.Id, ItemId), inArray(PlanItems.Status, ["Planned", "InProgress"]), lt(PlanItems.StagesDone, PlanItems.StagesTotal),
        exists(Tx.select({ X: sql`1` }).from(TreatmentPlans).where(and(eq(TreatmentPlans.TenantId, Ctx.TenantId), eq(TreatmentPlans.Id, PlanItems.PlanId), eq(TreatmentPlans.Status, "Accepted"), inArray(TreatmentPlans.BranchId, Ctx.BranchIds))))))
      .returning()
    if (!Item) throw (await PlanItemVisible(Tx, Ctx, ItemId)) ? new AppError("PLAN_ITEM_DONE", 409) : new AppError("NOT_FOUND", 404)
    await AssertToothAllows(Tx, Ctx.TenantId, Item.PatientId, Item.Tooth, Item.ProcedureCode)
    if (Item.StagesDone === Item.StagesTotal && Item.NeedsLabCase) await AssertLabCaseReceived(Tx, Ctx.TenantId, Item.Id)
    await Tx.insert(ToothProcedures).values({ TenantId: Ctx.TenantId, PatientId: Item.PatientId, Tooth: Item.Tooth, Surfaces: Item.Surfaces, ProcedureCode: Item.ProcedureCode, PlanItemId: Item.Id, Stage: Item.StagesDone, VisitId, PerformedBy: Ctx.UserId })
    const Shares = Allocate(Item.PriceMinor, Item.StagesTotal)
    await AddInvoiceLine(Tx, Ctx, VisitId, { ServiceName: `${Item.ProcedureName} (${Item.Tooth}) ${Item.StagesDone}/${Item.StagesTotal}`, AmountMinor: Shares[Item.StagesDone - 1], PlanItemId: Item.Id })
    if (Item.Status === "Done") await ApplyToothState(Tx, Ctx.TenantId, Item.PatientId, Item.Tooth, Item.ProcedureCode)
    return Item
  })
}
```

`Allocate` is the remainder-on-the-last split from `backend/data/money.md`; `AssertToothAllows` throws `409 TOOTH_MISSING`, `AssertLabCaseReceived` throws `409 LAB_CASE_NOT_RECEIVED`, both rolling back the stage; `AddInvoiceLine` loads the visit with `TenantId`, the user's branches and the item's `PatientId`, so a visit of another patient is `404`. This is the per-stage billing rule; for "on completion" bill `PriceMinor` once when `Status` becomes `Done`. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same conditional stage counter; chart rendering libraries read `ToothStates`, never the full history.

## Verify

- [ ] `[M]` Every FDI code 11–48 and 51–85 validates; 19, 49, 56, 90 are rejected.
- [ ] `[M]` A signed finding cannot be updated through the API or as the app database role.
- [ ] `[S]` A price-list change leaves accepted plan items unchanged.
- [ ] `[S]` Three stages bill amounts that sum exactly to the item price.
- [ ] `[A]` An orthodontic contract's installments sum to the contract fee.

## Pitfalls

- **Chart as one editable JSON per patient** → history lost and two dentists overwrite each other → append-only findings plus a state cache.
- **Prices read from today's list when billing a stage** → patient charged more than the plan they signed → frozen item prices.
- **Free-text tooth numbers** → "upper left 6" in five spellings, no reports → FDI codes validated at the edge.
- **Stage counter set by the client** → stages billed twice → conditional increment.

## Related

`domains/healthcare/patient-records.md` · `domains/healthcare/visit-billing.md` · `domains/healthcare/consent-forms.md` · `domains/healthcare/radiology-orders.md` · `domains/fintech/installments.md` · `backend/data/money.md`
