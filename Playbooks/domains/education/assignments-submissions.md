# Assignments and submissions

- **Situation:** homework and assignments (واجب، تكليفات، ابحاث), students uploading photos or PDFs of their work, the deadline at midnight, late submissions and penalties, an extension for one student, resubmitting after feedback, the teacher grading and returning work, "I submitted but the system says late".
- **Skip when:** homework is checked on paper and only a mark is typed in; that is `domains/education/grading.md` alone.
- **Decision:** each submit freezes an immutable revision row whose `SubmittedAt` is the database clock at the moment of the submit call (files are uploaded and scanned before it), compared with the student's effective deadline (extension, else the assignment's); lateness is stored as a fact and the penalty is applied only when grading, so a waived or changed penalty never rewrites the submission. Deadlines, grace, penalty rules, statuses and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Teacher posts homework, students upload one file before a deadline, teacher marks it |
| Standard | Late window and penalties, per-student extensions, resubmission until graded, feedback released to students and guardians, grades flowing to the gradebook |
| Advanced | Group assignments, rubrics, peer review, similarity or AI-writing signals, bulk download for offline marking |

## Rules

### Minimum — always, never cut

- Who sees a submission: the student, linked guardians with `CanViewGrades` (`domains/education/parent-portal.md`), teachers of that class, and staff with `Assignments.ViewAll`. Classmates never see each other's work. Another student's submission id, or any id from another school, is `404`.
- The student comes from the session; the assignment is loaded joined to an active `Enrollments` row of that student in the assignment's class, with `TenantId`, in the submit transaction.
- Files go through `backend/files/uploads.md` and `backend/files/virus-scanning.md` before submit: a file id is accepted only if it belongs to the caller (`404` otherwise) and is scanned clean (`409 FILE_NOT_READY` otherwise). Downloads are signed URLs issued after the visibility check.
- Edge validation: at most 10 distinct file ids (default), each file at most 20 MB of PDF, JPEG, PNG, HEIC or DOCX by content type, `Text` at most 20,000 characters; else `400 VALIDATION_FAILED` with every field error.
- `SubmittedAt` is `now()` in the database, never a client time; a revision is never updated after insert.

### Standard — adds

- `Assignments(ClassId, DueAt timestamptz, LateUntil null, AllowResubmit, LatePenaltyBpsPerDay, MaxLatePenaltyBps, AssessmentId, Status: Draft | Published | Closed)`. A due date typed as a Cairo date defaults to 23:59 Cairo and is converted once to an instant (`backend/data/time-zones.md`); a local time inside the spring DST gap is `400 VALIDATION_FAILED`.
- `AssignmentExtensions(AssignmentId, StudentId, DueAt, LateUntil, GrantedBy, Reason)` unique `(TenantId, AssignmentId, StudentId)`; the effective deadline is the extension's, else the assignment's.
- `Submissions(AssignmentId, StudentId, RevisionNo, IsCurrent, SubmittedAt, IsLate, IdempotencyKey, Status: Submitted | Returned | Graded)` unique `(TenantId, AssignmentId, StudentId, RevisionNo)` and partial unique `(TenantId, AssignmentId, StudentId) WHERE "IsCurrent"`.
- After `LateUntil` (or `DueAt` when there is no late window) submit is `409 SUBMISSION_CLOSED`. Resubmitting is allowed while `AllowResubmit` and the current revision is not `Graded`; a `Returned` revision may always be resubmitted; else `409 ALREADY_SUBMITTED`.
- Late penalty at grading: days late = whole 24-hour periods started after the deadline (25 h late = 2 days), penalty = `LEAST(days × LatePenaltyBpsPerDay, MaxLatePenaltyBps)`; raw points, penalty and final points are stored on the grade; a waiver needs a reason and is audited (`backend/data/audit-log.md`).
- The teacher grades a named `RevisionNo`; if the student submitted a newer one meanwhile, `409 REVISION_CHANGED`. The final points are upserted into `Scores` for the assignment's `AssessmentId` (`domains/education/grading.md`), so the gradebook's draft and publish rules apply.
- Feedback and grade are visible to the student and guardians only after the teacher releases them (`ReleasedAt`), never while drafting.
- Reminders ("due tomorrow") go to the student; guardians get a weekly missing-work summary with titles and dates only, no marks (`backend/workflows/reminders-escalations.md`).

