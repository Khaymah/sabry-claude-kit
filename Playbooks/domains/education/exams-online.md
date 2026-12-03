# Online exams

- **Situation:** timed online exams or quizzes (امتحان اونلاين), the timer, "the internet cut during the exam", auto-save of answers, submitting after time is up, number of attempts, extra time for some students, shuffled questions, cheating concerns.
- **Skip when:** an untimed practice quiz with unlimited attempts and no grade; save answers and score them.
- **Decision:** the server owns time: an attempt row stores `StartedAt` and a fixed `DeadlineAt = min(StartedAt + Duration + ExtraTime, WindowClosesAt)`, every answer is saved per question by upsert and accepted only while `now() <= DeadlineAt + Grace`, and an unsubmitted attempt is closed by a job at the deadline with the answers saved so far. Correct answers never reach the client before the attempt is closed. Durations, grace, attempt limits and scoring rules the owner or the teacher sets win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Short timed quizzes, one attempt, auto-graded multiple choice |
| Standard | Graded exams: auto-save, reconnect and resume, attempt limits, extra time, auto-submit job |
| Advanced | High-stakes exams: question pools and shuffling per attempt, essay grading workflow, proctoring signals, thousands starting at once |

## Rules

### Minimum — always, never cut

- Every query filters by `TenantId`; a student reads and writes only their own attempt; the exam must be assigned to their class.
- `DeadlineAt` is computed on the server at start and stored; the client timer is display only and syncs from `DeadlineAt` and the server's `Now` in each response.
- Answer writes check `now() <= DeadlineAt + GraceSeconds` (default 10 s) in the `UPDATE`/`INSERT` condition, using the database clock; later → 409 `ATTEMPT_CLOSED`.
- Saves are validated at the edge: `Response` at most 20 KB of JSON matching the question type, `ClientSeq` an integer 0–2,147,483,647, question ids only from the attempt's drawn set; anything else → 400.
- The question payload sent to the student has no correct answers, scores per option or explanations; those are returned only after the attempt is closed and the exam's review setting allows it.

### Standard — adds

- `Attempts(ExamId, StudentId, AttemptNo, StartedAt, DeadlineAt, Status: InProgress | Submitted | AutoSubmitted | Graded, SubmittedAt)` with unique `(TenantId, ExamId, StudentId, AttemptNo)`. Starting attempt N+1 is allowed only when no attempt is `InProgress` and `N < MaxAttempts`; a partial unique index on `(TenantId, ExamId, StudentId) WHERE "Status" = 'InProgress'` enforces one at a time.
- Starting again while an attempt is in progress resumes it (same `DeadlineAt`); a disconnect never resets the timer.
- `Answers(AttemptId, QuestionId, Response jsonb, ClientSeq int, SavedAt)` unique `(TenantId, AttemptId, QuestionId)`; upsert keeps the row with the higher `ClientSeq`, so a delayed older save never overwrites a newer one.
- Auto-save from the client every few seconds or on change, debounced; the server accepts it under the deadline rule.
- Final submit: conditional `UPDATE … SET "Status" = 'Submitted' WHERE "Status" = 'InProgress' AND now() <= "DeadlineAt" + grace`; a repeat returns the submitted attempt.
- A job scheduled at `DeadlineAt + grace` (`backend/reliability/background-jobs.md`) sets `AutoSubmitted` if still `InProgress`; grading then runs on the saved answers. Correctness does not depend on the job: reads treat an expired `InProgress` attempt as closed.
- Extra time per student (`ExamAccommodations`) is added at start; changing it after start updates `DeadlineAt` explicitly, audited.

### Advanced — adds

