# Quality control and non-conformance (NCR)

- **Situation:** in-process and final inspection of what the factory makes ("مراقبة الجودة", "QC"), holding a batch until the lab approves it, sampling, results out of spec, rejecting part of a lot, non-conformance reports ("تقرير عدم مطابقة"), use-as-is / rework / scrap / return-to-supplier decisions, corrective actions (CAPA), certificates of analysis, "the warehouse shipped a batch QC had not released".
- **Skip when:** inspecting purchased goods at the door before they become stock: `domains/inventory/receiving-quality-inspection.md` (its rejections can still open an NCR here); nobody inspects formally and defects are just scrapped at the machine (`domains/manufacturing/scrap-rework-byproducts.md`); customer complaints with no product disposition are support tickets (`domains/support/helpdesk-tickets.md`).
- **Decision:** produced stock that needs inspection lands in a quarantine location of the plant that picking and MRP cannot use (lot-tracked output keeps its `BatchId` there), an inspection lot records results per characteristic against the plan's limits, and a usage decision by a QA user who did not produce the lot moves the accepted quantity to usable stock and opens an NCR for the rejected quantity; every NCR disposition is executed through ordinary stock documents and the NCR closes only when dispositions cover its quantity and any required CAPA is verified. Sampling tables, limits, severities and who may decide come from the owner's QA manager.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Final inspection with accept/reject before stock is usable |
| Standard | Incoming and in-process inspection plans, partial decisions, NCR with dispositions |
| Advanced | Regulated (food, pharma, cosmetics): CoA per batch, CAPA with effectiveness check, supplier quality scoring, e-signatures |

## Rules

### Minimum — always, never cut

- Held stock is never sellable or issuable: output needing inspection is received into a quarantine location (a `BranchId` of kind `Quarantine` in the plant) and released by a transfer at cost, so a lot can be split 940 accepted / 60 rejected. A whole batch held after release (complaint, recall) is flagged `Batches.Status = 'Quarantine'`, which the FEFO pick already excludes (`domains/inventory/batches-expiry.md`).
- The usage decision is a guarded `Open → Decided` update; accepted + rejected must equal the lot quantity → else `400 VALIDATION_FAILED`; a decided lot → `409 LOT_ALREADY_DECIDED`.
- The user who produced or received the lot cannot decide it → `403 SELF_APPROVAL_FORBIDDEN` (`backend/workflows/approvals.md`); the QA role is checked on the server (`backend/auth/rbac.md`).
- Lots, NCRs and plans load through the tenant filter; an NCR or lot id of another tenant → `404`.
- Results are stored as entered with the unit and the limit that applied; numeric results are integers in a stated scale (pH 6.85 as `685` with scale 2), never floats.

### Standard — adds

- `InspectionPlans(VariantId, Trigger: Operation | Final, Version)` with characteristics, min/max limits and a sample size rule; the plan version is snapshotted on the lot when it is created.
- Lots are created by the event, in its transaction: an operation confirmation at an inspection operation, or a production receipt (`domains/manufacturing/production-orders.md`); one lot per source line (unique `(TenantId, SourceType, SourceId)`).
- A result outside limits marks the characteristic failed; a lot with any failed critical characteristic cannot be accepted in full without an NCR.
- `NonConformances(Number, Source, VariantId, BatchId, Quantity, DefectCode, Severity, Status)`, raised from a rejected lot, a receiving rejection, a customer complaint or an audit, numbered by `NextNumber`, taken last in the transaction (`backend/data/ids-and-numbers.md`).
- Dispositions `UseAsIs`, `Rework`, `Scrap`, `ReturnToSupplier`, `Downgrade`, each with a quantity; their sum never exceeds the NCR quantity (guarded relative update) → `409 DISPOSITION_EXCEEDS_NCR`. `UseAsIs` above `Minor` severity needs a second approver.
- Each disposition runs a real document: scrap → `Waste` movement; return → supplier return (`domains/inventory/supplier-returns.md`); rework → rework operation or order; downgrade → issue the item and receive the lower variant at its NRV. The NCR stores the document ids.
- The cost of an NCR (scrap value, rework time, freight) is summed from those documents for supplier claims and the quality cost report.

### Advanced — adds

