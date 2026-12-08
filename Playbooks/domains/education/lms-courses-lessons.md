# Courses and lessons (LMS)

- **Situation:** an online course with modules and lessons (كورس اونلاين، دروس، محاضرات مسجلة), lessons that open week by week (drip), "mark as complete", progress percentage, the student skipping to the end of the video, a teacher editing a lesson after students finished it, completion that triggers a certificate.
- **Skip when:** the school only uploads files to a shared folder with no progress or completion; `backend/files/uploads.md` and a permission check are enough.
- **Decision:** a lesson is readable only through an active enrollment (or entitlement) of the student in a run of its course, checked in the same query that returns the lesson; progress is one row per `(EnrollmentId, LessonId)` updated by server-credited heartbeats (watched time capped by real elapsed time), and course completion is stamped once by a conditional update when the last required lesson completes, never recomputed away when content changes later. Release rules, completion thresholds, statuses and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Recorded lessons for enrolled students, a simple "done" per lesson |
| Standard | Drip release, video progress credited by the server, completion and certificates, content edits after launch |
| Advanced | Cohort runs with live and recorded parts, prerequisites between courses, offline downloads in the mobile app, SCORM or xAPI packages |

## Rules

### Minimum — always, never cut

- Who sees a student's progress: the student, linked guardians with `CanViewGrades` (`domains/education/parent-portal.md`), teachers of that course run, and staff with `Courses.ViewProgress`. Another student's enrollment or another school's lesson id is `404`, never `403`.
- Every lesson read joins `Lessons → Classes (course run) → Enrollments` with `TenantId`, `StudentId = session student`, `Enrollments.Status = 'Enrolled'` and `Lessons.Status = 'Published'`; never load the lesson by id and check enrollment afterwards (`security/idor-object-access.md`).
- Media is private and served by short-lived signed URLs after that check (`backend/files/signed-urls-storage.md`); a URL is never stored in the lesson row or cached past its life. Paid video protection is `domains/education/video-content-protection.md`.
- `LessonProgress(TenantId, EnrollmentId, LessonId, MaxPositionSeconds, WatchedSeconds, DurationSeconds, LastBeatAt, CompletedAt)` unique `(TenantId, EnrollmentId, LessonId)`; writes are one upsert, never read-then-write.
- Inputs validated at the edge: `PositionSeconds` and `DeltaSeconds` integers, `0 ≤ Delta ≤ 60`, position at most the lesson duration; anything else → `400 VALIDATION_FAILED`.

### Standard — adds

- Structure: `Courses → Modules → Lessons(Position, Kind: Video | Text | Quiz | File, IsRequired, IsPreview, ReleaseAfterDays null, ReleaseOn date null, Status: Draft | Published | Archived)`; ordering by `Position` (`backend/data/manual-ordering-positions.md`).
- Drip: a lesson opens on `ReleaseOn` or on the Cairo date of `EnrolledAt` + `ReleaseAfterDays`, compared with today's Cairo date (`backend/data/time-zones.md`). A locked lesson returns `409 LESSON_LOCKED` with `UnlocksOn`; its media URL is never signed.
- Watched time is credited by the server: each heartbeat adds `LEAST(DeltaSeconds, 2 × seconds since LastBeatAt)` (2 = the highest playback speed allowed), capped at the duration; seeking to the end moves `MaxPositionSeconds` but credits nothing.
- A video lesson completes when `WatchedSeconds ≥ 90%` of `DurationSeconds` (default); text and file lessons complete on an explicit "done" call; quiz lessons when the attempt passes (`domains/education/exams-online.md`). `CompletedAt` is set once with `COALESCE` and never cleared.
- Course completion: when a lesson completes, lock the enrollment row (`FOR UPDATE`), then one conditional `UPDATE "Enrollments" SET "CompletedAt" = now() WHERE "CompletedAt" IS NULL AND NOT EXISTS (required published lesson without completed progress)`; a row back enqueues the certificate job with `DedupeKey` `Cert:<EnrollmentId>` (`domains/education/certificates.md`).
- Content edits after launch: replacing a lesson's video keeps its `LessonId` and progress; removing a lesson sets `Archived`, never deletes rows with progress. Adding a required lesson does not revoke anyone's course `CompletedAt`; the percentage shown uses current required lessons, capped at 100.
- Preview lessons (`IsPreview`) are readable without enrollment, rate-limited per IP, and still served through signed URLs.