- Question order and option order shuffled per attempt with a stored seed, so resume and review show the same order.
- Question pools: the drawn question ids are stored on the attempt at start.
- Start rush: attempts created with one insert; question payload cached per exam version; rate limit on answer saves per attempt.
- Proctoring signals (tab switches, focus loss) stored as events for a human to review; never auto-fail on them.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student's laptop clock is 7 minutes behind | Timer shows the server's remaining time; the deadline is the stored `DeadlineAt` |
| Network drops for 3 minutes, student reloads | Same attempt resumes with the remaining time from `DeadlineAt`; saved answers are returned |
| Save arrives 4 s after the deadline (in flight) | Accepted within the 10 s grace |
| Save arrives 30 s after the deadline | 409 `ATTEMPT_CLOSED`; the attempt is graded with earlier saves |
| Exam window closes at 12:00, student starts at 11:50 for a 60-min exam | `DeadlineAt = 12:00`; the student is shown 10 minutes before starting |
| Older auto-save (seq 7) arrives after a newer one (seq 8) | Ignored for that question; row keeps seq 8 |
| Student opens the exam in two tabs | Same attempt in both; saves are ordered by `ClientSeq`; the last answer per question wins |
| Teacher fixes a wrong answer key after grading | Regrade job recomputes scores from stored answers for that exam version; grades follow `domains/education/grading.md` re-publish rules |
| Attempts from before `DeadlineAt` was stored | Migration sets `DeadlineAt = StartedAt + Duration`; those still open past it are auto-submitted |
| Data at 100×: 5,000 students start at 10:00, auto-save every 10 s (about 500 saves/s) | Start is one insert per student with the unique index; each save is one conditional upsert by `(AttemptId, QuestionId)` joined to the attempt by primary key; the payload is cached; no per-save full-attempt reads |
| Student posts a save to another student's attempt id, or a question not in their attempt | Nothing written; `404 NOT_FOUND` because the insert's `SELECT` requires `StudentId = $self` and the question in `AttemptQuestions` |
| Twice / parallel: "start" pressed twice | Partial unique index on `InProgress`: one attempt; the second request returns it |
| Twice / parallel: final submit and the auto-submit job at the deadline | Both conditional on `InProgress`; one wins; the other affects 0 rows and exits |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SaveAnswer(Ctx: TCtx, AttemptId: string, QuestionId: string, Response: unknown, ClientSeq: number) {
  const Rows = await db.execute<{ AttemptId: string }>(sql`
    INSERT INTO "Answers" ("TenantId", "AttemptId", "QuestionId", "Response", "ClientSeq", "SavedAt")
    SELECT ${Ctx.TenantId}, A."Id", ${QuestionId}, ${JSON.stringify(Response)}::jsonb, ${ClientSeq}, now()
    FROM "Attempts" A
    WHERE A."Id" = ${AttemptId} AND A."TenantId" = ${Ctx.TenantId} AND A."StudentId" = ${Ctx.StudentId}
      AND A."Status" = 'InProgress' AND now() <= A."DeadlineAt" + interval '10 seconds'
      AND EXISTS (SELECT 1 FROM "AttemptQuestions" Q WHERE Q."AttemptId" = A."Id" AND Q."QuestionId" = ${QuestionId})
    FOR SHARE OF A
    ON CONFLICT ("TenantId", "AttemptId", "QuestionId") DO UPDATE
      SET "Response" = EXCLUDED."Response", "ClientSeq" = EXCLUDED."ClientSeq", "SavedAt" = now()
      WHERE "Answers"."ClientSeq" < EXCLUDED."ClientSeq"
    RETURNING "AttemptId"`)
  if (!Rows.length) {
    const State = await GetAttemptState(Ctx, AttemptId)
    if (!State) throw new AppError("NOT_FOUND", 404)
    if (State.Closed) throw new AppError("ATTEMPT_CLOSED", 409)
  }
  return { Saved: Rows.length > 0, ServerNow: new Date().toISOString() }
}
```

No row back with an open attempt means an older `ClientSeq`: not an error, the newer answer is kept. `FOR SHARE OF A` makes a save that races the final submit wait for it and then see `Submitted`, so no answer lands after submission.

Other stacks: the same single conditional upsert; never read the attempt, check time in code, then write.

## Verify

- [ ] `[M]` A save after `DeadlineAt + grace` is rejected even if the client clock says time remains.
- [ ] `[M]` The question endpoint's JSON contains no correct-answer fields (snapshot test).
- [ ] `[S]` Reloading mid-exam resumes the same attempt with the same deadline.
- [ ] `[S]` Out-of-order saves keep the highest `ClientSeq`.
- [ ] `[S]` An attempt left open is `AutoSubmitted` within a minute of the deadline and graded on saved answers.
- [ ] `[A]` Resume shows the same shuffled order.

## Pitfalls

- **Client-side timer as the authority** → changing the PC clock gives extra time → `DeadlineAt` on the server.
- **Answers saved only on final submit** → a crash loses the whole exam → per-question auto-save.
- **Correct answers in the question payload** → visible in dev tools → strip them server-side.
- **New attempt on reconnect** → timer reset and extra attempts → resume the `InProgress` one.

## Related

`backend/reliability/background-jobs.md` · `backend/data/concurrency.md` · `backend/reliability/rate-limit.md` · `domains/education/grading.md` · `backend/data/time-zones.md`
