# Vaccinations

- **Situation:** child immunisation (تطعيمات الاطفال) and adult vaccines, the vaccination card, which dose is due next, a dose given too early, doses given at another clinic or a government unit, the vaccine batch and expiry for each dose, multi-dose vials opened in the morning, reminders to parents, travel or Hajj certificates (شهادة تطعيم), "the system shows the dose as due but he already took it".
- **Skip when:** the clinic gives no vaccines; a national registry owns records and we only print what it returns.
- **Decision:** the schedule is data (vaccine, dose number, minimum age, recommended age, minimum interval from the previous dose), loaded from the schedule the medical director confirms (for example the national schedule in force) as dated, versioned rows; due and earliest dates are computed from the birth date and the doses actually recorded, never stored as fixed dates; each administration is an append-only record with product, batch, expiry, site, route and the person who gave it, and our own doses leave stock from that exact batch through the ledger. Schedule content and catch-up rules are clinical facts confirmed by the medical director, never invented; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Record doses with batch and expiry, show the card, block expired batches |
| Standard | Schedule as data, due and overdue lists, too-early checks, external doses, reminders, multi-dose vials |
| Advanced | Certificates with public verification, several schedules (national, private, travel), registry export |

## Rules

### Minimum — always, never cut

- `VaccinationRecords(Id, TenantId, PatientId, VaccineId, DoseNo, GivenOn date, Source: Here | External, BatchId null, BatchNumber, ExpiryDate, Site, Route, GivenBy, OverrideReason null, VoidedAt null, VoidReason null)` is a clinical entry: never updated; a wrong record is voided with a reason and re-entered; reads follow `domains/healthcare/patient-records.md` and are logged.
- A dose given here needs a scanned or chosen batch of that vaccine; the batch must be `Active` with `ExpiryDate >= today` in Cairo → else `409 BATCH_EXPIRED`; stock leaves that batch (not FEFO, the nurse holds the vial) by the guarded decrement and a `Reason = 'Consumption'` movement (`domains/inventory/stock-ledger.md`).
- One live record per dose: partial unique `(TenantId, PatientId, VaccineId, DoseNo) WHERE "VoidedAt" IS NULL` → else `409 DOSE_ALREADY_RECORDED`.
- Reminders and SMS say "a vaccination appointment is due for <first name> at <clinic> on <date>", never the vaccine or a condition; guardians receive them per `domains/healthcare/patient-portal.md`.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; a patient or batch id outside them → `404`. `DoseNo` 1–10; `GivenOn` not in the future and not before the birth date; site and route from enums; override reason 3–500 chars.

### Standard — adds

- `ScheduleRules(ScheduleId, Version, VaccineId, DoseNo, MinAgeDays, RecommendedAgeDays, MinIntervalDays null, MaxAgeDays null, ValidFrom)`; earliest date = max(birth + `MinAgeDays`, previous dose + `MinIntervalDays`); due date = birth + `RecommendedAgeDays` or the earliest date, whichever is later. All date arithmetic on Cairo calendar dates.
- A dose before its earliest date → `409 DOSE_TOO_EARLY` with `EarliestOn`; a doctor with `Vaccination.Override` may record it with a reason (catch-up or outbreak), audited.
- External doses (from the card or another clinic) are recorded with `Source = External`, no stock movement, and count for the schedule.
- Multi-dose vials: opening one issues one vial from stock and creates `OpenedVials(BatchId, OpenedAt, DosesLeft, DiscardAt)` with the discard time the pharmacist sets per product; later doses decrement `DosesLeft` by a guarded update `WHERE "DosesLeft" > 0 AND "DiscardAt" > now()` → else `409 VIAL_DISCARDED`; a job records unused doses as waste for reports.
- Due and overdue lists are computed by a nightly job into `VaccinesDue(PatientId, VaccineId, DoseNo, DueOn)`; reminders are enqueued with `DedupeKey = VaxDue:<PatientId>:<VaccineId>:<DoseNo>`.

### Advanced — adds

