# Academic years and promotion

- **Situation:** closing the school year and opening the next (السنة الدراسية الجديدة، ترحيل الطلاب، النقل للصف التالي), promoting students who passed, retained students (باقي للاعادة), second-round exams in the summer (دور تاني), graduates, students who did not re-register, carrying last year's unpaid fees forward, stopping edits to last year's grades and attendance.
- **Skip when:** a course platform with no grades or years; enrollments simply end.
- **Decision:** the rollover is a staged, idempotent process on one `YearRollovers` row: decisions are computed per student from published final results by rules stored as data, reviewed and approved, then applied by set-based inserts keyed on `(StudentId, AcademicYearId)`, so running any step twice changes nothing; unpaid balances move as one opening line per student with the old installments closed as carried forward, and a closed year is read-only. Rules, decision names, carry-forward and reopen policies the owner or the regulation states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One active year, admins move students to the next grade by hand, last year kept for reports |
| Standard | Promotion rules from results, review and overrides, second round, bulk apply, carried-forward balances, year close |
| Advanced | Automatic section balancing, several schools with different calendars in one group, mid-year calendar changes |

## Rules

### Minimum — always, never cut

- Who sees a promotion decision: staff with `Years.Promote`; the student and linked guardians with `CanViewGrades` only after the school publishes final results (`domains/education/report-cards.md`); teachers see their own classes' decisions. Another school's student or year id is `404`.
- `AcademicYears(Name, StartsOn date, EndsOn date, Status: Planned | Active | Closing | Closed)` with partial unique `(TenantId) WHERE "Status" = 'Active'`; activating a second one → `409 YEAR_ALREADY_ACTIVE`. "Current year" is chosen by status, never by comparing today's date, so the summer between years is unambiguous.
- `StudentYears(StudentId, AcademicYearId, GradeId, SectionId null, Status: Registered | Active | Withdrawn | Graduated)` unique `(TenantId, StudentId, AcademicYearId)` is the per-year record that class enrollments, fees and report cards hang from.
- A `Closed` year is read-only: writes to its sessions, attendance, scores, fee schedules or decisions → `409 YEAR_CLOSED`, checked in the write's `WHERE` through the year's status; reopening needs `Years.Reopen`, a reason and an audit row (`backend/data/audit-log.md`).
- Bulk steps are set-based and tenant-filtered; they never take a list of student ids from the client.

### Standard — adds

- Rollover stages on `YearRollovers(FromYearId, ToYearId, Status: Preparing | DecisionsComputed | DecisionsApproved | Applied | Closed)` with guarded transitions (`backend/workflows/state-machines.md`): prepare the next year (terms, classes, `FeeStructures`), compute decisions, approve, apply, close.
- `PromotionDecisions(StudentId, FromYearId, FromGradeId, Decision: Promote | Retain | SecondRound | Graduate | Leave | Pending, ToGradeId, Source: Auto | Override, Reason, ApprovedAt)` unique `(TenantId, StudentId, FromYearId)`. Rules per grade as data (`PromotionRules`: subjects required, maximum failed subjects for second round, whether lower grades promote automatically); the regulation's values are confirmed by the owner each year.
- Computing reads only published final grades (`domains/education/grading.md`); a student with missing results is `Pending`, never promoted by default. Recomputing replaces only `Auto` rows; `Override` rows (with a reason) stay.
- Second round: `SecondRound` students get no next-year record until the re-exam is published; their decision is then recomputed to `Promote` or `Retain` and applied alone.
- Apply: one `INSERT … SELECT … ON CONFLICT ("TenantId", "StudentId", "AcademicYearId") DO NOTHING` per rollover for approved `Promote` and `Retain` decisions of active students, then fee schedule jobs per new record with `DedupeKey` (`domains/education/fees-installments.md`); sections are assigned after, respecting class capacity (`domains/education/enrollment.md`).
- Carry forward: each student's unpaid amount at close becomes one `PreviousYearBalance` fee line in the new year, unique `(TenantId, StudentId, ToYearId, Kind)`; the old installments are marked `CarriedForward` with a link in the same transaction, so a later payment is allocated to the new line and the debt is never counted twice.
- `Leave` (did not re-register) and `Graduate` end the student's active status after the year closes; guardian links stay for certificates and records, read-only.
- Guardians are notified once when results and decisions are published, with "results are available"; the decision itself is read in the app.

### Advanced — adds

