# Grading

- **Situation:** entering marks (رصد الدرجات), weights of assignments, quizzes, midterm and final, computing the total and the letter grade or percentage, rounding (89.5 becomes 90?), students and parents seeing grades, re-grading (اعادة تصحيح / تظلم), publishing results.
- **Skip when:** the school only records a final mark typed by hand with no computation; a column with an audit log is enough.
- **Decision:** raw scores are stored as entered with their maximum; weights are basis points that must sum to 10,000 before publishing; the total is computed with exact decimal or integer math and rounded once, at the final step, by one named rule. Students see only a published snapshot; any change after publishing creates a new version with a reason, audited and notified. Weights, rounding rule, grade boundaries and statuses the owner or the school's regulation states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One teacher, a few assessments, totals shown to the teacher only |
| Standard | Weighted categories, draft vs published, re-grade requests, letter grades |
| Advanced | Several teachers per course, moderation and approval before publishing, transcripts and GPA, regulator rounding rules |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`; a teacher writes only scores for classes they teach (`backend/auth/rbac.md`); students and parents read only their own (`domains/education/parent-portal.md`).
- `Scores(AssessmentId, StudentId, Points numeric(7,2) null, MaxPoints numeric(7,2), Status: Graded | Missing | Excused)`, unique `(TenantId, AssessmentId, StudentId)`. A `CHECK` cannot read another table, so the assessment's `MaxPoints` is copied onto the score row and guarded by `CHECK ("Points" >= 0 AND "Points" <= "MaxPoints")`; changing an assessment's max updates its score rows in the same transaction.
- Score input normalised at the edge (Arabic-Indic digits, `٫`); above `MaxPoints` or negative → 400.
- No floats: compute in `numeric` in SQL, or in integers scaled by 100 in code. Round once, at the final total, with the stated rule (default: half-up to 2 decimals for the percentage, then the boundary table).

### Standard — adds

- `Assessments(CourseId, Category, MaxPoints, WeightBps)`, or category weights; publishing is refused (409 `WEIGHTS_INVALID`) unless weights sum to exactly 10,000.
- `Missing` counts as zero; `Excused` is removed and the remaining weights are scaled up (default: across the course, as in the example; per category if the school's rule says so). Publishing first inserts a `Missing` score for every enrolled student with no row, so a forgotten entry never acts as excused. The rule is one function, tested.
- Grade boundaries are a table `GradeBoundaries` (`>= 90.00` → A, …) with inclusive lower bounds, applied to the rounded total. 89.50 rounds to 89.50 at 2 decimals and stays B; if the regulation rounds to whole numbers first, that is the stated rule.
- Draft vs published: teachers edit drafts; publishing copies the computed totals into `PublishedGrades(CourseId, StudentId, Version, TotalPct, Letter, PublishedAt)`. Students read only `PublishedGrades`, never live computation.
- Changes after publishing: a re-grade updates the draft score with a required reason, writes an audit row (`backend/data/audit-log.md`), and a re-publish creates the course's version N+1; only students whose total or letter changed are notified, once.
- Re-grade requests are rows with status (`Open → Accepted | Rejected`) and a deadline; one open request per student and assessment (unique partial index).
- Final grades lock at the term's close date: after it, changes need the `Grades.Unlock` permission.

### Advanced — adds

- Moderation: a head of department approves before publishing; the approver and time are on the version.
- GPA from credit hours on published versions only.
- Transcripts render from published versions, never from live scores.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Weights 30% + 30% + 39.99% | Publish refused: sum 9,999 bps, 409 `WEIGHTS_INVALID` |
| Total 89.495 with half-up to 2 decimals | 89.50 → B under `>= 90.00` for A; a test pins this |
| Score `"١٨٫٥"` out of 20 | Stored 18.50 |
| Score 21 out of 20 (bonus) | 400 unless the assessment has `AllowsBonus` with its own max |
| Student excused from the midterm (30%) | Remaining 70% scaled to 100%; the transcript shows "Excused" |
| Weight changed after scores exist and grades were published | Draft totals recompute; published versions stay until re-published; re-publishing notifies affected students |
| Teacher edits a score while a re-grade request is open | Allowed; the request shows the change; closing it records accepted or rejected |
| Re-grade request after the deadline | 409 `REGRADE_CLOSED` |
| Old published grades imported from a previous system | Stored as published version 1 with no scores behind them; not recomputed |
| Data at 100×: 3,000 students × 40 assessments (120k score rows), publish for a whole grade | One set-based `INSERT … SELECT` computing totals in SQL through `Assessments (TenantId, CourseId)` and the unique `Scores (TenantId, AssessmentId, StudentId)`, in one transaction per course, under a second per course; no per-student loop of queries |
| Teacher enters scores or publishes for a course they do not teach, or another school's course id | `404 NOT_FOUND`; the course and assessment lookups carry `TenantId` and the teaching or `Grades.Publish` check, nothing written |
| Twice / parallel: two teachers enter the same student's score | `Version` on the score row: the second save gets 409 `EDIT_CONFLICT` with the current value |
| Twice / parallel: "publish" clicked twice | Both carry the same expected version; the course row lock serialises them and the second finds the version already moved and returns it; unique `(TenantId, CourseId, StudentId, Version)` is the backstop |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PublishCourse(Ctx: TCtx, CourseId: string, ExpectedVersion: number) {
  return db.transaction(async (Tx) => {
    const [Course] = await Tx.select().from(Courses)
      .where(and(eq(Courses.TenantId, Ctx.TenantId), eq(Courses.Id, CourseId), CanPublish(Ctx, Courses.Id))).for("update")
    if (!Course) throw new AppError("NOT_FOUND", 404)
    if (Course.PublishedVersion !== ExpectedVersion) return { Version: Course.PublishedVersion }
    const [W] = await Tx.select({ Sum: sql<string>`coalesce(sum(${Assessments.WeightBps}), 0)` })
      .from(Assessments).where(and(eq(Assessments.TenantId, Ctx.TenantId), eq(Assessments.CourseId, CourseId)))
    if (W.Sum !== "10000") throw new AppError("WEIGHTS_INVALID", 409, { SumBps: W.Sum })
    await Tx.execute(sql`
      INSERT INTO "Scores" ("TenantId", "AssessmentId", "StudentId", "Points", "MaxPoints", "Status")
      SELECT ${Ctx.TenantId}, A."Id", E."StudentId", 0, A."MaxPoints", 'Missing'
      FROM "Assessments" A JOIN "Enrollments" E ON E."TenantId" = A."TenantId" AND E."CourseId" = A."CourseId" AND E."Status" = 'Enrolled'
      WHERE A."TenantId" = ${Ctx.TenantId} AND A."CourseId" = ${CourseId}
      ON CONFLICT ("TenantId", "AssessmentId", "StudentId") DO NOTHING`)
    await Tx.execute(sql`
      INSERT INTO "PublishedGrades" ("TenantId", "CourseId", "StudentId", "Version", "TotalPct", "Letter", "PublishedAt")
      SELECT ${Ctx.TenantId}, ${CourseId}, G."StudentId", ${Course.PublishedVersion + 1}, G."TotalPct",
        (SELECT B."Letter" FROM "GradeBoundaries" B WHERE B."TenantId" = ${Ctx.TenantId} AND B."MinPct" <= G."TotalPct" ORDER BY B."MinPct" DESC LIMIT 1), now()
      FROM (SELECT S."StudentId", round(sum(coalesce(S."Points", 0) / A."MaxPoints" * A."WeightBps") FILTER (WHERE S."Status" <> 'Excused')
          / nullif(sum(A."WeightBps") FILTER (WHERE S."Status" <> 'Excused'), 0) * 100, 2) AS "TotalPct"
        FROM "Scores" S JOIN "Assessments" A ON A."TenantId" = S."TenantId" AND A."Id" = S."AssessmentId"
        WHERE A."TenantId" = ${Ctx.TenantId} AND A."CourseId" = ${CourseId}
        GROUP BY S."StudentId") G`)
    await Tx.update(Courses).set({ PublishedVersion: Course.PublishedVersion + 1 }).where(and(eq(Courses.TenantId, Ctx.TenantId), eq(Courses.Id, CourseId)))
    return { Version: Course.PublishedVersion + 1 }
  })
}
```

