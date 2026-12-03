# Report cards

- **Situation:** the term or monthly report card (الشهادة، نتيجة الترم، كشف الدرجات), grades plus attendance plus teacher comments on one page, rank in class (الترتيب), pass / fail / second round (دور تاني), PDF for parents, releasing results for a whole grade on one day, a grade corrected after release, "hold the report card until fees are paid".
- **Skip when:** the school only shows the grades screen from `domains/education/grading.md` and never issues a term document.
- **Decision:** a report card is an immutable versioned snapshot per student and term, generated from the latest published grade versions, the term attendance summary and approved comments, and released for a whole class at once; guardians and students only ever see released versions, and a correction produces a new version that supersedes the old one, never an edit. Layout, scales, rank rules and hold policies the owner or the regulation states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One report per term with published grades, printed by the school |
| Standard | Snapshot versions, class release, PDFs for guardians, comments, corrections with re-release, rank when enabled |
| Advanced | Ministry formats per stage, monthly reports, second-round results, digitally signed PDFs, bulk printing |

## Rules

### Minimum — always, never cut

- Who sees a report card: the student, linked guardians with `CanViewGrades` (`domains/education/parent-portal.md`), the homeroom teacher, and staff with `ReportCards.View`. Subject teachers see only their own course's grades through grading, not the whole card. Another child's card, or another school's, is `404`.
- Generation reads only published grades (`PublishedGrades`, latest version per course, `domains/education/grading.md`) and stores the versions it used; never live scores. A course of the class with nothing published blocks generation with `409 GRADES_NOT_PUBLISHED` listing the courses.
- `ReportCards(TermId, ClassId, StudentId, Version, Status: Draft | Released | Superseded, Data jsonb, ReleasedAt, PdfFileId, PdfSha256)` unique `(TenantId, TermId, StudentId, Version)` and partial unique `(TenantId, TermId, StudentId) WHERE "Status" = 'Released'`.
- `Data` is the complete snapshot (names, courses, totals, letters, attendance numbers, comments, scale used); rendering a card never joins live tables.
- PDFs are rendered once per released version by a job (`backend/files/pdf-generation.md`), stored privately with their hash, and downloaded through an app route that re-checks access and redirects to a short-lived signed URL.

### Standard — adds

- Attendance on the card is the term summary with numerator and denominator (`domains/education/attendance.md`); behaviour appears only as the summary the school chooses from notes marked visible to guardians (`domains/education/student-behaviour-notes.md`).
- Comments: `ReportCardComments(TermId, StudentId, Kind: Homeroom | Principal | Course, AuthorId, Text)` at most 1,000 characters each, about that student only; they are copied into `Data` when the class is released, so later edits need a new version.
- Release per class by `ReportCards.Release`: one transaction moves that class's `Draft` cards to `Released`, marks any earlier `Released` version `Superseded`, and enqueues PDF rendering and one notification per guardian ("the term report is available") with no grades in the message.
- Correction after release (a re-published grade, a wrong comment): regenerate that student's card as a new `Draft` version, release it alone, notify that student's guardians once; the old version stays for staff history.
- Rank (الترتيب) only when the school enables it: competition ranking over the class's totals at generation (ties share a rank: 1, 2, 2, 4), stored in `Data`; never a list of other students, their names or totals.
- Grade descriptors, pass marks and stage formats (primary levels, preparatory and secondary totals) come from a dated `GradeScales` table the school confirms each year, never from code.
- Holding cards for unpaid fees is a policy flag, default off; whether it is lawful is for the owner's lawyer to confirm. When on, cards are still generated, the student is listed on the hold report, and release to that family waits; the school, not the system, decides each case.

### Advanced — adds

