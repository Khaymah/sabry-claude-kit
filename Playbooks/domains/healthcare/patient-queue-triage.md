# Emergency queue and triage

- **Situation:** the emergency room or urgent care (الطوارئ / الاستقبال), the triage nurse sorts patients by urgency (الفرز), the sickest patient goes first whatever their arrival time, re-assessing a waiting patient who got worse, an unconscious patient with no name, two doctors pressing "next patient" at once, the waiting screen, patients who leave before being seen, "this patient has waited too long for his level".
- **Skip when:** an outpatient clinic queue by appointment and arrival only (`domains/healthcare/clinic-appointments.md` covers walk-ins and queue numbers).
- **Decision:** each emergency visit gets triage assessments (level on the scale the medical director chooses, vital signs, who, when) kept as history, the visit carries its current level, and the waiting list is ordered by `(CurrentLevel, ArrivedAt, Id)` (most urgent level first, then the longest wait) with the next patient taken by one atomic `UPDATE … WHERE "Id" = (SELECT … FOR UPDATE SKIP LOCKED)`; per-level maximum waits raise escalations, the public screen shows ticket numbers only, and triage or treatment is never blocked by registration or payment. The triage scale, the vital-sign criteria and the wait targets are the medical director's protocol stored as data, never invented; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One emergency room, triage level per visit, ordered waiting list |
| Standard | Re-triage history, wait targets with escalation, unknown patients, left-without-being-seen tracking, live screen |
| Advanced | Several areas (resuscitation, majors, minors, paediatrics), bed assignment, dashboards of door-to-doctor times |

## Rules

### Minimum — always, never cut

- `EdVisits(Id, TenantId, BranchId, PatientId null, TempIdentity null, TicketNo, ArrivedAt, Status: Waiting | Triaged | InTreatment | Admitted | Discharged | LeftWithoutBeingSeen, CurrentLevel, CurrentTriagedAt, AssignedTo, Version)` and append-only `TriageAssessments(VisitId, Level, ChiefComplaint, Vitals jsonb, AssessedBy, AssessedAt)`. Chief complaint and vitals are clinical data under `domains/healthcare/patient-records.md` (access rules, `RecordAccessLogs`).
- The order of the list is decided by the server: lower level number first (level 1 = most urgent on five-level scales), then `ArrivedAt` (the longest wait within a level), then `Id`; arrival time alone never decides, and a re-triage at the same level never sends a patient to the back.
- The next patient is claimed atomically (`SKIP LOCKED` in the claim), so two doctors never get the same patient; status moves are conditional updates on the current status → else `409 VISIT_STATE`.
- Registration, insurance and payment run beside care, never before it: no API on the triage or treatment path checks a balance. Free emergency care rules (which cases, for how long, who pays) are a dated `LegalRules` row, confirm with the owner's lawyer; the code only reads it for billing, never to gate care.
- Every query and UPDATE filters by `TenantId` and the user's branches; a visit id outside them → `404`. Level is an integer within the configured scale (1–5 by default); vitals within physical bounds (heart rate 0–300, SpO2 0–100, systolic 0–300, temperature 25.0–45.0 °C) → else `400 VALIDATION_FAILED`; complaint ≤ 500 chars.

### Standard — adds

- Re-triage inserts a new assessment stamped with the time the nurse measured (sent by the device, not in the future and at most 2 hours old) and moves the visit's current level only if newer: `UPDATE … WHERE "CurrentTriagedAt" < $AssessedAt`; history stays, so audit shows "level 4 → 2 at 14:32".
- Wait targets per level (`TriageTargets(Scale, Level, MaxWaitMinutes)`) are checked by a job every minute; an overdue visit enqueues one escalation per level (`DedupeKey = EdWait:<VisitId>:<Level>`, `backend/reliability/background-jobs.md`) to the charge nurse; the message holds the ticket number and the level only.
- Unknown patients get a temporary identity (`Unknown Male 3, 2026-12-03`) and are merged into the real patient later by the record merge in `patient-records.md`.
- Ticket numbers come from a counter per branch and Cairo day (`NextNumber(Tx, TenantId, "EdTicket:<BranchId>:<CairoDate>", Year)`, `backend/data/ids-and-numbers.md`); a night shift crossing midnight keeps its visits, only new arrivals get the new day's numbers.
- Left without being seen is a status a nurse sets with the time; it is reported, never deleted.
- The waiting screen reads a dedicated endpoint returning ticket numbers and "called to room X", fed by `backend/api/realtime-sse.md` events `{ Type, EntityId, Version }`; no names, complaints or levels on public screens.

### Advanced — adds

