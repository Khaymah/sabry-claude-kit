# Facility work orders

- **Situation:** facility management of compounds and buildings (ادارة المرافق): asset register (elevators, pumps, generators, chillers, fire systems), planned preventive maintenance (صيانة وقائية) by calendar or running hours, corrective work orders (امر شغل) from residents' tickets or inspections, checklists and readings, spare parts from the FM store, labour and vendor maintenance contracts, statutory inspections with certificates that expire; "الصيانة الوقائية للاسانسير اتنست", "اتعمل امرين شغل لنفس الصيانة".
- **Skip when:** only residents' tickets with technicians and no assets, schedules or parts (`domains/real-estate/maintenance-requests.md` covers that alone); maintenance of construction equipment by running hours starts from `domains/construction/equipment-hours.md`.
- **Decision:** every planned maintenance is a plan on an asset that a job turns into work orders unique per plan and due date, with at most one open work order per plan; the next due date is anchored to the plan's calendar for fixed and statutory schedules and to the completion date otherwise, and a work order closes only through a guarded transition that requires its snapshotted checklist's mandatory items and readings; parts move through the stock ledger and labour and vendor costs are rows on the work order. Intervals, anchors, lead days and codes the owner or the vendor contract states win over these defaults; the uniqueness, guarded transitions and the tenant and vendor scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Asset list and work orders typed by the FM team |
| Standard | Preventive plans with generated work orders, checklists, parts, labour, vendor contracts, statutory certificates |
| Advanced | Meter-based plans from BMS or telematics, many compounds, vendor SLA penalties, capital replacement planning |

## Rules

### Minimum — always, never cut

- `FacilityAssets (TenantId, CompoundId, LocationId, Code, Category, SerialNo, InstalledOn, WarrantyUntil, Status, ParentAssetId)`, unique `(TenantId, Code)`; `Status` in `Active`, `OutOfService`, `Retired`.
- `WorkOrders (TenantId, Number, AssetId, LocationId, Kind, PlanId, DueDate date, SourceTicketId, Status, AssignedTo, VendorId, Version)`; `Kind` in `Preventive`, `Corrective`, `Inspection`, `Statutory`; `Status` `Planned → Assigned → InProgress → (OnHold) → Completed → Verified → Closed`, plus `Cancelled`, `Skipped`. Moves are guarded `UPDATE … WHERE "Status" = <expected>`; an illegal move is `409 WORK_ORDER_STATE_CONFLICT`.
- Work order numbers come from `NextNumber` (`backend/data/ids-and-numbers.md`), taken when the work order is created by hand or assigned (generated rows carry none until then); every query filters `TenantId`, and a vendor's technicians see only work orders assigned to their vendor.
- A corrective work order created from a resident ticket links `SourceTicketId`; the ticket is resolved when the work order is completed, not before (`domains/real-estate/maintenance-requests.md`).

### Standard — adds

- `PmPlans (TenantId, AssetId, ChecklistTemplateId, Trigger, IntervalMonths, IntervalDays, IntervalMeterTenths, Anchor, StartDate, NextDueDate, NextDueMeterTenths, LeadDays, IsStatutory, IsActive)`; `Trigger` `Calendar` or `Meter`; a calendar plan sets exactly one of `IntervalMonths` (monthly, quarterly, yearly) or `IntervalDays`; `Anchor` `Fixed` or `FromCompletion`. Statutory plans are always `Fixed`.
- A daily job (Cairo day) generates work orders for plans due within `LeadDays` with unique `(TenantId, PlanId, DueDate)` and a partial unique index on `(TenantId, PlanId) WHERE "Status" NOT IN ('Closed','Cancelled','Skipped')`, so one plan never has two open work orders; one `INSERT … SELECT … ON CONFLICT DO NOTHING` per page of plans.
- `Fixed` next due = `StartDate` + N × interval (month ends clamped, never chained from a clamped date); `FromCompletion` next due = completion date + interval, set in the completion transaction.
- An occurrence that comes due while the previous work order is still open is recorded as `Skipped` with the reason "previous open", so compliance reports show the gap instead of hiding it.
- The checklist template version is snapshotted onto the work order's checklist rows when it starts (`backend/workflows/checklists-tasks.md`); `Completed` requires every mandatory item answered and every required reading entered, else `409 CHECKLIST_INCOMPLETE`; a failed item can spawn a linked corrective work order.
- Parts are issued from and returned to the FM store through the stock ledger with the work order as reference (`domains/inventory/stock-ledger.md`); labour is minutes × the technician's dated cost rate; vendor visits and invoices are lines on the work order. The total posts to the compound's cost centre; chargeable parts go to the payer through the ticket's cost lines.
- Vendor maintenance contracts (`VendorContracts (VendorId, AssetCategory, IncludedVisitsPerYear, CallOutRateMinor, ValidFrom, ValidTo)`): visits within the included count cost nothing extra; the rest are chargeable call-outs counted under a lock on the contract row.
- Statutory certificates (elevator, fire system, civil-defence) are attachments with an expiry date; a work order is generated before expiry by the plan's lead days, and an expired certificate sets the asset `OutOfService` until the inspection passes, if the owner's policy says so.

### Advanced — adds

