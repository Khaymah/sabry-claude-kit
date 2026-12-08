# Workshop job cards

- **Situation:** a service centre or repair workshop (مركز صيانة، ورشة): receiving a car (أمر شغل / كارت الشغل), odometer and fuel at check-in, an estimate the customer approves, extra work found during repair ("الفني لقى حاجة تانية"), labour by flat-rate hours, parts issued from the store to the job, technicians clocking on jobs, quality check, invoice, releasing the car only when paid, a comeback repair under workshop warranty.
- **Skip when:** a quick-service counter selling parts with no labour or vehicle record (a POS sale, `domains/retail/pos-sale-flow.md`); maintenance tickets for buildings (`domains/real-estate/maintenance-requests.md`).
- **Decision:** a job card is a document with one guarded status machine, labour lines (flat-rate minutes × hourly rate snapshotted, in piasters) and part lines whose stock moves only through the stock ledger at issue and return, never at estimate; nothing is done or issued beyond the estimate version the customer approved, extra work is a new estimate version needing a new approval, and the car leaves only through a `Delivered` transition whose precondition is a paid or credit-approved invoice. Status names, codes and payer types are defaults when the project has none; the ledger movements, the approval version check, the tenant and branch filter and integer money are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One workshop, job cards with labour and parts, paper approval |
| Standard | Several bays and technicians, store issues per job, estimate versions approved by link or OTP, insurer and warranty payers, gate pass |
| Advanced | Dealer network with manufacturer warranty claims, flat-rate catalogues per model, technician productivity pay, many branches |

## Rules

### Minimum — always, never cut

- `JobCards(TenantId, BranchId, Number, VehicleId, CustomerId, Status, OdometerInKm, FuelLevel, PromisedAt, ApprovedEstimateVersion, Version)`; the number from `NextNumber` per branch and year; the vehicle by VIN or chassis (`domains/automotive/vehicle-history.md`), and the check-in odometer recorded there as a reading.
- Statuses: `Estimate → Approved → InProgress ⇄ WaitingParts | WaitingCustomer → QualityCheck → Ready → Invoiced → Delivered`, plus `Cancelled`; every move is a guarded update (`backend/workflows/state-machines.md`); a `PATCH` with `Status` → `400 FIELD_NOT_EDITABLE`.
- Labour lines store `OperationCode`, `BilledMinutes` (integer, flat-rate), `RatePerHourMinor` snapshotted from the branch rate table, `AmountMinor = round_half_up(BilledMinutes × Rate / 60)`; actual clocked minutes are stored apart and never change the bill.
- Part lines store `ProductId`, `ApprovedQty`, `IssuedQty`, `ReturnedQty`, `UnitPriceMinor` snapshotted at estimate approval. A part reaches the job only by an issue: `MoveStock` with `Reason = 'Consumption'`, `ReferenceType = 'JobPartIssue'` and a unique issue id; unused parts come back with `Reason = 'Return'`, `ReferenceType = 'JobPartReturn'` (`domains/inventory/stock-ledger.md`). With valuation on, the valued helpers of `domains/inventory/inventory-valuation.md` are used instead.
- Issuing so that issued minus returned would exceed the approved quantity → `409 PART_NOT_APPROVED`; the advisor raises a new estimate version first.
- The invoice bills `IssuedQty − ReturnedQty`, never `ApprovedQty`; a part never issued is never billed.
- Every query filters `TenantId` and the user's allowed branches (`backend/auth/scoped-access.md`); a job card of another branch or tenant → `404`.

### Standard — adds