- Areas with their own queues; a level-1 arrival in any area alerts the resuscitation team at once.
- Door-to-triage and door-to-doctor reports per level and shift, from the timestamps, in Cairo time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Level 2 arrives after ten level-4 patients | Called before all of them |
| Two level-3 patients | The one who arrived earlier goes first; ties by `Id` so the order is stable |
| Waiting patient re-triaged from 4 to 2; another re-triaged 3 to 3 | First: new assessment row, `CurrentLevel = 2`, placed among level-2 patients by arrival time, the level-4 row stays in history; second: same place in the list |
| Two nurses re-triage the same patient a minute apart, the older save arrives last | The conditional update ignores the older assessment for the current level; both rows are kept |
| Unconscious patient with no identity | Visit with `TempIdentity`, triaged and treated; merged into the real patient when identified |
| Heart rate typed `900` or SpO2 `120` | `400 VALIDATION_FAILED` with the field; nothing saved |
| Level-2 patient waiting past the target | One escalation to the charge nurse; a rerun of the job sends no second one for the same level |
| Public screen request | Ticket numbers and room calls only; no name, complaint or level in the payload |
| Doctor of branch A claims a visit of branch B by id, or another tenant's | `404 NOT_FOUND`; nothing assigned |
| Data at 100×: 600 waiting visits in one large ER, 30 claims a minute, 2M visits a year | Claim and list use partial index `(TenantId, BranchId, CurrentLevel, ArrivedAt, Id) WHERE "Status" = 'Triaged'`; the list endpoint returns at most 200 rows; history is keyset-paginated |
| Twice / parallel: two doctors press "next patient" at the same second | `SKIP LOCKED` gives each a different patient; with one patient left the second gets `409 QUEUE_EMPTY` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CallNextPatient(Ctx: TCtx) {
  if (!Ctx.Can("Ed.Treat")) throw new AppError("FORBIDDEN", 403)
  if (!Ctx.BranchIds.includes(Ctx.BranchId)) throw new AppError("NOT_FOUND", 404)
  return db.transaction(async (Tx) => {
    const Rows = await Tx.execute<{ Id: string; TicketNo: number; CurrentLevel: number; Version: number }>(sql`
      UPDATE "EdVisits" SET "Status" = 'InTreatment', "AssignedTo" = ${Ctx.UserId}, "SeenAt" = now(), "Version" = "Version" + 1
      WHERE "TenantId" = ${Ctx.TenantId} AND "Status" = 'Triaged' AND "Id" = (
        SELECT "Id" FROM "EdVisits"
        WHERE "TenantId" = ${Ctx.TenantId} AND "BranchId" = ${Ctx.BranchId} AND "Status" = 'Triaged'
        ORDER BY "CurrentLevel", "ArrivedAt", "Id"
        LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING "Id", "TicketNo", "CurrentLevel", "Version"`)
    const Visit = Rows[0]
    if (!Visit) throw new AppError("QUEUE_EMPTY", 409)
    await PublishChange(Tx, { TenantId: Ctx.TenantId, Type: "EdVisitCalled", EntityId: Visit.Id, Version: Visit.Version, Audience: `Branch:${Ctx.BranchId}` })
    return Visit
  })
}

export async function Retriage(Ctx: TCtx, VisitId: string, A: { Level: number; Vitals: TVitals; Complaint: string; AssessedAt: Date }) {
  ValidateTriage(A)
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.insert(TriageAssessments).values({ TenantId: Ctx.TenantId, VisitId, Level: A.Level, Vitals: A.Vitals, ChiefComplaint: A.Complaint, AssessedBy: Ctx.UserId, AssessedAt: A.AssessedAt })
      .returning({ AssessedAt: TriageAssessments.AssessedAt })
    await Tx.update(EdVisits).set({ CurrentLevel: A.Level, CurrentTriagedAt: Row.AssessedAt, Status: "Triaged", Version: sql`${EdVisits.Version} + 1` })
      .where(and(eq(EdVisits.TenantId, Ctx.TenantId), eq(EdVisits.Id, VisitId), inArray(EdVisits.Status, ["Waiting", "Triaged"]),
        or(isNull(EdVisits.CurrentTriagedAt), lt(EdVisits.CurrentTriagedAt, Row.AssessedAt))))
    return Row
  })
}
```

`TriageAssessments.VisitId` has a composite foreign key `(TenantId, VisitId)` to `EdVisits`, so an id from another tenant fails the insert; the route first loads the visit through the branch scope and returns `404`. `ValidateTriage` applies the bounds above, the configured scale and the `AssessedAt` window. Typechecked against drizzle-orm 0.44.7 (tables and helpers as stubs).

Other stacks: any database with `SKIP LOCKED` (PostgreSQL, MySQL 8, Oracle); without it, a conditional update on a chosen id plus retry.

## Verify

- [ ] `[M]` Twenty parallel "next patient" calls over ten waiting visits → ten distinct claims, ten `QUEUE_EMPTY`.
- [ ] `[M]` No endpoint on the triage path returns 402 or checks payment (route test).
- [ ] `[S]` Re-triage to a higher urgency reorders the list; history keeps both levels.
- [ ] `[S]` The escalation job run twice sends one escalation per visit and level.
- [ ] `[A]` Door-to-doctor report per level matches timestamps for a seeded day.

## Pitfalls

- **First come, first served in the ER** → a level-2 patient waits behind minor injuries → order by level, then arrival time.
- **Overwriting the triage level** → no evidence of deterioration or of who decided → assessment history.
- **Names on the waiting screen** → health information shown in a public room → ticket numbers.
- **`SELECT` next then `UPDATE`** → two doctors take the same patient → one claim statement with `SKIP LOCKED`.

## Related

`domains/healthcare/clinic-appointments.md` · `domains/healthcare/patient-records.md` · `domains/healthcare/admissions-beds.md` · `backend/data/queue-tables-skip-locked.md` · `backend/api/realtime-sse.md` · `backend/reliability/background-jobs.md`
