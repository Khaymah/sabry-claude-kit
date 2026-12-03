# Live classes

- **Situation:** online live lessons on Zoom, Google Meet or Teams (حصص لايف، اونلاين), one join link for a whole class, the link leaking to a WhatsApp group, students joining from phones on mobile data, attendance taken from who joined, recordings for students who missed the class, a star teacher with thousands of students in one session.
- **Skip when:** one-to-one private lessons booked by a parent; that is a booking with a meeting link (`integrations/video-meeting-links.md`) and nothing class-wide.
- **Decision:** a live class is an ordinary `Sessions` row (`domains/education/attendance.md`) with one provider meeting created by a job through `integrations/video-meeting-links.md` (keyed by `SessionId` instead of `BookingId`); students never receive a shared meeting link, only our join route, which checks the enrollment, payment where the group is paid per session, and the join window, then redirects to a per-student registrant link; attendance is computed after the session from the union of each student's join intervals and written into `Attendance`, where a teacher's manual mark always wins. Join window, attendance threshold, recording rules and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few online classes a week, students join through the app, teacher takes attendance by hand |
| Standard | Per-student join links, automatic attendance from provider events, recordings for enrolled students, reschedules |
| Advanced | Webinars with thousands of students, embedded meeting SDK inside the app, paid per-session access, breakout groups |

## Rules

### Minimum — always, never cut

- Who sees a live class's data (join link, attendance, recording, chat log): enrolled students of that class, linked guardians with `CanViewAttendance` for attendance only, the class's teachers, and staff with `LiveClasses.Manage`. Another class's session id, or another school's, is `404 NOT_FOUND`.
- The join route `GET /live/:SessionId/join` loads the session joined to an active enrollment of the session student, with `TenantId`, and returns `302` to the decrypted link with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; links are encrypted at rest and never logged.
- The teacher's host link is fetched fresh when they press start and never shown to students (`integrations/video-meeting-links.md`).
- Students appear in the meeting as student code plus first name, never full name, phone or email; student-to-student private chat is off; only the host can share screen.
- Cameras are off by default for students. Recording captures the teacher's video and shared screen; recording students' faces needs the school's consent process (confirm with the owner's lawyer, and store the consent per student).

### Standard — adds

- Join window: opens 15 minutes before `StartsAt` and closes at `EndsAt` (defaults); earlier → `409 LIVE_NOT_OPEN` with `OpensAt`; later → `409 LIVE_ENDED`; a cancelled session → `409 SESSION_CANCELLED`; a link not created yet → `409 LIVE_LINK_PENDING`.
- Per-student links: a job registers every enrolled student with the provider before the session (Zoom registrants, or the meeting SDK signed per user) and stores `MeetingRegistrants(SessionId, StudentId, RegistrantId, JoinUrlEnc)` unique `(TenantId, SessionId, StudentId)`. A student who enrolls later is registered by the enrollment's event.
- Attendance: provider join and leave events are verified, deduplicated through `ProcessedWebhooks` (`security/incoming-webhook-verification.md`) and stored as `MeetingParticipation(SessionId, StudentId, JoinedAt, LeftAt)`; a job at `EndsAt + 15 min` merges overlapping intervals per student (two devices never double count), clips them to the session, and upserts `Present` when minutes ≥ 50% of scheduled minutes (default), else `Absent`, with `Source = 'Auto'`.
- A row with `Source = 'Manual'` is never overwritten by the job; a late webhook re-runs the job, which changes only `Auto` rows.
- Recordings are stored privately (`backend/files/video-audio-uploads.md`), visible to students enrolled in the class and its teachers through signed URLs, deleted at the retention date the school sets (default: end of term).
- Rescheduling updates the same meeting and its registrants; students get one notification; guardians with `CanReceiveNotifications` get "the class moved to <time>" with no other detail.

### Advanced — adds

- Large sessions use the provider's webinar product with registrants, created hours before; registration jobs are throttled per connection (`integrations/provider-quotas.md`).
- Paid per-session groups: the join route also requires a paid charge or an active monthly subscription for that session (`domains/education/tutoring-centres-groups.md`); unpaid → `402 PAYMENT_REQUIRED` with the amount, never a silent redirect.
- Embedded SDK: the signature is generated server-side per student and session with a lifetime of minutes; the SDK key secret never reaches the client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student opens the join route 20 minutes early | `409 LIVE_NOT_OPEN` with `OpensAt`; the app shows a countdown |
| A student forwards their join link to a friend in another school | The link is that student's registrant link: the friend appears under the student's name and the teacher can remove them; our route never hands a link to a non-enrolled user (`404`) |
| Student drops three times on mobile data | Intervals summed after merging: 16:00–16:20, 16:22–16:40 and 16:45–17:00 → 53 minutes of 60 → `Present` |
| Same student joins on phone and laptop at once | Overlapping intervals are merged, not added |
| Join and leave webhook delivered twice, or after the job ran | Second copy ignored by `ProcessedWebhooks`; a late event re-runs the job, which updates only `Auto` attendance rows |
| Teacher marked a student present who joined by phone audio under another name | The manual mark stays; the job never overwrites `Source = 'Manual'` |
| A leave event earlier than `StartsAt` (joined 15:45, left 15:55), or a leave timestamped before its join (clock skew, reordered events) | Filtered out before building ranges, so no minutes credited and no `range lower bound must be less than or equal to range upper bound` error failing the whole session's attendance |
| Student requests the join route or a recording for another class's session, or another school's session id | `404 NOT_FOUND`; nothing about the session is revealed |
| Data at 100×: 3,000 students in one session, most clicking join in the first 2 minutes | Registrant links were created by the job in advance; each join is one indexed read on `(SessionId, StudentId)` plus a redirect; no provider call on the click path |
| Twice / parallel: the registration job retried while it was half done | Unique `(TenantId, SessionId, StudentId)` on registrants; already registered students are skipped, so no duplicate registrant at the provider |

