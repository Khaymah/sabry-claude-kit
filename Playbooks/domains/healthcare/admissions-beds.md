# Admissions and beds

- **Situation:** admitting a patient (دخول المستشفى / حجز), assigning a bed and a room class (عادي، مميز، رعاية), moving the patient to another bed or the ICU, the bed board (which beds are free, being cleaned, out of service), the admission deposit (تامين الدخول), daily room charges, discharge (خروج) and the final bill, "two patients were put in the same bed".
- **Skip when:** day-case clinics with no overnight stay (visits only: `domains/healthcare/visit-billing.md`); hotel-style room booking (`domains/booking/`).
- **Decision:** an admission is one row per inpatient stay; bed occupancy is a `BedStays` row per bed and time range guarded by a PostgreSQL exclusion constraint, so one bed never holds two patients, and a transfer closes the current stay and opens the next in one transaction; accommodation is charged by a daily job per admission and census date under a unique key, at the room-class price stored on the stay. Deposits are collected per the owner's policy but never block an emergency admission, and discharge is never blocked by the system for unpaid bills (the legal rules on emergency admission and holding patients are a dated `LegalRules` row, confirm with the owner's lawyer). Charging rules (census time, minimum days, ICU rates), deposit amounts and room classes are the owner's and the hospital's; codes and names are defaults when the project has none, while the exclusion constraint, tenant filter and idempotent charging are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small hospital, admission with one bed, discharge, room charge per day |
| Standard | Wards and room classes, transfers, bed board with cleaning status, deposits, insurance approvals for days |
| Advanced | Bed requests and waiting lists from the ER, expected discharge planning, occupancy reports and forecasts |

## Rules

### Minimum — always, never cut

- `Admissions(Id, TenantId, BranchId, PatientId, AdmittingDoctorId, AdmittedAt, Status: Admitted | Discharged | Cancelled, DischargeOrderedAt null, DischargedAt null)`; `BedStays(Id, TenantId, AdmissionId, BedId, RateClassId, DailyRateMinor, StartAt, EndAt null)`.
- `EXCLUDE USING gist ("TenantId" WITH =, "BedId" WITH =, tstzrange("StartAt", "EndAt", '[)') WITH &&)` with `CREATE EXTENSION btree_gist`; an open stay (`EndAt` null) runs to infinity. A violation (`23P01`) → `409 BED_OCCUPIED`. Also a partial unique index on `(TenantId, AdmissionId) WHERE "EndAt" IS NULL`: one open stay per admission.
- A patient has at most one open admission per tenant: partial unique `(TenantId, PatientId) WHERE "Status" = 'Admitted'` → `409 ALREADY_ADMITTED`.
- Diagnosis and admission reason are clinical data (`domains/healthcare/patient-records.md`); the bed board shows bed, ward and patient initials only, and the board is visible to ward staff of that branch.
- Every query, UPDATE and DELETE filters by `TenantId` and the user's branches; admission, bed or ward ids outside them → `404`. Times are `timestamptz`; census dates are Cairo dates (`backend/data/time-zones.md`), never a fixed `+02:00`.
- No API on the admission or discharge path checks a balance as a precondition; financial clearance is a separate status.

### Standard — adds

- Bed housekeeping status on `Beds` (`Available`, `Cleaning`, `OutOfService`); occupancy itself is derived from open stays, never a flag that can disagree. Assigning a bed that is `Cleaning` or `OutOfService` → `409 BED_NOT_AVAILABLE`; marking an occupied bed out of service → `409 BED_OCCUPIED`.
- Transfer: lock the admission, close the open stay at now, insert the new stay at the same instant, set the old bed `Cleaning`, audit the move with a reason, in one transaction.
- Daily charges: a job after each Cairo census time posts one `BedCharges(AdmissionId, CensusDate, StayId, AmountMinor)` per admission occupying a bed at the census instant (default 00:00 Cairo), unique `(TenantId, AdmissionId, CensusDate)`, as a line on the admission's invoice (`visit-billing.md`); minimum one day per admission (owner rule), posted at discharge when no census charged the stay. Census time, minimum days and ICU rates are the owner's dated rates (`backend/data/effective-dating.md`). Re-running the job is a no-op.
- Deposits are payments on the admission invoice; applied to the final bill, the rest refunded through `domains/billing/refunds.md`.
- Insured admissions need an approval with a number of days (`domains/healthcare/insurance-claims.md`); days beyond it are flagged daily to the insurance office for an extension, never silently billed to the patient.
- Discharge: the doctor's order, then `DischargedAt` closes the stay; charges after `DischargedAt` are impossible because the job reads stays at the census instant.

### Advanced — adds