- Certificates as rendered PDFs with a verification code (`ShortCode`, `backend/data/ids-and-numbers.md`); the public check is rate-limited and shows initials, vaccine and dates only (`domains/education/certificates.md` pattern).
- Export to a national registry when the client is required to, through a job with its own retry and receipt reference.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Child born 31 January 2026, dose with `MinAgeDays` 60 | Earliest date 1 April 2026 (date arithmetic in days, not "+2 months") |
| Second dose 20 days after the first with `MinIntervalDays` 28 | `409 DOSE_TOO_EARLY` with `EarliestOn`; a doctor override with a reason records it |
| Nurse scans a batch that expired yesterday | `409 BATCH_EXPIRED`; nothing recorded, no stock moved |
| Dose recorded twice for the same child (second nurse, same dose) | `409 DOSE_ALREADY_RECORDED` |
| Dose recorded on the wrong child | Voided with a reason, re-entered on the right child; the void is audited and the stock movement stays (the dose was used) |
| Dose from a government unit shown on the paper card | Recorded as `External` with the card's date and batch if known; counts for the schedule; no stock change |
| Multi-dose vial opened at 08:00 with a 6-hour discard time; dose at 15:00 | `409 VIAL_DISCARDED`; a new vial must be opened |
| Schedule version changes next month | Records keep the version they were given under; due dates for future doses use the version in force when computed |
| Parent's portal account requests the record of a child not linked to them, or another tenant's | `404`; nothing returned or logged against that child |
| Data at 100×: 2M children, 40M dose records, nightly due job | Due job processes patients in keyset chunks of 5,000 with index `(TenantId, PatientId, VaccineId, DoseNo) WHERE "VoidedAt" IS NULL`; reminders batched through `EnqueueMany` |
| Twice / parallel: two nurses record the last dose of a vial at once | Guarded `DosesLeft` decrement lets one pass; the other gets `409 VIAL_DISCARDED` and opens a new vial |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordDose(Ctx: TCtx, In: { PatientId: string; VaccineId: string; DoseNo: number; BatchId: string; OpenedVialId?: string; Site: TSite; Route: TRoute; OverrideReason?: string }) {
  if (!Number.isInteger(In.DoseNo) || In.DoseNo < 1 || In.DoseNo > 10) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "DoseNo", Code: "out_of_range" }])
  if (In.OverrideReason !== undefined && (In.OverrideReason.length < 3 || In.OverrideReason.length > 500)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OverrideReason", Code: "length" }])
  return db.transaction(async (Tx) => {
    const Patient = await GetWritablePatient(Tx, Ctx, In.PatientId)
    const Today = CairoToday()
    const [Batch] = await Tx.select({ Id: Batches.Id, ExpiryDate: Batches.ExpiryDate, Status: Batches.Status, Number: Batches.BatchNumber }).from(Batches)
      .where(and(eq(Batches.TenantId, Ctx.TenantId), eq(Batches.Id, In.BatchId), eq(Batches.ProductId, In.VaccineId)))
    if (!Batch) throw new AppError("NOT_FOUND", 404)
    if (Batch.Status !== "Active" || Batch.ExpiryDate < Today) throw new AppError("BATCH_EXPIRED", 409)
    const EarliestOn = await EarliestDate(Tx, Ctx.TenantId, Patient, In.VaccineId, In.DoseNo)
    if (EarliestOn > Today) {
      if (!In.OverrideReason) throw new AppError("DOSE_TOO_EARLY", 409, { EarliestOn })
      if (!Ctx.Can("Vaccination.Override")) throw new AppError("OVERRIDE_NOT_ALLOWED", 403)
    }
    const [Dose] = await Tx.insert(VaccinationRecords).values({
      TenantId: Ctx.TenantId, PatientId: Patient.Id, VaccineId: In.VaccineId, DoseNo: In.DoseNo, GivenOn: Today, Source: "Here",
      BatchId: Batch.Id, BatchNumber: Batch.Number, ExpiryDate: Batch.ExpiryDate, Site: In.Site, Route: In.Route, GivenBy: Ctx.UserId, OverrideReason: In.OverrideReason ?? null,
    }).onConflictDoNothing({ target: [VaccinationRecords.TenantId, VaccinationRecords.PatientId, VaccinationRecords.VaccineId, VaccinationRecords.DoseNo], where: sql`"VoidedAt" IS NULL` })
      .returning({ Id: VaccinationRecords.Id })
    if (!Dose) throw new AppError("DOSE_ALREADY_RECORDED", 409)
    await ConsumeDose(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, BatchId: Batch.Id, ProductId: In.VaccineId, OpenedVialId: In.OpenedVialId ?? null, ReferenceId: Dose.Id, UserId: Ctx.UserId })
    return Dose
  })
}
```

Dates are `YYYY-MM-DD` strings in the Cairo calendar, so string comparison is date comparison. `ConsumeDose` with `OpenedVialId` decrements that vial (`WHERE "TenantId" = $t AND "Id" = $v AND "BatchId" = $b AND "DosesLeft" > 0 AND "DiscardAt" > now()`) and throws `409 VIAL_DISCARDED` when no row matches; without it (single-dose product, or the nurse opens a new vial) it issues one unit from the batch by the guarded decrement and a `Consumption` movement, creating the `OpenedVials` row for a multi-dose product, and throws `409 OUT_OF_STOCK`; either error rolls back the record. `GetWritablePatient` applies the patient-records scope and throws `404`. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: the same partial unique index and date-only arithmetic; never compute ages from timestamps.

## Verify

- [ ] `[M]` An expired batch cannot be recorded even through the API.
- [ ] `[M]` No reminder template contains a vaccine name (template snapshot test).
- [ ] `[S]` A dose inside the minimum interval returns 409; with an override by a doctor it is recorded and audited.
- [ ] `[S]` Ten parallel doses from a vial with 3 doses left → three succeed.
- [ ] `[A]` The public certificate check shows initials and dates only and is rate-limited.

## Pitfalls

- **Due dates stored at birth** → schedule changes and late doses never move them → compute from rules and recorded doses.
- **"+2 months" with month arithmetic** → 31 January plus two months lands on different days per library → days from the schedule.
- **Dose recorded without batch and expiry** → no recall trace and expired vaccine given unnoticed → batch required.
- **Vaccine names in SMS** → health data on lock screens and at the SMS provider → generic text.

## Related

`domains/inventory/batches-expiry.md` · `domains/inventory/stock-ledger.md` · `domains/healthcare/patient-records.md` · `domains/healthcare/patient-portal.md` · `domains/education/certificates.md` · `backend/reliability/background-jobs.md`