### Advanced — adds

- Group assignments: `SubmissionGroups` with members from the same class; one current revision per group; the grade copies to each member with an individual override.
- Rubrics: criteria rows with points; the total is their sum, checked against the assessment's maximum.
- Similarity or AI-writing scores are signals stored for the teacher; never an automatic zero.
- Bulk download of all current revisions as a zip built by a job (`backend/reliability/long-jobs-progress-resume.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Due 23:59 Cairo; submit call reaches the server at 23:58:59 | On time; `IsLate = false` |
| A 150 MB video finishes uploading at 00:03 and the student presses submit at 00:04 | Late by the submit time; schools wanting leniency set a grace period on the assignment, never by trusting the upload start |
| Extension to Thursday for one student | Only that student's deadline moves; classmates submitting Thursday are late |
| 25 hours late at 10% a day, cap 30%, raw 18/20 | 2 days → 20% → final 14.40; the submission row still shows raw lateness |
| Student resubmits while the teacher has revision 1 open | Teacher's save on revision 1 → `409 REVISION_CHANGED` with the new revision number |
| Student attaches a file id uploaded by a classmate | `404 NOT_FOUND`; nothing submitted |
| File still being scanned | `409 FILE_NOT_READY`; the client retries after the scan |
| Student posts to an assignment of a class they left, or another school's assignment id | `404 NOT_FOUND` from the enrollment join |
| Old assignments imported with due times without a zone | Migration reads them as Cairo local time and stores instants; never as UTC |
| Data at 100×: a 2,000-student course where 1,500 submit in the last 10 minutes | Each submit locks only that student's current revision; no assignment-row lock; teacher list reads the partial index `(AssignmentId) WHERE "IsCurrent"` with keyset pages; downloads are signed URLs, never proxied |
| Twice / parallel: double tap on submit, or two devices | The same `IdempotencyKey` returns the existing revision; two different keys race on `RevisionNo` and the unique index lets one win, the other returns the current revision |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function Submit(Ctx: TCtx, AssignmentId: string, FileIds: string[], Text: string | null, IdemKey: string) {
  const StudentId = Ctx.StudentId
  if (!StudentId) throw new AppError("NOT_FOUND", 404)
  try {
    return await db.transaction(async (Tx) => {
      const Ext = and(eq(AssignmentExtensions.AssignmentId, Assignments.Id), eq(AssignmentExtensions.StudentId, StudentId))
      const [A] = await Tx.select({
        AllowResubmit: Assignments.AllowResubmit,
        IsOpen: sql<boolean>`now() <= coalesce(${AssignmentExtensions.LateUntil}, ${AssignmentExtensions.DueAt}, ${Assignments.LateUntil}, ${Assignments.DueAt})`,
        IsLate: sql<boolean>`now() > coalesce(${AssignmentExtensions.DueAt}, ${Assignments.DueAt})`,
      }).from(Assignments)
        .innerJoin(Enrollments, and(eq(Enrollments.TenantId, Assignments.TenantId), eq(Enrollments.ClassId, Assignments.ClassId), eq(Enrollments.StudentId, StudentId), eq(Enrollments.Status, "Enrolled")))
        .leftJoin(AssignmentExtensions, Ext)
        .where(and(eq(Assignments.TenantId, Ctx.TenantId), eq(Assignments.Id, AssignmentId), eq(Assignments.Status, "Published")))
      if (!A) throw new AppError("NOT_FOUND", 404)
      const Mine = and(eq(Submissions.TenantId, Ctx.TenantId), eq(Submissions.AssignmentId, AssignmentId), eq(Submissions.StudentId, StudentId), eq(Submissions.IsCurrent, true))
      const [Prev] = await Tx.select().from(Submissions).where(Mine).for("update")
      if (Prev?.IdempotencyKey === IdemKey) return Prev
      if (!A.IsOpen) throw new AppError("SUBMISSION_CLOSED", 409)
      if (Prev && Prev.Status !== "Returned" && (Prev.Status === "Graded" || !A.AllowResubmit)) throw new AppError("ALREADY_SUBMITTED", 409)
      const Owned = FileIds.length ? await Tx.select({ Id: Files.Id, ScanStatus: Files.ScanStatus }).from(Files)
        .where(and(eq(Files.TenantId, Ctx.TenantId), eq(Files.OwnerUserId, Ctx.UserId), inArray(Files.Id, FileIds))) : []
      if (Owned.length !== FileIds.length) throw new AppError("NOT_FOUND", 404)
      if (Owned.some((F) => F.ScanStatus !== "Clean")) throw new AppError("FILE_NOT_READY", 409)
      if (Prev) await Tx.update(Submissions).set({ IsCurrent: false }).where(and(Mine, eq(Submissions.Id, Prev.Id)))
      const [Row] = await Tx.insert(Submissions).values({
        TenantId: Ctx.TenantId, AssignmentId, StudentId, RevisionNo: (Prev?.RevisionNo ?? 0) + 1, IsCurrent: true,
        Status: "Submitted", IsLate: A.IsLate, Text, IdempotencyKey: IdemKey, SubmittedAt: sql`now()`,
      }).returning()
      if (FileIds.length) await Tx.insert(SubmissionFiles).values(FileIds.map((FileId) => ({ TenantId: Ctx.TenantId, SubmissionId: Row.Id, FileId })))
      return Row
    })
  } catch (Err) {
    if (PgCode(Err) !== "23505") throw Err
    const [Current] = await db.select().from(Submissions).where(and(eq(Submissions.TenantId, Ctx.TenantId), eq(Submissions.AssignmentId, AssignmentId), eq(Submissions.StudentId, StudentId), eq(Submissions.IsCurrent, true)))
    return Current
  }
}
```

`FileIds` is de-duplicated by the edge schema (`z.array(z.uuid()).max(10)` plus a uniqueness refine), so the length comparison is exact. drizzle-orm 0.44+ wraps driver errors, so the PostgreSQL code is read with `PgCode` (`cause.errno ?? cause.code ?? code`, checked on 0.45.4). `IsOpen` falls back from the extension's late window to its due time, then the assignment's. Typechecked against drizzle-orm 0.45.

Other stacks: the same rule; the deadline comparison happens in SQL with the database clock, never in the browser.

## Verify

- [ ] `[M]` A submission for another student's assignment or with a classmate's file id returns 404 and writes nothing.
- [ ] `[M]` A request one second after the effective deadline is marked late whatever the client clock says.
- [ ] `[S]` An extension changes lateness only for that student.
- [ ] `[S]` Grading revision 1 after revision 2 arrived returns `409 REVISION_CHANGED`.
- [ ] `[S]` Guardians cannot read feedback before `ReleasedAt`.
- [ ] `[A]` A group grade copies to every member and keeps individual overrides.

## Pitfalls

- **Deadline checked in the browser** → changed PC clocks submit "on time" → database `now()` at submit.
- **Penalty baked into the stored submission** → a waiver needs data surgery → store lateness, apply penalty at grading.
- **Overwriting the previous file on resubmit** → disputes cannot be settled → immutable revisions.
- **Accepting any file id in the body** → students attach a classmate's work → owner and tenant in the file query.

## Related

`domains/education/grading.md` · `domains/education/parent-portal.md` · `backend/files/uploads.md` · `backend/files/virus-scanning.md` · `backend/workflows/multi-step-submissions-review.md` · `backend/reliability/idempotency.md` · `backend/data/time-zones.md`