- CAPA: root cause, actions with owners and due dates (`backend/workflows/reminders-escalations.md`); an NCR whose severity requires CAPA closes only after an effectiveness check by someone other than the action owner.
- Certificate of analysis per batch generated from the accepted lot's results; a batch cannot ship to a customer who requires a CoA until it exists.
- Supplier-caused NCRs feed the supplier score of `domains/inventory/receiving-quality-inspection.md`; a supplier over the threshold gets full inspection there.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Picker tries to pick an uninspected batch, or one flagged `Quarantine` | It sits in the quarantine location or is excluded by the FEFO query; a forced pick by id at the selling branch → `409 OUT_OF_STOCK` |
| Lot of 1,000: 940 accepted, 60 rejected | 940 transferred at cost to usable stock; NCR for 60 opened; lot `Decided` |
| Accepted 900 + rejected 60 on a lot of 1,000 | `400 VALIDATION_FAILED`: decisions must cover 1,000 |
| The operator who produced the batch tries to accept it | `403 SELF_APPROVAL_FORBIDDEN` |
| pH result `6.85` with limits 6.50–7.50 | Stored as 685 (scale 2); passes; no float comparison |
| NCR of 60: scrap 40, rework 30 | Second disposition → `409 DISPOSITION_EXCEEDS_NCR`; 20 left to decide |
| MRP run while 5,000 units sit in quarantine | Not counted as available by default; shown as "blocked" in the planner's view |
| NCR id of another tenant in a disposition request | `404`; nothing changes |
| Data at 100× (300 production lots/day, each with 15 characteristics; 3 years of results) | Results indexed `(TenantId, InspectionLotId)`; the open-lots queue is a partial index `(TenantId, Status) WHERE "Status" = 'Open'`; trend charts read a nightly rollup per characteristic |
| Twice / parallel: two QA users decide the same lot | Guarded `Status = 'Open'` update lets one win; the other gets `409 LOT_ALREADY_DECIDED`; stock moves once |
| Twice / parallel: disposition submitted twice from a double click | Guarded relative update on the NCR's decided quantity; the duplicate either fits (and is a real second disposition) or gets `409`; client sends an `Idempotency-Key` to tell them apart |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DecideLot(Ctx: TCtx, LotId: string, In: { Accepted: number; Rejected: number; DefectCode?: string; Today: string }) {
  if (![In.Accepted, In.Rejected].every((N) => Number.isSafeInteger(N) && N >= 0 && N <= 10_000_000) || (In.Rejected > 0 && !In.DefectCode)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Accepted", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Lot] = await Tx.update(InspectionLots).set({ Status: "Decided", AcceptedQuantity: In.Accepted, RejectedQuantity: In.Rejected, DecidedBy: Ctx.UserId, DecidedAt: sql`now()` })
      .where(and(eq(InspectionLots.TenantId, Ctx.TenantId), eq(InspectionLots.Id, LotId), eq(InspectionLots.Status, "Open"),
        sql`${InspectionLots.ProducedBy} IS DISTINCT FROM ${Ctx.UserId}`, eq(InspectionLots.Quantity, In.Accepted + In.Rejected)))
      .returning()
    if (!Lot) {
      const [Found] = await Tx.select({ Status: InspectionLots.Status, ProducedBy: InspectionLots.ProducedBy, Quantity: InspectionLots.Quantity }).from(InspectionLots)
        .where(and(eq(InspectionLots.TenantId, Ctx.TenantId), eq(InspectionLots.Id, LotId)))
      if (!Found) throw new AppError("LOT_NOT_FOUND", 404)
      if (Found.Status !== "Open") throw new AppError("LOT_ALREADY_DECIDED", 409)
      if (Found.ProducedBy === Ctx.UserId) throw new AppError("SELF_APPROVAL_FORBIDDEN", 403)
      throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Accepted", Code: "must_sum_to_lot", Params: { Quantity: Found.Quantity } }])
    }
    if (In.Accepted > 0) {
      const Out = await IssueAtAverage(Tx, { TenantId: Ctx.TenantId, BranchId: Lot.HoldBranchId, VariantId: Lot.VariantId, Quantity: In.Accepted, Reason: "TransferOut", ReferenceType: "InspectionLot", ReferenceId: Lot.Id, UserId: Ctx.UserId })
      await ReceiveAtCost(Tx, { TenantId: Ctx.TenantId, BranchId: Lot.ReleaseBranchId, VariantId: Lot.VariantId, Quantity: In.Accepted, TotalCostMinor: Out.TotalCostMinor, Reason: "TransferIn", ReferenceType: "InspectionLot", ReferenceId: Lot.Id, UserId: Ctx.UserId })
    }
    if (In.Rejected === 0) return { LotId, NcrNumber: null }
    const NcrNumber = await NextNumber(Tx, Ctx.TenantId, "Ncr", YearOf(In.Today))
    await Tx.insert(NonConformances).values({ TenantId: Ctx.TenantId, Number: NcrNumber, InspectionLotId: Lot.Id, VariantId: Lot.VariantId, BatchId: Lot.BatchId, Quantity: In.Rejected, DefectCode: In.DefectCode!, Severity: "Major", Status: "Open", RaisedBy: Ctx.UserId })
    return { LotId, NcrNumber }
  })
}

const YearOf = (LocalDate: string) => Number(LocalDate.slice(0, 4))
```

The guarded update decides the lot and checks status, self-approval and quantity in one statement; the follow-up read only explains a miss. The accepted part leaves the quarantine location at its own average cost and enters usable stock at the same cost, so QC release creates no profit or loss. The rejected part stays in quarantine under the NCR, opened as `Major` until QA classifies it. The QA role check runs in middleware before this call; `In.Today` is the tenant's local date.

Other stacks: QMS products keep the NCR workflow; the stock side (hold, release, dispositions as stock documents) stays in the ERP.

## Verify

- [ ] `[M]` A quarantined batch cannot be sold or issued through any endpoint.
- [ ] `[M]` The producer of a lot cannot decide it.
- [ ] `[S]` A partial decision moves exactly the accepted quantity at unchanged value and opens one NCR.
- [ ] `[S]` Dispositions never sum above the NCR quantity under parallel requests.
- [ ] `[A]` An NCR needing CAPA cannot close until a different user verifies effectiveness.

## Pitfalls

- **"QC status" as a flag the UI checks** → API and import paths ship held goods → hold enforced by batch status or location in the stock queries.
- **Rejected goods deleted from stock** → value disappears with no entry → dispositions as stock documents.
- **Results as floats** → 7.5 fails a ≤ 7.5 limit after arithmetic → scaled integers.
- **One user produces and releases** → no independent check → segregation enforced on the server.

## Related

`domains/inventory/receiving-quality-inspection.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/transfers.md` · `domains/inventory/supplier-returns.md` · `domains/manufacturing/scrap-rework-byproducts.md` · `domains/manufacturing/lot-traceability-recall.md` · `backend/workflows/approvals.md` · `backend/auth/rbac.md`