- Second-round (دور تاني) results produce a new version of the final card after the re-exam is published; the first version stays as history.
- Signed PDFs and a verification code reuse `domains/education/certificates.md`.
- Bulk printing: one merged PDF per class built from the stored per-student PDFs, in roll-number order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Release day: guardian opens the card before the class is released | Only `Released` versions are readable: `404 NOT_FOUND` until release, identical to a missing card |
| Math grade re-published (version 2) after cards were released | Staff regenerate that student's card as version 2 and release it; version 1 becomes `Superseded`; only that family is notified |
| One course of the class not yet published | `409 GRADES_NOT_PUBLISHED` with the course ids; nothing generated |
| Two students tie at 96.50 for first place | Both rank 1; the next student is rank 3 |
| Student joined the class in November | Attendance denominator starts at the enrollment date; courses list only what they were enrolled in |
| Guardian requests another child's card or PDF, or a card id from another school | `404 NOT_FOUND`; the route loads through the guardian link with `TenantId` |
| Cards from a previous system imported as PDFs | Stored as version 1 `Released` with the PDF and a minimal `Data`; never regenerated |
| Data at 100×: 3,000 students × 12 courses released on one morning | Generation is one set-based insert per class reading the latest published version per course with `DISTINCT ON`; PDFs rendered by a queue with bounded workers; guardians hitting the page read the stored row and PDF, no recomputation |
| Twice / parallel: "release" clicked twice for the same class | Conditional `Draft → Released`; the second call finds no drafts and returns the released count; one PDF job and one notice per card by `DedupeKey` |
| Twice / parallel: generation job retried after a timeout | Drafts of the class are deleted and rebuilt in one transaction under the class row lock; unique `(TenantId, TermId, StudentId, Version)` keeps one draft each |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GenerateClassCards(Ctx: TCtx, TermId: string, ClassId: string) {
  return db.transaction(async (Tx) => {
    const [Cls] = await Tx.select({ Id: Classes.Id }).from(Classes).where(and(eq(Classes.TenantId, Ctx.TenantId), eq(Classes.Id, ClassId))).for("update")
    if (!Cls) throw new AppError("NOT_FOUND", 404)
    const Missing = await Tx.execute<{ CourseId: string }>(sql`
      SELECT C."Id" AS "CourseId" FROM "Courses" C
      WHERE C."TenantId" = ${Ctx.TenantId} AND C."ClassId" = ${ClassId} AND C."TermId" = ${TermId} AND C."PublishedVersion" = 0`)
    if (Missing.length) throw new AppError("GRADES_NOT_PUBLISHED", 409, { CourseIds: Missing.map((R) => R.CourseId) })
    await Tx.execute(sql`DELETE FROM "ReportCards" WHERE "TenantId" = ${Ctx.TenantId} AND "TermId" = ${TermId} AND "ClassId" = ${ClassId} AND "Status" = 'Draft'`)
    return Tx.execute<{ StudentId: string; Version: number }>(sql`
      INSERT INTO "ReportCards" ("TenantId", "TermId", "ClassId", "StudentId", "Version", "Status", "Data")
      SELECT E."TenantId", ${TermId}, ${ClassId}, E."StudentId",
        coalesce((SELECT max(R."Version") FROM "ReportCards" R WHERE R."TenantId" = E."TenantId" AND R."TermId" = ${TermId} AND R."StudentId" = E."StudentId"), 0) + 1,
        'Draft',
        jsonb_build_object(
          'Courses', (SELECT coalesce(jsonb_agg(jsonb_build_object('CourseId', G."CourseId", 'Version', G."Version", 'TotalPct', G."TotalPct", 'Letter', G."Letter") ORDER BY G."CourseId"), '[]'::jsonb)
            FROM (SELECT DISTINCT ON (P."CourseId") P."CourseId", P."Version", P."TotalPct", P."Letter"
              FROM "PublishedGrades" P JOIN "Courses" C ON C."TenantId" = P."TenantId" AND C."Id" = P."CourseId"
              WHERE P."TenantId" = E."TenantId" AND P."StudentId" = E."StudentId" AND C."TermId" = ${TermId}
              ORDER BY P."CourseId", P."Version" DESC) G),
          'Attendance', (SELECT jsonb_build_object('Attended', T."Attended", 'Held', T."Held", 'Excused', T."Excused")
            FROM "TermAttendance" T WHERE T."TenantId" = E."TenantId" AND T."TermId" = ${TermId} AND T."StudentId" = E."StudentId"))
      FROM "Enrollments" E
      WHERE E."TenantId" = ${Ctx.TenantId} AND E."ClassId" = ${ClassId} AND E."Status" = 'Enrolled'
      RETURNING "StudentId", "Version"`)
  })
}
```

The insert was run on PostgreSQL 16: a student with a released version 1 gets draft version 2 holding course version 2 (the latest), and `TotalPct` stays the published `numeric`, never a float. `TermAttendance` is a view over `Attendance` and held `Sessions` per student and term, using the term formula of `domains/education/attendance.md` (no second formula). Rank, names and comments are added to `Data` by the release step in the same pattern. Typechecked against drizzle-orm 0.45.

Other stacks: the same snapshot in one set-based statement; never assemble cards by querying per student and per course.

## Verify

- [ ] `[M]` No endpoint returns a `Draft` card to a student or guardian.
- [ ] `[M]` A guardian of child A gets 404 for child B's card and PDF.
- [ ] `[S]` A re-published grade yields a new version for that student only; the old one is `Superseded`.
- [ ] `[S]` The released card's numbers equal the published grade versions it lists.
- [ ] `[S]` Release notifications contain no marks.
- [ ] `[A]` A second-round result creates a new final version and keeps the first.

## Pitfalls

- **Rendering the card from live grades** → the PDF parents saved disagrees with the screen after a correction → snapshot with versions.
- **Editing a released card** → no proof of what parents were shown → new version, old one superseded.
- **"Top 10 of the class" on every card** → other children's results exposed → own rank only, when enabled.
- **Grades in the SMS** → marks of minors in SMS logs and shared phones → "available in the app".

## Related

`domains/education/grading.md` · `domains/education/attendance.md` · `domains/education/parent-portal.md` · `domains/education/student-behaviour-notes.md` · `domains/education/certificates.md` · `backend/files/pdf-generation.md` · `domains/education/fees-installments.md`
