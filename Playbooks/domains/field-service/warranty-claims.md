# Warranty coverage and manufacturer claims

- **Situation:** a service company or authorised service centre (مركز خدمة معتمد / توكيل) deciding whether a call is free: manufacturer warranty from installation or purchase date, our own workmanship warranty on a past repair ("نفس العطل رجع"), damage the warranty excludes (voltage, misuse, broken plastic), proof of purchase, then claiming labour and parts back from the brand, returning the faulty part, claims approved partly or rejected, the brand's monthly payment.
- **Skip when:** a retailer handling warranty returns of serial-numbered units over the counter (`domains/inventory/serial-numbers-warranty.md`); the maintenance contract decides coverage (`domains/field-service/service-contracts-amc.md`); car repairs paid by insurers (`domains/automotive/insurance-repair-claims.md`).
- **Decision:** coverage is decided once when the work order is created, in a fixed order (our workmanship warranty on the same asset and fault, then the manufacturer warranty on the asset's stored `WarrantyEndsOn`, then a contract, else chargeable), using local dates, and stored on the work order; a technician's finding of an exclusion changes it only with photos, a reason and the customer's acknowledgement in the report. A claim to the brand is one `ManufacturerClaims` row per `(Brand, WorkOrderId)` at the brand's dated labour and parts rates, submitted by a guarded transition that checks the brand's deadline and the returned faulty part; approvals, partial approvals and payments are stored amounts, never edits of the claim. Windows, rates, deadlines and codes are the owner's and the brand's when stated and defaults otherwise; legal warranty terms are confirmed with the owner's lawyer; stored coverage, guarded transitions and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Warranty end date on each asset, coverage chosen by staff with a reason |
| Standard | Automatic coverage order, workmanship warranty, exclusions with evidence, claims to brands |
| Advanced | Several brands with their own portals and rate tables, defective-part logistics, payment matching |

## Rules

### Minimum — always, never cut

- Each asset stores `Brand`, `Serial`, `InstalledOn` and `WarrantyEndsOn` (computed once from the brand's months and the proof date, month-end clamped, `domains/inventory/serial-numbers-warranty.md`), with the proof (invoice photo, serial plate photo) as uploaded files.
- Coverage on the work order is one of `Workmanship`, `Warranty`, `Contract`, `ContractOverLimit`, `Chargeable`, decided for the reported local date (`Africa/Cairo`), inclusive of the end date.
- A change of coverage after creation needs the `WorkOrders.ChangeCoverage` permission, a reason, and for exclusions at least one photo; it writes an audit row (`backend/data/audit-log.md`).
- Every asset, work order and claim lookup filters by `TenantId`; another tenant's id → `404`.
- The legal minimum warranty and repair periods under Egyptian consumer protection rules are dated configuration rows confirmed with the owner's lawyer, never constants in code.

### Standard — adds

- Workmanship warranty (default 90 days): a completed work order of ours on the same asset with the same fault code within the window makes the new one `Workmanship`, free, linked to the original and counted as a callback against its technician.
- Exclusions (voltage damage, misuse, physical damage, non-original parts) are codes; the technician records the code, photos and the customer's acknowledgement in the service report (`domains/field-service/service-reports-signature.md`), which turns the work into `Chargeable` with a fresh estimate.
- Claims: `ManufacturerClaims (Brand, WorkOrderId, Status, ClaimedMinor, ApprovedMinor, PaidMinor, SubmitBy, Version)` unique `(TenantId, Brand, WorkOrderId)`; status `Draft → Submitted → Approved | PartiallyApproved | Rejected → Paid`; labour from the brand's dated job-code rates, parts at the brand's price list on the completion date.
- Submission is `UPDATE … WHERE "Status" = 'Draft' AND "SubmitBy" >= today AND <every replaced part has a received DefectiveReturns row>`; refusals answer `409 CLAIM_DEADLINE_PASSED`, `409 DEFECTIVE_PART_NOT_RETURNED`, `409 INVALID_TRANSITION` or `409 EDIT_CONFLICT`.
- The brand's decision stores `ApprovedMinor`; the difference to `ClaimedMinor` is written off to a named expense or, when the brand rejects for an exclusion the customer acknowledged, invoiced to the customer.
- Brand payments arrive as statements; each line is matched to a claim and raises `PaidMinor` by a guarded update never above `ApprovedMinor` (`domains/fintech/reconciliation.md`).
- A brand portal or API submission is an Outbox job after commit with the claim id as the idempotency key (`backend/reliability/outbound-calls.md`).

### Advanced — adds

- Replacement rules (dead on arrival, the same fault repaired 3 times) are brand rows that turn the claim into a replacement request.
- Callback rate per technician and per fault code is a monthly report from stored links.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Installed 2025-05-10 with a 24-month warranty, reported 2027-05-10 Cairo time | `WarrantyEndsOn` 2027-05-10, covered; reported 2027-05-11 → next rule |
| Same leak on the same AC 40 days after our repair | `Workmanship`, free, linked to the first work order, callback counted |
| Technician finds a burnt board from a voltage spike on a warranty unit | Exclusion code, photos and customer acknowledgement → `Chargeable` with an estimate; without photos the change is refused |
| Customer has no invoice, serial plate shows production 3 years ago | Staff cannot set `Warranty` without proof; the brand's rule (production date + months) applies only if the owner configured it |
| Claim submitted on day 31 of a 30-day brand deadline | `409 CLAIM_DEADLINE_PASSED`; a manager may extend `SubmitBy` with a reason when the brand agrees |
| Faulty compressor still in the technician's van | `409 DEFECTIVE_PART_NOT_RETURNED` until the quarantine receipt exists |
| Brand approves 1,800 of 2,300 EGP | `PartiallyApproved`, 500 EGP written off or billed per the rule; the claim row keeps both amounts |
| A second claim for the same work order and brand | Unique key → `409 CLAIM_EXISTS`; the existing claim is returned |
| Another tenant's claim id or asset id | `404 CLAIM_NOT_FOUND` / `404 ASSET_NOT_FOUND` |
| Data at 100×: 300k assets, 15k claims a month, brand statement of 8,000 lines | Coverage uses the asset's primary key and index `WorkOrders (TenantId, AssetId, FaultCode, CompletedAt)`; statement lines are matched in batches by `(Brand, WorkOrderId)` with `inArray` |
| Twice / parallel: two clerks press "submit" on the same claim | Guarded update with `Version`: one submits, the other gets `409 EDIT_CONFLICT`; the portal job is keyed by claim id |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DecideWarranty(Tx: TTx, TenantId: string, AssetId: string, FaultCode: string, Day: string, Zone: string, WorkmanshipDays: number) {
  const [Asset] = await Tx.select({ WarrantyEndsOn: Assets.WarrantyEndsOn }).from(Assets).where(and(eq(Assets.TenantId, TenantId), eq(Assets.Id, AssetId)))
  if (!Asset) throw new AppError("ASSET_NOT_FOUND", 404)
  const [Earlier] = await Tx.select({ Id: WorkOrders.Id }).from(WorkOrders)
    .where(and(eq(WorkOrders.TenantId, TenantId), eq(WorkOrders.AssetId, AssetId), eq(WorkOrders.FaultCode, FaultCode), inArray(WorkOrders.Status, ["Completed", "Closed"]),
      sql`(${WorkOrders.CompletedAt} AT TIME ZONE ${Zone})::date >= ${Day}::date - ${WorkmanshipDays}::int`))
    .orderBy(desc(WorkOrders.CompletedAt)).limit(1)
  if (Earlier) return { Coverage: "Workmanship", LinkedWorkOrderId: Earlier.Id }
  if (Asset.WarrantyEndsOn && Asset.WarrantyEndsOn >= Day) return { Coverage: "Warranty", LinkedWorkOrderId: null }
  return null
}

export async function SubmitClaim(TenantId: string, ClaimId: string, Version: number, Today: string) {
  return db.transaction(async (Tx) => {
    const Pending = Tx.select({ X: sql`1` }).from(DefectiveReturns)
      .where(and(eq(DefectiveReturns.TenantId, TenantId), eq(DefectiveReturns.WorkOrderId, ManufacturerClaims.WorkOrderId), isNull(DefectiveReturns.ReceivedAt)))
    const [C] = await Tx.update(ManufacturerClaims).set({ Status: "Submitted", SubmittedAt: sql`now()`, Version: sql`${ManufacturerClaims.Version} + 1` })
      .where(and(eq(ManufacturerClaims.TenantId, TenantId), eq(ManufacturerClaims.Id, ClaimId), eq(ManufacturerClaims.Version, Version),
        eq(ManufacturerClaims.Status, "Draft"), gte(ManufacturerClaims.SubmitBy, Today), notExists(Pending)))
      .returning()
    if (C) {
      await Enqueue(Tx, TenantId, "Claims.SubmitToBrand", { ClaimId }, `claim-submit:${ClaimId}`)
      return C
    }
    const [Now] = await Tx.select().from(ManufacturerClaims).where(and(eq(ManufacturerClaims.TenantId, TenantId), eq(ManufacturerClaims.Id, ClaimId)))
    if (!Now) throw new AppError("CLAIM_NOT_FOUND", 404)
    if (Now.Version !== Version) throw new AppError("EDIT_CONFLICT", 409, { Current: Now })
    if (Now.Status !== "Draft") throw new AppError("INVALID_TRANSITION", 409)
    if (Now.SubmitBy < Today) throw new AppError("CLAIM_DEADLINE_PASSED", 409)
    throw new AppError("DEFECTIVE_PART_NOT_RETURNED", 409)
  })
}
```

`DecideWarranty` returns `null` when neither warranty applies, and the caller then tries the contract (`ResolveCoverage` in `domains/field-service/service-contracts-amc.md`) and finally `Chargeable`. The workmanship window counts local dates, so a DST change never shifts it by an hour. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16: a repeat fault 40 days after completion gave `Workmanship`; a claim with an unreturned part gave `DEFECTIVE_PART_NOT_RETURNED`, then submitted once the receipt was recorded.

Other stacks: the same ordered decision stored on the work order; the claim transition is a conditional update with `NOT EXISTS` in any SQL database.

## Verify

- [ ] `[M]` Coverage stored on a work order does not change when the asset's warranty date is edited later.
- [ ] `[M]` A claim cannot be submitted twice, even in parallel.
- [ ] `[S]` The warranty end date is covered and the next day is not, at 23:30 Cairo time.
- [ ] `[S]` A repeat fault inside 90 days is free and linked; after 90 days it is not.
- [ ] `[A]` A brand statement imported twice raises `PaidMinor` once per claim.

## Pitfalls

- **Coverage decided at invoicing** → the customer is told "free" and billed later → decide and store at creation.
- **Warranty end compared as a UTC timestamp** → last-day calls refused at night → local dates.
- **Claims submitted without the faulty part** → brand rejects them months later → part receipt in the submit guard.
- **Overwriting the claimed amount with the approved one** → write-offs disappear from reports → keep both.

## Related

`domains/inventory/serial-numbers-warranty.md` · `domains/field-service/service-contracts-amc.md` · `domains/field-service/van-stock-parts.md` · `domains/field-service/service-reports-signature.md` · `domains/fintech/reconciliation.md` · `backend/reliability/outbound-calls.md`