- Bed requests from the ER (`domains/healthcare/patient-queue-triage.md`) queue per ward and class; a freed bed is offered to the oldest request by priority.
- Expected discharge dates feed tomorrow's free-bed forecast per ward.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two nurses assign the last free bed to two patients at the same moment | The exclusion constraint lets one insert pass; the other gets `409 BED_OCCUPIED` and its transaction rolls back |
| Transfer to a bed whose previous patient left 10 minutes ago and it is `Cleaning` | `409 BED_NOT_AVAILABLE` until housekeeping marks it `Available` |
| Admitted 23:30, discharged 08:00 next day, census 00:00 Cairo | One day charged (one census crossing) |
| Admitted 10:00, discharged 18:00 same day | Zero census crossings; the minimum-one-day rule charges one day |
| Moved from a standard room to ICU at 15:00 | The 00:00 census before the move charged the previous night at the standard rate; the next 00:00 census finds the ICU stay and charges the ICU rate; the hours in the standard room on the transfer day add nothing |
| Night of the DST change in Cairo (00:00 does not exist on the spring-forward day) | `('<date> 00:00'::timestamp AT TIME ZONE 'Africa/Cairo')` gives the first instant of that day (01:00 summer time); one charge per Cairo date, never a fixed `+02:00` |
| Daily charge job runs twice for the same date | Unique `(TenantId, AdmissionId, CensusDate)`: the second insert does nothing |
| Admit a patient who already has an open admission | `409 ALREADY_ADMITTED` with the existing admission id (same tenant only) |
| Nurse of branch A assigns a bed of branch B, or of another tenant | `404 BED_NOT_FOUND`; nothing inserted |
| Data at 100×: 5,000 beds across 20 hospitals, census job 4,500 admissions per night | The constraint's GiST index answers occupancy; the job inserts with one `INSERT … SELECT` per branch from stays overlapping the census instant, `ON CONFLICT DO NOTHING`; the bed board reads open stays by `(TenantId, BedId) WHERE "EndAt" IS NULL` |
| Twice / parallel: "transfer" clicked twice | The admission row lock serialises them; the second finds the stay already on the target bed and returns it without a new stay |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TransferBed(Ctx: TCtx, AdmissionId: string, ToBedId: string, Reason: string) {
  if (Reason.length < 3 || Reason.length > 300) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Reason", Code: "length" }])
  return db.transaction(async (Tx) => {
    const [Adm] = await Tx.select({ Id: Admissions.Id, Status: Admissions.Status }).from(Admissions)
      .where(and(eq(Admissions.TenantId, Ctx.TenantId), inArray(Admissions.BranchId, Ctx.BranchIds), eq(Admissions.Id, AdmissionId))).for("update")
    if (!Adm) throw new AppError("NOT_FOUND", 404)
    if (Adm.Status !== "Admitted") throw new AppError("ADMISSION_STATE", 409, { Status: Adm.Status })
    const [Open] = await Tx.select({ Id: BedStays.Id, BedId: BedStays.BedId }).from(BedStays)
      .where(and(eq(BedStays.TenantId, Ctx.TenantId), eq(BedStays.AdmissionId, Adm.Id), isNull(BedStays.EndAt)))
    if (Open?.BedId === ToBedId) return Open
    const [Bed] = await Tx.select({ Id: Beds.Id, Status: Beds.Status, RateClassId: Beds.RateClassId, DailyRateMinor: RateClasses.DailyRateMinor }).from(Beds)
      .innerJoin(RateClasses, and(eq(RateClasses.TenantId, Beds.TenantId), eq(RateClasses.Id, Beds.RateClassId)))
      .where(and(eq(Beds.TenantId, Ctx.TenantId), inArray(Beds.BranchId, Ctx.BranchIds), eq(Beds.Id, ToBedId))).for("update", { of: Beds })
    if (!Bed) throw new AppError("BED_NOT_FOUND", 404)
    if (Bed.Status !== "Available") throw new AppError("BED_NOT_AVAILABLE", 409, { Status: Bed.Status })
    const Now = new Date()
    if (Open) {
      await Tx.update(BedStays).set({ EndAt: Now }).where(and(eq(BedStays.TenantId, Ctx.TenantId), eq(BedStays.Id, Open.Id)))
      await Tx.update(Beds).set({ Status: "Cleaning" }).where(and(eq(Beds.TenantId, Ctx.TenantId), eq(Beds.Id, Open.BedId)))
    }
    const [Stay] = await Tx.insert(BedStays).values({ TenantId: Ctx.TenantId, AdmissionId: Adm.Id, BedId: Bed.Id, RateClassId: Bed.RateClassId, DailyRateMinor: Bed.DailyRateMinor, StartAt: Now })
      .returning().catch((E: unknown) => { throw PgCode(E) === "23P01" ? new AppError("BED_OCCUPIED", 409) : E })
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Admission.BedTransferred", EntityType: "Admission", EntityId: Adm.Id, Changes: { BedId: [Open?.BedId ?? null, Bed.Id], Reason: [null, Reason] } })
    return Stay
  })
}
```

`PgCode` (`backend/data/advisory-locks.md`) reads `cause.errno ?? cause.code ?? code` (drizzle-orm 0.44 wraps driver errors in `DrizzleQueryError`). The failed insert aborts the transaction, so the closed stay rolls back with it. Typechecked against drizzle-orm 0.44.7 (tables, `WriteAudit` and `PgCode` as stubs).

Other stacks: databases without exclusion constraints need a lock on the bed row plus an overlap check in the same transaction, and a nightly overlap report.

## Verify

- [ ] `[M]` Twenty parallel admissions into one bed → exactly one stay; the rest 409.
- [ ] `[M]` Admission and discharge succeed with an unpaid balance (route test).
- [ ] `[S]` The census job run twice for a date posts each admission once.
- [ ] `[S]` A transfer at 15:00 is charged the new rate at the next census; the old rate only for nights that census found in the old bed.
- [ ] `[A]` A freed bed is offered to the oldest priority request of its ward.

## Pitfalls

- **`Beds.IsOccupied` flag updated by code** → flag and reality disagree, double assignment → occupancy from stays, guarded by the exclusion constraint.
- **Charging days by `DischargedAt − AdmittedAt` in hours** → disputes and DST errors → census dates in Cairo with a unique key.
- **Holding the patient until the bill is paid** → unlawful detention and reputational damage → separate financial clearance.
- **Editing the stay's bed in place on transfer** → the old room's nights are charged at the new rate → close and open stays.

## Related

`domains/booking/double-booking.md` · `domains/healthcare/visit-billing.md` · `domains/healthcare/insurance-claims.md` · `domains/healthcare/patient-queue-triage.md` · `backend/data/time-zones.md` · `backend/data/audit-log.md`