- Estimates are versions `JobEstimates(JobCardId, VersionNo, TotalMinor, Lines, ApprovedAt, ApprovedVia, ApprovedByName)`; the customer approves a specific version by signature, OTP or a WhatsApp link (`backend/auth/otp.md`); approving an older version → `409 SUBJECT_CHANGED` with the current one. Phone approvals record who called and when.
- Extra work found during repair: the job moves to `WaitingCustomer`, a new estimate version adds lines, and work or issues for them wait for its approval. Declined lines stay on the card as `Declined` (a record that the customer refused, e.g. worn brakes).
- Each line has a `PayerType`: `Customer`, `Insurer` (`domains/automotive/insurance-repair-claims.md`), `Warranty` (manufacturer or dealer) or `Internal` (comeback); one card can mix them, and each payer gets its own invoice.
- Technician clocking: `LabourClock(TechnicianId, LabourLineId, StartedAt, EndedAt)` with a partial unique index on open clocks per technician; clocking onto a second job → `409 TECHNICIAN_BUSY`.
- `Delivered` precondition: every customer-payer invoice of the card is paid or has an approved credit, and no issued part is unaccounted for → else `409 PRECONDITION_FAILED { Unpaid, OpenParts }`. The gate pass is printed only after it.
- Cancel is allowed before `Invoiced` only when issued minus returned is zero for every part → else `409 PARTS_NOT_RETURNED`.
- Comeback: a new job on the same vehicle with the same operation code within the workshop's warranty days or km is flagged; its labour defaults to `Internal`.
- Invoices carry VAT from the dated rate row the accountant confirmed (`domains/billing/vat-egypt.md`) and go to the e-invoice or e-receipt flow (`domains/accounting/e-invoice-egypt.md`, `domains/accounting/e-receipt-egypt.md`).

### Advanced — adds

- Flat-rate times per operation and model from a catalogue; manufacturer warranty claims exported with operation codes and parts.
- Technician efficiency (billed vs clocked minutes) feeds bonuses (`domains/hr/bonuses-commissions.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Labour 90 flat-rate minutes at 450.00 per hour | 675.00 (`90 × 45000 / 60 = 67500`); the 140 minutes actually clocked do not change it |
| Store has 1 unit, the job needs 2 | `409 OUT_OF_STOCK`; nothing issued; the job can go to `WaitingParts` |
| Technician asks for a third brake pad set when 2 were approved (issued minus returned already 2) | `409 PART_NOT_APPROVED` until a new estimate version is approved; after 1 is returned, 1 more may be issued |
| Customer approves estimate version 2 from an old WhatsApp link after version 3 was made | `409 SUBJECT_CHANGED`; version 3 shown |
| Cashier tries to release a car with an unpaid customer invoice | `409 PRECONDITION_FAILED { Unpaid }`; no gate pass |
| Job cancelled after a part was issued and not returned | `409 PARTS_NOT_RETURNED`; return it first (a stock movement back) |
| Check-in odometer lower than the last reading for this VIN | The reading is stored with a rollback flag; the job continues |
| User of branch A opens a job card of branch B | `404 JOB_CARD_NOT_FOUND` |
| Data at 100×: 300 open jobs per branch, 40 branches, a live bay board | Partial index `(TenantId, BranchId, Status) WHERE "Status" NOT IN ('Delivered','Cancelled')`; the board reads open cards only; changes pushed through `backend/api/realtime-sse.md` |
| Twice / parallel: "issue part" double-clicked or retried | `JobPartIssues` primary key on the issue id: the second call inserts nothing, moves no stock and answers `Replayed`; the same id with another quantity → `422 IDEMPOTENCY_KEY_REUSED` |
| Twice / parallel: two advisors edit the same job card | `Version` check: the second save gets `409 EDIT_CONFLICT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const LabourAmount = (BilledMinutes: number, RatePerHourMinor: bigint) => {
  if (!Number.isInteger(BilledMinutes) || BilledMinutes < 1 || BilledMinutes > 6_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "BilledMinutes", Code: "out_of_range" }])
  return (BigInt(BilledMinutes) * RatePerHourMinor + 30n) / 60n
}