`CanPublish` is the teaching or `Grades.Publish` condition as SQL, so a course the caller may not publish reads as not found. `round(numeric, 2)` in PostgreSQL is half away from zero, which equals half-up for non-negative grades; `Missing` scores count as `0` points (`coalesce`). The letter comes from `GradeBoundaries(TenantId, MinPct, Letter)` (inclusive lower bounds) in the same insert; a student with every assessment excused gets a null total and letter. Ran on PostgreSQL 16: 89.495 stores `89.50` and `B`.

Other stacks: the same computation in SQL, or a decimal library in code; never native floats.

## Verify

- [ ] `[M]` A score above `MaxPoints` is rejected at the API and by the database.
- [ ] `[S]` 89.495 publishes as 89.50 and letter B under the default boundaries.
- [ ] `[S]` Students cannot read unpublished totals through any endpoint.
- [ ] `[S]` A re-grade after publishing creates version 2 that differs from version 1 only for that student, with an audit row; only that student is notified.
- [ ] `[A]` Publishing without the head's approval returns 409.

## Pitfalls

- **Rounding each assessment, then summing** → totals off by a point at boundaries → round once at the end.
- **Students reading live computed totals** → grades flicker while teachers type → published snapshot.
- **Treating excused as zero** → unfair failures → re-weight by the stated rule.
- **JS float math (`0.3 * 89.5`)** → 89.49999 → numeric in SQL or scaled integers.

## Related

`backend/data/audit-log.md` · `backend/auth/rbac.md` · `backend/data/concurrency.md` · `domains/education/parent-portal.md` · `domains/education/certificates.md`
