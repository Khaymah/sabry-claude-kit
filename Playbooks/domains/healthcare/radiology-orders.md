# Radiology orders and reports

- **Situation:** imaging requests (طلب اشعة: X-ray, ultrasound, CT, MRI), booking the scan on a device, safety questions before the scan (pregnancy, contrast allergy, kidney function, pacemaker for MRI), the radiologist's report (تقرير الاشعة), a corrected report after it was sent, images on a CD or a link for the patient, the PACS and the DICOM accession number, two radiologists opening the same study.
- **Skip when:** the clinic only attaches outside radiology reports as PDFs (`backend/files/uploads.md`); a full RIS/PACS product owns the department and we only receive final reports.
- **Decision:** an imaging order moves `Ordered → Scheduled → ScreeningDone → Performed → Reported (Final) → Amended`, each step a conditional status update; the exam cannot start until the modality's safety checklist (configured by the radiology director) is complete and no blocking answer is uncleared; images stay in the PACS or object storage and the app keeps only identifiers, granting viewing through short-lived links after the record access check; reports follow the lab-result rule: a final report is never overwritten, an amendment is a new current version and the ordering doctor is told. Clinical screening criteria are the director's, never invented; statuses and codes are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One X-ray or ultrasound room, orders, typed reports, PDF prints |
| Standard | Several modalities, scheduling, safety checklists, accession numbers, PACS links, report claiming and amendment |
| Advanced | DICOM modality worklist, HL7 or FHIR messages with an external RIS, critical-finding call-back, teleradiology readers |

## Rules

### Minimum — always, never cut

- `ImagingOrders(Id, TenantId, BranchId, PatientId, VisitId, OrderedBy, Modality, ExamCode, ExamName, ClinicalIndication, Status, AccessionNo, StudyInstanceUid null, ScheduledAt, PerformedAt)`; indication and reports are clinical data under `domains/healthcare/patient-records.md` (access rules, `RecordAccessLogs` for every report view, print and image link).
- Status moves are conditional updates on the current status → else `409 ORDER_STATE` with the current one; a cancelled order accepts nothing.
- Reports: `RadiologyReports(OrderId, Version, Findings, Impression, Status: Draft | Final, IsCurrent, ReadingBy, SignedBy, SignedAt, AmendReason)` with a partial unique index `(TenantId, OrderId) WHERE "IsCurrent"`; only users with `Radiology.Sign` sign → else `403 SIGN_NOT_ALLOWED`.
- Images are never stored in the database or streamed through the API server; viewing uses a link to the PACS viewer behind our auth (or a signed object-storage URL) valid minutes, issued after the access check (`backend/files/signed-urls-storage.md`). URLs carry no patient name or national id.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; order, study or report ids outside them → `404`. Bounds: indication ≤ 1,000 chars, findings and impression ≤ 20,000 chars, `StudyInstanceUid` ≤ 64 chars of digits and dots, amend reason 3–500 chars.

### Standard — adds

- Accession numbers are numeric and ≤ 16 characters (the DICOM limit): `Year` + 6-digit sequence from `NextNumber(Tx, TenantId, "Accession", Year)` taken last in the scheduling transaction, unique per tenant (`backend/data/ids-and-numbers.md`).
- Scheduling books the modality like a room: exclusion constraint on `(TenantId, ModalityId, tstzrange)` as in `domains/booking/double-booking.md` → `409 SLOT_TAKEN`.
- Safety checklist per modality and exam (`ScreeningQuestions`, rows the director maintains, versioned); answers are stored with who asked and when; an answer marked blocking puts the order on `ScreeningHold` until a radiologist clears it with a reason (audited). Starting the exam with missing answers → `409 SCREENING_INCOMPLETE`; with an uncleared hold → `409 SCREENING_BLOCKED`.
- Reading: a radiologist claims the study (`UPDATE … SET "ReadingBy" = $me WHERE "ReadingBy" IS NULL OR "ReadingBy" = $me OR "ReadingSince" < now() - $timeout`) → else `409 REPORT_CLAIMED` with who holds it; the timeout is a tenant setting (default 30 minutes) so a study is not stuck, and a consultant signs a resident's draft by claiming it after the resident releases it or the claim expires.
- Amendment of a final report: new version, the old one `IsCurrent = false` and visible as amended, the order `Amended`, and a notification to the ordering doctor (and to the patient if they had portal access) saying a report was updated, without its content (`domains/messaging/notifications.md`).
- Studies arriving from the PACS are matched by accession number; unique `(TenantId, StudyInstanceUid)` makes re-sends no-ops; an unmatched study goes to a reconciliation list, never attached by name.

### Advanced — adds