export async function IssuePart(Ctx: { TenantId: string; BranchId: string; UserId: string }, JobCardId: string, PartLineId: string, Quantity: number, IssueId: string) {
  if (!Number.isInteger(Quantity) || Quantity < 1 || Quantity > 1_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range" }])
  return Db.transaction(async (Tx) => {
    const [Job] = await Tx.select({ Status: JobCards.Status }).from(JobCards)
      .where(and(eq(JobCards.TenantId, Ctx.TenantId), eq(JobCards.BranchId, Ctx.BranchId), eq(JobCards.Id, JobCardId))).for("update")
    if (!Job) throw new AppError("JOB_CARD_NOT_FOUND", 404)
    if (!["Approved", "InProgress", "WaitingParts"].includes(Job.Status)) throw new AppError("INVALID_TRANSITION", 409, { Current: Job.Status })
    const Fresh = await Tx.insert(JobPartIssues).values({ Id: IssueId, TenantId: Ctx.TenantId, JobCardId, PartLineId, Quantity, IssuedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: JobPartIssues.Id })
    if (!Fresh.length) {
      const [Prior] = await Tx.select({ PartLineId: JobPartIssues.PartLineId, Quantity: JobPartIssues.Quantity }).from(JobPartIssues)
        .where(and(eq(JobPartIssues.TenantId, Ctx.TenantId), eq(JobPartIssues.JobCardId, JobCardId), eq(JobPartIssues.Id, IssueId)))
      if (!Prior || Prior.PartLineId !== PartLineId || Prior.Quantity !== Quantity) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
      return { Replayed: true }
    }
    const [Line] = await Tx.update(JobPartLines).set({ IssuedQty: sql`${JobPartLines.IssuedQty} + ${Quantity}` })
      .where(and(eq(JobPartLines.TenantId, Ctx.TenantId), eq(JobPartLines.JobCardId, JobCardId), eq(JobPartLines.Id, PartLineId),
        eq(JobPartLines.Status, "Approved"), sql`${JobPartLines.IssuedQty} - ${JobPartLines.ReturnedQty} + ${Quantity} <= ${JobPartLines.ApprovedQty}`))
      .returning({ ProductId: JobPartLines.ProductId })
    if (!Line) throw new AppError("PART_NOT_APPROVED", 409)
    await MoveStock(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, ProductId: Line.ProductId, Delta: -Quantity, Reason: "Consumption", ReferenceType: "JobPartIssue", ReferenceId: IssueId, UserId: Ctx.UserId })
    return { Replayed: false }
  })
}
```

`IssueId` is the client's idempotency key (a UUID validated at the edge); a replay that reuses it for another line, quantity, job or tenant is `422 IDEMPOTENCY_KEY_REUSED` (`backend/reliability/idempotency.md`). The approved-quantity guard nets out returns, so a part returned and re-issued still fits. `MoveStock` throws `OUT_OF_STOCK`, which rolls back the issue row and the line update together. `BranchId` comes from the session, never the body.

Other stacks: any ORM with a conditional update and affected-row count; the stock ledger stays the only path for quantities.

## Verify

- [ ] `[M]` Issuing then returning a part leaves `StockLevels` equal to the start and two movements on the ledger.
- [ ] `[M]` An issue beyond the approved quantity returns 409 and moves no stock.
- [ ] `[M]` A replayed issue id moves stock once.
- [ ] `[S]` Approving a superseded estimate version returns 409.
- [ ] `[S]` `Delivered` is refused while a customer invoice is unpaid.
- [ ] `[A]` Billed and clocked minutes per technician reconcile with the labour lines.

## Pitfalls

- **Decrementing stock at estimate time** → stock disappears for jobs the customer refuses → issue at the store counter, return if unused.
- **Billing approved quantities** → customers billed for parts never fitted → bill issued minus returned.
- **Extra work done on a verbal "go ahead" with no version** → disputes at the cash desk → new estimate version approved and recorded.
- **Releasing the car from the status dropdown** → unpaid cars leave → `Delivered` with its payment precondition.

## Related

`domains/inventory/stock-ledger.md` · `domains/automotive/vehicle-history.md` · `domains/automotive/insurance-repair-claims.md` · `domains/automotive/parts-compatibility.md` · `backend/workflows/state-machines.md` · `domains/billing/vat-egypt.md`
