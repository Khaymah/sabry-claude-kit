# Lab sample tracking

- **Situation:** the path of each tube (العينة) from the patient to the result: barcode labels printed at collection (سحب العينة), the phlebotomist confirming the patient's identity, tubes sent from branches to the central lab, receiving and scanning at the lab, rejected samples (hemolyzed, clotted, unlabelled, too old), "please come back for another sample" (اعادة سحب), splitting a tube into aliquots, sending a test to an outside reference lab, "where is this sample now?".
- **Skip when:** the clinic sends patients to an outside lab and only stores the PDF result; a full LIS owns specimens and we only receive results (`domains/healthcare/lab-results.md` Advanced import).
- **Decision:** each container is its own `Specimens` row with a unique barcode printed at collection, and every hand-off (collected, sent, received, rejected, aliquoted, sent out, stored, discarded) is an append-only `SpecimenEvents` row with who, when and where; status moves are conditional updates, a test's results can be entered only when its specimen is `Received` (or a child aliquot is), and a specimen past its stability limit or failing identity checks is rejected with a reason and a recollection request, never relabelled or "fixed". Stability limits, rejection criteria and identity rules are the lab director's tables, never invented; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One lab, labels at collection, receive scan, rejection with reason |
| Standard | Branch collection points and a central lab, transit batches, stability limits, recollection, aliquots |
| Advanced | Reference-lab send-outs with manifests, storage racks and retention, analyzer sample-id handshake |

## Rules

### Minimum — always, never cut

- `Specimens(Id, TenantId, CollectBranchId, LabBranchId, LabOrderId, PatientId, Barcode, SpecimenType, ContainerType, ParentSpecimenId null, Status: Labelled | Collected | InTransit | Received | Rejected | Aliquoted | SentOut | Stored | Discarded, CollectedAt, CollectedBy, IdentityCheckedBy, RejectReason null)`, unique `(TenantId, Barcode)`.
- Barcodes are the order's accession number (`NextNumber(Tx, TenantId, "LabAccession", Year)`, `backend/data/ids-and-numbers.md`) plus a container suffix (`2026004512-02`); never a patient id, phone or name in the barcode or any URL. The printed label carries what the lab director requires for identification; that paper is not an API surface.
- Collection records two patient identifiers confirmed by the collector (`IdentityCheckedBy`, method) and `CollectedAt`; a tube cannot be `Collected` without them → `409 IDENTITY_NOT_CONFIRMED`.
- A mislabelled or unlabelled tube is `Rejected` with the reason; its label is never edited and no tube is re-assigned to another patient.
- Specimen data is clinical: every query, UPDATE and DELETE filters by `TenantId` and the user's branches (collection or lab branch); a barcode or id outside them → `404 SPECIMEN_NOT_FOUND`. Barcode input `^[0-9A-Z-]{6,24}$`; reject reason from the director's list plus free text ≤ 300 chars.

### Standard — adds

- Every status change inserts a `SpecimenEvents(SpecimenId, Event, At, By, BranchId, Details)` row in the same transaction; the "where is it" view is the latest event.
- Transit: branch tubes are packed into a `TransitBatches` row (courier, sealed at, box temperature if recorded); the lab receives the batch and scans each tube; tubes sent but not received within the director's limit raise one alert per batch (`DedupeKey`).
- Stability: `SpecimenStability(TenantId, SpecimenType, Storage, AnalyteGroup, MaxMinutes)`; at receipt the limit is the smallest over the specimen's tests; older than the limit → `Rejected` with reason `Unstable`, and a `Recollections(LabOrderId, SpecimenId, Reason, Status)` request is created and the patient contacted by staff (message without test names, `domains/messaging/notifications.md`).
- Results entry checks the specimen: test whose specimen is not `Received` → `409 SPECIMEN_NOT_RECEIVED`; rejected → `409 SPECIMEN_REJECTED` (`domains/healthcare/lab-results.md`).
- Aliquots are child specimens with their own barcodes and `ParentSpecimenId`; the parent becomes `Aliquoted`; tests move to the child they are run on.
- Billing is unaffected by rejection: the recollection reuses the order; the patient is not charged twice.

### Advanced — adds