- Meter readings from BMS or telematics drive `Meter` plans: when the reading passes `NextDueMeterTenths`, one work order is generated, however far it passed.
- Vendor SLA penalties are computed from stored response and completion times per contract (`backend/workflows/sla-timers.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Monthly `Fixed` plan starting Jan 31 | Due Feb 28 (or 29), Mar 31, Apr 30: anchored to day 31 and clamped |
| `FromCompletion` 90-day plan completed 10 days late on Apr 20 | Next due Jul 19 |
| Generation job runs twice the same day | Unique `(TenantId, PlanId, DueDate)`: one work order |
| Previous quarter's work order still open when the next is due | No second open work order; the occurrence is `Skipped` with reason "previous open" |
| 250-hour plan, reading jumps from 1,240 h to 1,600 h | One work order, not two; next due 1,850 h after completion at 1,600 h |
| Technician completes without the mandatory pressure reading | `409 CHECKLIST_INCOMPLETE` |
| 3 filters issued, 1 returned | Work order cost includes 2 at their issue cost |
| Fifth call-out on a contract with 4 included visits | Chargeable at the contract's call-out rate |
| Technician of vendor A opens vendor B's work order | `404 WORK_ORDER_NOT_FOUND` |
| Interval of 0, over 3,660 days or 120 months, or a reading below the last one | `400 VALIDATION_FAILED`; a lower reading needs a meter-replacement record |
| Data at 100×: 20,000 assets, 150,000 work orders a year | Generation pages plans by id; open-work-order dashboard on partial index `("TenantId", "DueDate") WHERE "Status" NOT IN ('Closed','Cancelled','Skipped')` |
| Twice / parallel: two technicians press "start" on the same work order | Guarded `UPDATE … WHERE "Status" = 'Assigned'`: one starts, the other gets `409 WORK_ORDER_STATE_CONFLICT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GeneratePreventive(Tx: TTx, TenantId: string, Today: string, AfterPlanId: string | null) {
  const R = await Tx.execute<{ LastPlanId: string | null; Created: string }>(sql`
    WITH "Page" AS (
      SELECT P."Id", P."TenantId", P."AssetId", P."IsStatutory", P."NextDueDate", P."LeadDays" FROM "PmPlans" P
      WHERE P."TenantId" = ${TenantId} AND P."IsActive" AND P."Trigger" = 'Calendar' AND (${AfterPlanId}::uuid IS NULL OR P."Id" > ${AfterPlanId}::uuid)
      ORDER BY P."Id" LIMIT 1000
    ), "Ins" AS (
      INSERT INTO "WorkOrders" ("TenantId", "AssetId", "Kind", "PlanId", "DueDate", "Status", "Version")
      SELECT "TenantId", "AssetId", CASE WHEN "IsStatutory" THEN 'Statutory' ELSE 'Preventive' END, "Id", "NextDueDate", 'Planned', 1
      FROM "Page" WHERE "NextDueDate" <= ${Today}::date + "LeadDays"
      ON CONFLICT DO NOTHING
      RETURNING "Id"
    )
    SELECT (SELECT "Id" FROM "Page" ORDER BY "Id" DESC LIMIT 1) AS "LastPlanId", (SELECT count(*) FROM "Ins") AS "Created"`)
  return R.rows[0]
}

export async function CompleteWorkOrder(Tx: TTx, TenantId: string, WorkOrderId: string, CompletedOn: string) {
  const [Wo] = await Tx.select({ Status: WorkOrders.Status, PlanId: WorkOrders.PlanId }).from(WorkOrders)
    .where(and(eq(WorkOrders.TenantId, TenantId), eq(WorkOrders.Id, WorkOrderId))).for("update")
  if (!Wo) throw new AppError("WORK_ORDER_NOT_FOUND", 404)
  if (Wo.Status !== "InProgress") throw new AppError("WORK_ORDER_STATE_CONFLICT", 409)
  const Missing = await Tx.execute(sql`
    SELECT 1 FROM "WorkOrderChecklistItems"
    WHERE "TenantId" = ${TenantId} AND "WorkOrderId" = ${WorkOrderId} AND "IsMandatory" AND "Answer" IS NULL LIMIT 1`)
  if (Missing.rows.length > 0) throw new AppError("CHECKLIST_INCOMPLETE", 409)
  await Tx.update(WorkOrders).set({ Status: "Completed", CompletedOn, Version: sql`${WorkOrders.Version} + 1` })
    .where(and(eq(WorkOrders.TenantId, TenantId), eq(WorkOrders.Id, WorkOrderId)))
  if (Wo.PlanId) await AdvancePlan(Tx, TenantId, Wo.PlanId, CompletedOn)
}
```

`ON CONFLICT DO NOTHING` without a target covers both the `(PlanId, DueDate)` key and the one-open-per-plan partial index. The caller pages with `LastPlanId` (the last plan scanned, not the last inserted, so a page of conflicts still advances) until it is null. The job that marks `Skipped` occurrences and advances `Fixed` plans runs in the same transaction, page by page. Checklist answers are saved only while the work order is `InProgress`, under the same row lock on the work order, so no answer can be cleared between the check and the completion. `AdvancePlan` computes the next due date from the anchor rule.

## Verify

- [ ] `[M]` A work order cannot move from `Planned` straight to `Closed`.
- [ ] `[S]` The generation job run twice, or with a previous work order open, never leaves two open work orders on one plan.
- [ ] `[S]` A `Fixed` monthly plan from Jan 31 lands on each month's last day without drifting to the 28th.
- [ ] `[S]` Completion without mandatory answers is refused.
- [ ] `[A]` A meter jump past two intervals creates one work order.

## Pitfalls

- **Next due chained from the previous due date** → Jan 31 drifts to the 28th forever → anchor to the plan start.
- **Closing the resident's ticket when the work order is created** → residents told it is fixed before anyone came → close on completion.
- **Parts cost typed on the work order** → stock and cost never agree → issues through the stock ledger.

## Related

`domains/real-estate/maintenance-requests.md` · `backend/workflows/checklists-tasks.md` · `backend/workflows/sla-timers.md` · `domains/inventory/stock-ledger.md` · `domains/accounting/cost-centres.md` · `backend/data/ids-and-numbers.md`