### Advanced — adds

- Prerequisites: enrolling in course B requires a completed enrollment in course A, checked in the enrollment transaction (`domains/education/enrollment.md`).
- Offline downloads in the app: encrypted per device with a licence that expires (default 30 days) and is refused once the enrollment ends; progress made offline syncs as heartbeats with device time ignored.
- SCORM or xAPI packages run in a sandboxed iframe on a separate origin; their reported completion is stored but the server-credited rule decides certificates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student drags the player to the last second of a 40-minute lesson | `MaxPositionSeconds` = 2,400, `WatchedSeconds` unchanged, lesson not complete |
| Student watches at 2× speed | Credited up to twice the real elapsed time, so a 40-minute lesson completes after about 18 real minutes (90%) |
| Lesson with `ReleaseAfterDays = 7`, enrolled 2026-10-01 23:30 Cairo (20:30 UTC, summer time) | Opens on 2026-10-08 Cairo date; on 2026-10-07 the lesson returns `409 LESSON_LOCKED` with `UnlocksOn: "2026-10-08"` |
| Teacher adds a required lesson after 200 students completed the course | Their `CompletedAt` and certificates stay; their percentage shows 100%; the new lesson shows as new |
| Teacher replaces a 20-minute video with a 30-minute one | `DurationSeconds` on progress rows updates on the next heartbeat; lessons already completed stay completed |
| Enrollment dropped or refunded mid-course | Next lesson read and heartbeat return `404`; progress rows are kept for reports and for re-enrollment |
| Student posts a heartbeat for a lesson of a course they are not enrolled in, or another school's lesson id | `404 NOT_FOUND`; the upsert's `SELECT` matches nothing, no row is created |
| Old completions imported from a previous platform | Inserted with `CompletedAt` from the import and `WatchedSeconds = DurationSeconds`; never recomputed by the heartbeat rule |
| Data at 100×: 20,000 students watching at 20:00, heartbeat every 30 s (about 700 writes/s) | One upsert per beat by the unique `(TenantId, EnrollmentId, LessonId)`, no reads first; course percentage read from progress counts only on page load; completion check runs only when a lesson's `CompletedAt` was just set |
| Twice / parallel: the same lesson open in two tabs, both sending heartbeats | Each beat is credited at most twice the time since the previous beat of either tab, so the total never exceeds two times real time; one row |
| Twice / parallel: the last two required lessons complete in two requests at once | Each locks the enrollment row before the completion check, so the second check sees the first lesson committed: exactly one request stamps `CompletedAt` and enqueues the certificate. Without the lock both checks miss the other's lesson and the course never completes (reproduced on PostgreSQL 16) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function LessonHeartbeat(Ctx: TCtx, LessonId: string, PositionSeconds: number, DeltaSeconds: number) {
  return db.transaction(async (Tx) => {
    const Rows = await Tx.execute<{ EnrollmentId: string; JustCompleted: boolean }>(sql`
      INSERT INTO "LessonProgress" ("TenantId", "EnrollmentId", "LessonId", "MaxPositionSeconds", "WatchedSeconds", "DurationSeconds", "LastBeatAt")
      SELECT L."TenantId", E."Id", L."Id", LEAST(${PositionSeconds}, L."DurationSeconds"), 0, L."DurationSeconds", now()
      FROM "Lessons" L
      JOIN "Classes" C ON C."TenantId" = L."TenantId" AND C."CourseId" = L."CourseId"
      JOIN "Enrollments" E ON E."TenantId" = C."TenantId" AND E."ClassId" = C."Id"
      WHERE L."TenantId" = ${Ctx.TenantId} AND L."Id" = ${LessonId} AND L."Status" = 'Published' AND L."Kind" = 'Video'
        AND E."StudentId" = ${Ctx.StudentId} AND E."Status" = 'Enrolled'
        AND coalesce(L."ReleaseOn", (E."EnrolledAt" AT TIME ZONE ${Ctx.Zone})::date + coalesce(L."ReleaseAfterDays", 0)) <= (now() AT TIME ZONE ${Ctx.Zone})::date
      ORDER BY E."EnrolledAt" DESC LIMIT 1
      ON CONFLICT ("TenantId", "EnrollmentId", "LessonId") DO UPDATE SET
        "DurationSeconds" = EXCLUDED."DurationSeconds",
        "MaxPositionSeconds" = GREATEST("LessonProgress"."MaxPositionSeconds", EXCLUDED."MaxPositionSeconds"),
        "WatchedSeconds" = LEAST(EXCLUDED."DurationSeconds", "LessonProgress"."WatchedSeconds"
          + LEAST(${DeltaSeconds}, 2 * GREATEST(0, extract(epoch FROM now() - "LessonProgress"."LastBeatAt"))::int)),
        "LastBeatAt" = now(),
        "CompletedAt" = coalesce("LessonProgress"."CompletedAt", CASE WHEN 10 * LEAST(EXCLUDED."DurationSeconds", "LessonProgress"."WatchedSeconds"
          + LEAST(${DeltaSeconds}, 2 * GREATEST(0, extract(epoch FROM now() - "LessonProgress"."LastBeatAt"))::int)) >= 9 * EXCLUDED."DurationSeconds" THEN now() END)
      RETURNING "EnrollmentId", coalesce("CompletedAt" = now(), false) AS "JustCompleted"`)
    if (!Rows.length) throw await NoLessonAccess(Ctx, LessonId)
    const [P] = Rows
    if (!P.JustCompleted) return { Completed: false }
    await Tx.execute(sql`SELECT 1 FROM "Enrollments" WHERE "TenantId" = ${Ctx.TenantId} AND "Id" = ${P.EnrollmentId} FOR UPDATE`)
    const Done = await Tx.execute<{ Id: string }>(sql`
      UPDATE "Enrollments" E SET "CompletedAt" = now()
      WHERE E."TenantId" = ${Ctx.TenantId} AND E."Id" = ${P.EnrollmentId} AND E."CompletedAt" IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM "Lessons" L JOIN "Classes" C ON C."TenantId" = L."TenantId" AND C."CourseId" = L."CourseId"
          WHERE C."Id" = E."ClassId" AND L."TenantId" = E."TenantId" AND L."Status" = 'Published' AND L."IsRequired"
            AND NOT EXISTS (SELECT 1 FROM "LessonProgress" P WHERE P."EnrollmentId" = E."Id" AND P."LessonId" = L."Id" AND P."CompletedAt" IS NOT NULL))
      RETURNING E."Id"`)
    if (Done.length) await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "IssueCertificate", Data: { EnrollmentId: P.EnrollmentId }, DedupeKey: `Cert:${P.EnrollmentId}` }])
    return { Completed: true, CourseCompleted: Done.length > 0 }
  })
}
```

`NoLessonAccess` re-reads with the same joins minus the release condition and returns `409 LESSON_LOCKED` with `UnlocksOn` when only the date blocks it, else `404 NOT_FOUND`. `now()` is the transaction start, so `"CompletedAt" = now()` is true only for the row this statement just completed. Typechecked against drizzle-orm 0.45 (postgres-js driver); both statements were run on PostgreSQL 16 (a 20 s gap with `Delta = 60` credits 40 s; two last lessons completing at once give one course completion only with the `FOR UPDATE`).

Other stacks: the same single upsert with the credit cap in SQL; never trust a "completed" flag or a watched total sent by the client.

## Verify

- [ ] `[M]` A heartbeat or lesson read for a non-enrolled student and for another school's lesson returns 404 and creates no row.
- [ ] `[S]` Seeking to the end without watching leaves the lesson incomplete.
- [ ] `[S]` Two tabs sending heartbeats for 10 real minutes credit at most 20 minutes.
- [ ] `[S]` A drip lesson's media URL is not signed before its Cairo release date.
- [ ] `[S]` Completing the last two required lessons in parallel stamps the course once and enqueues one certificate job.
- [ ] `[A]` An offline download licence is refused after the enrollment is dropped.

## Pitfalls

- **Progress = the furthest position the player reported** → students skip to the end and "complete" → credit watched time capped by server elapsed time.
- **Recomputing completion from current lessons on every read** → adding a lesson un-completes graduates and their certificates → stamp `CompletedAt` once.
- **Deleting a lesson row** → progress and completion history vanish → `Archived`.
- **Signed URL stored in the lesson** → shared link keeps working for everyone → sign per request after the enrollment check.

## Related

`domains/education/enrollment.md` · `domains/education/certificates.md` · `domains/education/video-content-protection.md` · `domains/education/exams-online.md` · `domains/commerce/digital-products.md` · `backend/files/signed-urls-storage.md` · `backend/data/time-zones.md`