- Section balancing by a solver (gender, language track, previous section mixing) produces a draft for staff approval.
- Group schools with different calendars: each tenant has its own years; group reports map them by name.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Apply" run twice, or the job retried after a timeout | Unique `(TenantId, StudentId, AcademicYearId)`: the second run inserts nothing and schedules no new fee jobs |
| A final grade re-published after decisions were computed, before apply | Recompute changes that student's `Auto` decision; an `Override` stays and is flagged for review |
| A regrade after apply turns `Retain` into `Promote` | Staff move the student's next-year record to the higher grade explicitly, audited; fees regenerate as adjustment lines |
| Student in second round passes in August | Decision recomputed to `Promote`, applied alone, fee schedule generated; seat assigned in a section with space |
| Student owes 3,000.00 EGP from last year | One `PreviousYearBalance` line of 300,000 piasters in the new year; old installments `CarriedForward`; a payment made later lands on the new line |
| Teacher tries to edit attendance of a session in the closed year | `409 YEAR_CLOSED`; nothing written |
| Admin activates the new year while the old one is still `Active` | `409 YEAR_ALREADY_ACTIVE`; the old one moves to `Closing` first |
| Students who joined late with no final results | `Pending`, listed for manual decisions; never promoted automatically |
| Admin requests decisions for another school's student id | `404 NOT_FOUND`; bulk steps read only the tenant's rows |
| Data at 100×: 20,000 students across 14 grades | Decisions computed by one set-based statement per grade from published grades; apply is one insert per rollover plus outbox inserts in chunks of 1,000 (one 20,000-row `EnqueueMany` call exceeds PostgreSQL's 65,535 bind parameters); fee schedules generated by jobs in chunks of 500 |
| Twice / parallel: two admins press "approve decisions" at once | Conditional `DecisionsComputed → DecisionsApproved`; the second gets `409 INVALID_TRANSITION` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ApplyPromotions(Ctx: TCtx, RolloverId: string) {
  return db.transaction(async (Tx) => {
    const [R] = await Tx.select().from(YearRollovers)
      .where(and(eq(YearRollovers.TenantId, Ctx.TenantId), eq(YearRollovers.Id, RolloverId))).for("update")
    if (!R) throw new AppError("NOT_FOUND", 404)
    if (R.Status === "Applied") return { Inserted: 0 }
    if (R.Status !== "DecisionsApproved") throw new AppError("INVALID_TRANSITION", 409, { Status: R.Status })
    const Rows = await Tx.execute<{ StudentId: string }>(sql`
      INSERT INTO "StudentYears" ("TenantId", "StudentId", "AcademicYearId", "GradeId", "Status", "PromotedFromId")
      SELECT D."TenantId", D."StudentId", ${R.ToYearId}, D."ToGradeId", 'Registered', D."Id"
      FROM "PromotionDecisions" D
      JOIN "Students" S ON S."TenantId" = D."TenantId" AND S."Id" = D."StudentId" AND S."Status" = 'Active'
      WHERE D."TenantId" = ${Ctx.TenantId} AND D."FromYearId" = ${R.FromYearId}
        AND D."Decision" IN ('Promote', 'Retain') AND D."ApprovedAt" IS NOT NULL
      ON CONFLICT ("TenantId", "StudentId", "AcademicYearId") DO NOTHING
      RETURNING "StudentId"`)
    for (let I = 0; I < Rows.length; I += 1_000) {
      await EnqueueMany(Tx, Ctx.TenantId, Rows.slice(I, I + 1_000).map((Row) => ({
        Name: "GenerateFeeSchedule", Data: { StudentId: Row.StudentId, AcademicYearId: R.ToYearId }, DedupeKey: `FeeSchedule:${Row.StudentId}:${R.ToYearId}`,
      })))
    }
    await Tx.update(YearRollovers).set({ Status: "Applied", AppliedAt: sql`now()`, AppliedBy: Ctx.UserId })
      .where(and(eq(YearRollovers.TenantId, Ctx.TenantId), eq(YearRollovers.Id, RolloverId)))
    return { Inserted: Rows.length }
  })
}
```

The insert was run on PostgreSQL 16: an approved `Promote` is inserted, an unapproved `Retain` and a `SecondRound` are not, and a second run returns no rows. The outbox rows are written in chunks of 1,000 inside the same transaction: one `EnqueueMany` call is one multi-row `INSERT` with about 5 parameters per job, and 20,000 jobs in one call fail with postgres.js `MAX_PARAMETERS_EXCEEDED` (65,535 parameters; reproduced). The poller sends them gradually. Typechecked against drizzle-orm 0.45.

Other stacks: the same staged row with guarded transitions and set-based, unique-keyed inserts; never a script that loops over students and "moves them up".

## Verify

- [ ] `[M]` A write to any table of a closed year returns `409 YEAR_CLOSED`.
- [ ] `[M]` Two active years cannot exist for one school (database test).
- [ ] `[S]` Applying twice leaves one next-year record and one fee schedule per student.
- [ ] `[S]` Recomputing decisions keeps overrides and changes only automatic ones.
- [ ] `[S]` A carried-forward balance appears once: old installments closed, one new line.
- [ ] `[A]` Section balancing never exceeds a class's capacity.

## Pitfalls

- **"Current year" from today's date** → July belongs to no year and reports break → status-based current year.
- **Updating `GradeId` on the student row** → last year's reports show the new grade → per-year `StudentYears` records.
- **Copying unpaid installments into the new year and leaving the old ones open** → debt counted twice, payments allocated to the wrong year → one carried line, old ones closed.
- **Promoting students with missing results by default** → wrong grade placement discovered in October → `Pending` until decided.

## Related

`domains/education/grading.md` · `domains/education/report-cards.md` · `domains/education/fees-installments.md` · `domains/education/enrollment.md` · `backend/workflows/state-machines.md` · `backend/workflows/bulk-operations.md` · `backend/data/audit-log.md`