- Send-outs: a manifest per reference lab lists barcodes; the external accession is stored; results come back through the import path and are matched by our barcode, never by name.
- Storage: rack and position per stored specimen, retention days per type; a job lists specimens due for discard, and discard is an event.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Lab technician scans a tube already `Received` | Returns the specimen with `AlreadyReceived: true`; no second event |
| Potassium tube collected 07:00, received 13:30, limit 240 minutes for that group | Marked `Rejected` (`Unstable`), recollection created; the response shows the rejection; no result can be entered for it |
| Tube arrives with a label whose name does not match the order | Rejected `Mislabelled`; recollection; the label is not edited |
| Collector skips the identity confirmation | `409 IDENTITY_NOT_CONFIRMED`; status stays `Labelled` |
| Result entered for a test whose tube is still `InTransit` | `409 SPECIMEN_NOT_RECEIVED` |
| One serum tube split into two aliquots, one sent out | Two child specimens with their own barcodes; parent `Aliquoted`; the sent-out child `SentOut` with the reference lab's accession |
| Transit batch sealed at 09:00, not received by 15:00 (limit 4 h) | One alert to the lab supervisor for the batch; a rerun of the job sends no second alert |
| Staff of tenant A scan a barcode that exists only in tenant B | `404 SPECIMEN_NOT_FOUND`; barcodes are unique per tenant, the lookup carries `TenantId` |
| Data at 100×: central lab receiving 15,000 tubes a day from 60 branches, 120,000 events a day | Receive is a primary-key lookup on `(TenantId, Barcode)` and two inserts; events partitioned by month; "where is it" reads the latest event by `(SpecimenId, At DESC)` |
| Twice / parallel: two technicians scan the same tube at once | The row lock serialises them; the first receives it, the second gets `AlreadyReceived: true` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReceiveSpecimen(Ctx: TCtx, Barcode: string) {
  const Code = Barcode.trim().toUpperCase()
  if (!/^[0-9A-Z-]{6,24}$/.test(Code)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Barcode", Code: "pattern" }])
  return db.transaction(async (Tx) => {
    const [S] = await Tx.select({ Id: Specimens.Id, Status: Specimens.Status, CollectedAt: Specimens.CollectedAt, LabOrderId: Specimens.LabOrderId }).from(Specimens)
      .where(and(eq(Specimens.TenantId, Ctx.TenantId), inArray(Specimens.LabBranchId, Ctx.BranchIds), eq(Specimens.Barcode, Code))).for("update")
    if (!S) throw new AppError("SPECIMEN_NOT_FOUND", 404)
    if (S.Status === "Received") return { SpecimenId: S.Id, Status: "Received", AlreadyReceived: true }
    if (S.Status !== "Collected" && S.Status !== "InTransit") throw new AppError("SPECIMEN_STATE", 409, { Status: S.Status })
    if (!S.CollectedAt) throw new AppError("SPECIMEN_STATE", 409, { Status: S.Status })
    const LimitMinutes = await StabilityLimitMinutes(Tx, Ctx.TenantId, S.Id)
    const Unstable = LimitMinutes !== null && Date.now() - S.CollectedAt.getTime() > LimitMinutes * 60_000
    const Next = Unstable ? "Rejected" : "Received"
    await Tx.update(Specimens).set({ Status: Next, ReceivedAt: sql`now()`, ReceivedBy: Ctx.UserId, RejectReason: Unstable ? "Unstable" : null })
      .where(and(eq(Specimens.TenantId, Ctx.TenantId), eq(Specimens.Id, S.Id)))
    await Tx.insert(SpecimenEvents).values({ TenantId: Ctx.TenantId, SpecimenId: S.Id, Event: Next, By: Ctx.UserId, BranchId: Ctx.BranchId, Details: Unstable ? { LimitMinutes } : {} })
    if (Unstable) {
      await Tx.insert(Recollections).values({ TenantId: Ctx.TenantId, LabOrderId: S.LabOrderId, SpecimenId: S.Id, Reason: "Unstable", Status: "Open" }).onConflictDoNothing()
      await Enqueue(Tx, Ctx.TenantId, "NotifyRecollection", { LabOrderId: S.LabOrderId })
    }
    return { SpecimenId: S.Id, Status: Next, AlreadyReceived: false }
  })
}
```

`StabilityLimitMinutes` takes the smallest limit over the specimen's tests for its storage, or `null` when the director set none. `Recollections` is unique on `(TenantId, SpecimenId)`. The notification job tells reception to call the patient; the patient-facing message names no test. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: a LIS that owns specimens still needs our barcode as the join key; never match tubes by patient name.

## Verify

- [ ] `[M]` A tube cannot be collected without the identity confirmation fields.
- [ ] `[M]` Scanning another tenant's barcode returns 404.
- [ ] `[S]` A tube older than its stability limit is rejected at receipt and a recollection appears once.
- [ ] `[S]` Results cannot be entered for a test whose tube is in transit or rejected.
- [ ] `[A]` A send-out manifest lists exactly the sent-out child barcodes, and their imported results match by barcode.

## Pitfalls

- **One "sample collected" flag on the order** → no idea which tube is lost or rejected → a row per container with events.
- **Relabelling a mislabelled tube** → a result on the wrong patient → reject and recollect.
- **Stability checked by eye** → results on degraded samples → limit table checked at receipt.
- **Patient name or phone in the barcode** → health data leaks through scanners, logs and couriers → accession-based codes.

## Related

`domains/healthcare/lab-results.md` · `domains/healthcare/patient-records.md` · `backend/data/ids-and-numbers.md` · `backend/files/barcode-qr-generation.md` · `backend/data/partitioning-time-series.md` · `domains/messaging/notifications.md`