- DICOM modality worklist served from scheduled orders; HL7 ORM/ORU or FHIR `ServiceRequest`/`DiagnosticReport` with an external RIS through a maintained library.
- Critical findings create a call-back task like lab critical values (`domains/healthcare/lab-results.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| MRI order, screening answer "pacemaker: yes" (blocking per the director's list) | Order `ScreeningHold`; start → `409 SCREENING_BLOCKED` until a radiologist clears it with a reason |
| Technician starts a CT with contrast before the checklist is complete | `409 SCREENING_INCOMPLETE` listing the missing questions |
| Two radiologists open the same study for reading | The first claim wins; the second gets `409 REPORT_CLAIMED` with the holder's name |
| Resident without `Radiology.Sign` presses sign | `403 SIGN_NOT_ALLOWED`; the draft stays for a consultant |
| Final report amended after the doctor read it | Version 2 current, version 1 shown as amended; the doctor gets "report updated for order 2026000123" with no findings in the message |
| PACS sends the same study twice | Unique `(TenantId, StudyInstanceUid)`: the second is acknowledged and ignored |
| Study arrives with an accession number that matches no order | Parked in reconciliation; never attached by patient name or date |
| Patient-portal user requests the image link of another patient's order, or another tenant's | `404 NOT_FOUND`; no link minted, nothing logged against that patient |
| Data at 100×: 1,500 studies a day, 300 MB each, 2M orders a year | Images never touch the app server; worklists read partial index `(TenantId, BranchId, Status, ScheduledAt) WHERE "Status" IN ('Scheduled','Performed')`; report history keyset-paginated by `(TenantId, PatientId, PerformedAt DESC)` |
| Twice / parallel: "sign" pressed twice | The draft-to-final update is conditional on `Status = 'Draft'` and the version; the second returns the signed report |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimForReading(Ctx: TCtx, OrderId: string, ClaimMinutes: number) {
  if (!Ctx.Can("Radiology.Read")) throw new AppError("FORBIDDEN", 403)
  const [Row] = await db.update(ImagingOrders).set({ ReadingBy: Ctx.UserId, ReadingSince: sql`now()` })
    .where(and(eq(ImagingOrders.TenantId, Ctx.TenantId), inArray(ImagingOrders.BranchId, Ctx.BranchIds), eq(ImagingOrders.Id, OrderId), eq(ImagingOrders.Status, "Performed"),
      or(isNull(ImagingOrders.ReadingBy), eq(ImagingOrders.ReadingBy, Ctx.UserId), lt(ImagingOrders.ReadingSince, sql`now() - make_interval(mins => ${ClaimMinutes})`))))
    .returning({ Id: ImagingOrders.Id })
  if (Row) return Row
  const [Current] = await db.select({ ReadingBy: ImagingOrders.ReadingBy, Status: ImagingOrders.Status }).from(ImagingOrders)
    .where(and(eq(ImagingOrders.TenantId, Ctx.TenantId), inArray(ImagingOrders.BranchId, Ctx.BranchIds), eq(ImagingOrders.Id, OrderId)))
  if (!Current) throw new AppError("NOT_FOUND", 404)
  throw Current.Status !== "Performed" ? new AppError("ORDER_STATE", 409, { Status: Current.Status }) : new AppError("REPORT_CLAIMED", 409, { ReadingBy: Current.ReadingBy })
}

export async function SignReport(Ctx: TCtx, OrderId: string, Version: number) {
  if (!Ctx.Can("Radiology.Sign")) throw new AppError("SIGN_NOT_ALLOWED", 403)
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.update(ImagingOrders).set({ Status: "Reported", ReadingBy: null })
      .where(and(eq(ImagingOrders.TenantId, Ctx.TenantId), inArray(ImagingOrders.BranchId, Ctx.BranchIds), eq(ImagingOrders.Id, OrderId), eq(ImagingOrders.Status, "Performed"), eq(ImagingOrders.ReadingBy, Ctx.UserId)))
      .returning({ Id: ImagingOrders.Id, OrderedBy: ImagingOrders.OrderedBy })
    if (!Order) return GetSignedReportOrThrow(Tx, Ctx, OrderId)
    const [Report] = await Tx.update(RadiologyReports).set({ Status: "Final", SignedBy: Ctx.UserId, SignedAt: sql`now()` })
      .where(and(eq(RadiologyReports.TenantId, Ctx.TenantId), eq(RadiologyReports.OrderId, Order.Id), eq(RadiologyReports.Version, Version), eq(RadiologyReports.Status, "Draft"), eq(RadiologyReports.IsCurrent, true)))
      .returning({ Id: RadiologyReports.Id })
    if (!Report) throw new AppError("REPORT_CHANGED", 409)
    await Enqueue(Tx, Ctx.TenantId, "NotifyReportReady", { OrderId: Order.Id, UserId: Order.OrderedBy })
    return Report
  })
}
```

The notification job loads the order by id and sends "report ready for order <accession>", no findings. `GetSignedReportOrThrow` returns the final report if this user already signed it, else the matching `404` or `409 ORDER_STATE`. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: Orthanc, dcm4chee or a cloud PACS keep the pixels; the app stores identifiers and access decisions only.

## Verify

- [ ] `[M]` A final report cannot be updated; amending creates version 2 and keeps version 1.
- [ ] `[M]` Image links for another patient's order return 404 and no link is minted.
- [ ] `[S]` Starting an exam with a blocking screening answer returns 409 until cleared.
- [ ] `[S]` Fifty parallel schedulings produce fifty distinct accession numbers, each ≤ 16 characters.
- [ ] `[A]` A worklist query from the modality returns only that modality's scheduled orders.

## Pitfalls

- **Images stored as database blobs or proxied by the API** → huge backups and timeouts → PACS or object storage, links only.
- **Overwriting a signed report** → the clinician acted on text that no longer exists → versioned amendment.
- **Screening as a printed paper only** → contrast given to an allergic patient with nothing recorded → checklist gate in the start action.
- **Studies matched by patient name** → images of the wrong patient attached → accession number, reconciliation list.

## Related

`domains/healthcare/lab-results.md` · `domains/healthcare/patient-records.md` · `domains/booking/double-booking.md` · `backend/data/ids-and-numbers.md` · `backend/files/signed-urls-storage.md` · `domains/messaging/notifications.md`