## Example — Standard, Bun + Hono + Drizzle

```ts
App.get("/live/:SessionId/join", async (C) => {
  const Ctx = C.get("Ctx")
  const SessionId = C.req.param("SessionId")
  const StudentId = Ctx.StudentId
  if (!StudentId || !z.uuid().safeParse(SessionId).success) throw new AppError("NOT_FOUND", 404)
  const [Row] = await db.select({ StartsAt: Sessions.StartsAt, EndsAt: Sessions.EndsAt, Status: Sessions.Status, JoinUrlEnc: MeetingRegistrants.JoinUrlEnc })
    .from(Sessions)
    .innerJoin(Enrollments, and(eq(Enrollments.TenantId, Sessions.TenantId), eq(Enrollments.ClassId, Sessions.ClassId), eq(Enrollments.StudentId, StudentId), eq(Enrollments.Status, "Enrolled")))
    .leftJoin(MeetingRegistrants, and(eq(MeetingRegistrants.TenantId, Sessions.TenantId), eq(MeetingRegistrants.SessionId, Sessions.Id), eq(MeetingRegistrants.StudentId, StudentId)))
    .where(and(eq(Sessions.TenantId, Ctx.TenantId), eq(Sessions.Id, SessionId)))
  if (!Row) throw new AppError("NOT_FOUND", 404)
  if (Row.Status === "Cancelled") throw new AppError("SESSION_CANCELLED", 409)
  const OpensAt = new Date(Row.StartsAt.getTime() - 15 * 60_000)
  if (Ctx.Now < OpensAt) throw new AppError("LIVE_NOT_OPEN", 409, { OpensAt: OpensAt.toISOString() })
  if (Ctx.Now > Row.EndsAt) throw new AppError("LIVE_ENDED", 409)
  if (!Row.JoinUrlEnc) throw new AppError("LIVE_LINK_PENDING", 409)
  C.header("Cache-Control", "no-store")
  C.header("Referrer-Policy", "no-referrer")
  return C.redirect(await Decrypt(Row.JoinUrlEnc), 302)
})

export function AttendedMinutes(Tx: TTx, TenantId: string, SessionId: string) {
  return Tx.execute<{ StudentId: string; Minutes: number }>(sql`
    SELECT M."StudentId", (extract(epoch FROM sum(upper(M.R) - lower(M.R))) / 60)::int AS "Minutes"
    FROM (
      SELECT P."StudentId", unnest(range_agg(tstzrange(GREATEST(P."JoinedAt", S."StartsAt"), LEAST(coalesce(P."LeftAt", S."EndsAt"), S."EndsAt")))) AS R
      FROM "MeetingParticipation" P JOIN "Sessions" S ON S."TenantId" = P."TenantId" AND S."Id" = P."SessionId"
      WHERE P."TenantId" = ${TenantId} AND P."SessionId" = ${SessionId}
        AND P."JoinedAt" < S."EndsAt" AND coalesce(P."LeftAt", S."EndsAt") > S."StartsAt" AND (P."LeftAt" IS NULL OR P."LeftAt" > P."JoinedAt")
      GROUP BY P."StudentId") M
    GROUP BY M."StudentId"`)
}
```

`range_agg` (PostgreSQL 14+) merges overlapping intervals, so two devices or a reconnect overlap count once; the query was run on PostgreSQL 16 (16:00–16:30 plus 16:10–16:30 plus 16:50–open gives 40 minutes; the three-drop row gives 53; without the `LeftAt > JoinedAt` filter one inverted row fails the whole query). Enrolled students missing from the result are `Absent`. The job then upserts `Attendance` with `WHERE "Attendance"."Source" = 'Auto'` in the conflict clause. Typechecked against drizzle-orm 0.45 and hono 4.

Other stacks: the same union of intervals in SQL, or merge sorted intervals in code; never sum raw join durations.

## Verify

- [ ] `[M]` The join route returns 404 for a student not enrolled in the session's class and for another school's session id.
- [ ] `[M]` No API response or log line contains a provider join URL except the `Location` header of the join redirect.
- [ ] `[S]` Overlapping intervals from two devices count once.
- [ ] `[S]` A manual attendance mark survives the automatic job and a late webhook.
- [ ] `[S]` Recordings are unreachable by students of other classes and gone after the retention date.
- [ ] `[A]` An unpaid per-session student gets `402 PAYMENT_REQUIRED` at the join route.

## Pitfalls

- **One meeting link pasted in the class WhatsApp group** → outsiders join and attendance is unknowable → our join route and per-student registrant links.
- **Summing join durations** → two devices count double → merge intervals first.
- **Auto attendance overwriting the teacher** → the teacher's correction disappears after a late webhook → `Source` and manual wins.
- **Public or unlisted recording links** → children's lessons on the open internet → private storage and signed URLs.

## Related

`integrations/video-meeting-links.md` · `domains/education/attendance.md` · `domains/education/timetables.md` · `domains/education/tutoring-centres-groups.md` · `security/incoming-webhook-verification.md` · `backend/files/video-audio-uploads.md` · `security/personal-data.md`
