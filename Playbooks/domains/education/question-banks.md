# Question banks

- **Situation:** a bank of exam questions (بنك اسئلة) shared by a subject's teachers, tagging by grade, unit, learning outcome and difficulty, review before use, generating different exams per student from a blueprint (10 easy, 5 hard), fixing a wrong answer key after the exam, importing questions from Word or Excel, the bank leaking before exams.
- **Skip when:** each teacher writes one fixed quiz by hand and never reuses questions; questions can live on the exam (`domains/education/exams-online.md`).
- **Decision:** a question is a stable identity with immutable numbered versions, and exams and attempts reference a version, never the question; only `Approved` versions can be drawn, draws come from a blueprint of tag rules with a stored seed so every attempt is reproducible, and a key fix is a new version plus an explicit regrade of attempts on the old one. Bank access is staff-only, per subject, and every export is audited. Types, tags, review flow and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Teachers save questions with tags and pick them into exams |
| Standard | Versions, review and approval, blueprints with random draws per attempt, duplicate detection, imports, regrade after a key fix |
| Advanced | Item statistics (difficulty, discrimination), banks shared across schools of a group, exam leak controls with watermarked exports |

## Rules

### Minimum — always, never cut

- Bank routes require a staff permission (`QuestionBank.View`) in middleware: a student or guardian gets `403` without anything being loaded. A teacher sees only banks of subjects they are assigned to; a question id outside them, or from another school, is `404`.
- Students receive questions only through the exam payload, stripped of keys, scores per option and explanations (`domains/education/exams-online.md`).
- `QuestionVersions(QuestionId, VersionNo, Type: SingleChoice | MultiChoice | TrueFalse | Numeric | ShortText | Essay, Stem, Options jsonb, AnswerKey jsonb, Points, Difficulty 1–5, StemHash)` unique `(TenantId, QuestionId, VersionNo)`; a version referenced by any attempt or published exam is never updated (a trigger rejects it).
- Edge validation: stem at most 10,000 characters, at most 10 options of at most 1,000 characters, `Points` 0.25–100 in steps of 0.25, numeric keys as decimal strings with a tolerance; images only by uploaded file id; rich text and LaTeX sanitised on save (`security/xss-user-content.md`). Errors → `400 VALIDATION_FAILED` with every field.

### Standard — adds

- Status per version: `Draft → InReview → Approved → Retired`, by guarded transitions (`backend/workflows/state-machines.md`); the author cannot approve their own version; edits to an `Approved` version create `VersionNo + 1` in `Draft`.
- Tags: subject, grade, unit, learning outcome, cognitive level, as rows in `QuestionTags(QuestionVersionId, TagId)`; a question without unit and difficulty cannot be submitted for review.
- Duplicates: `StemHash` of the stem folded with `NameKeyV2` rules (`domains/egypt/arabic-text-search.md`: diacritics, alef and ya forms, Arabic-Indic digits, spaces) is copied onto the `Questions` row from its latest version, with partial unique `(TenantId, BankId, StemHash) WHERE "Status" <> 'Retired'`; a new version of the same question updates its own row, so a key-only fix never collides with itself; a match with another question → `409 QUESTION_DUPLICATE` with that question's id in that bank only.
- Options marked `PinnedLast` ("all of the above", "جميع ما سبق") are never shuffled.
- Blueprints: `ExamBlueprintRules(ExamId, Position, TagFilter, Difficulty, Count, PointsEach)`, specific rules listed first. Publishing builds the candidates once: each `Approved` version that matches belongs to the first rule by `Position` that matches it, so rules never share a question and every draw is feasible; a rule left with fewer candidates than `Count` → `409 BLUEPRINT_SHORT` (rule, needed, available).
- Draw per attempt with a stored seed: a seeded shuffle inside each rule's candidates, results stored in `AttemptQuestions` (`domains/education/exams-online.md`); the same seed and candidate lists always give the same draw.
- Key fix: a new version, then a "regrade" action naming the old version that recomputes scores of attempts on it from their stored answers and re-publishes through `domains/education/grading.md`; audited, never automatic.
- Imports from an Excel template: idempotent by file hash and row number (`backend/files/idempotent-imports.md`), every row validated, errors reported per row, imported versions start as `Draft`.

### Advanced — adds

- Item statistics per version by a job after grading: attempts, proportion correct, discrimination between the top and bottom 27%; shown only with at least 30 attempts; items with proportion correct below 0.2 or negative discrimination are flagged for review.
- Exports need `QuestionBank.Export`, are audited with the exporter and count, and carry the exporter's name in a watermark; approved upcoming-exam questions can be hidden from export until the exam closes.
- Group-wide banks: shared from the group tenant by copy into each school, never cross-tenant reads.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Teacher edits an approved question while 300 students are mid-exam on it | A new `Draft` version; running attempts keep the old version's stem and key |
| Answer key of version 1 was wrong; 1,200 attempts graded | Version 2 with the right key; the regrade action recomputes those 1,200 attempts from stored answers; grades re-published with version N+1 and only changed students notified |
| Blueprint asks for 10 hard algebra questions; the bank has 7 approved | Publish refused: `409 BLUEPRINT_SHORT` with `{ RuleId, Needed: 10, Available: 7 }` |
| Rules "hard algebra × 3" (position 1) and "any algebra × 5" (position 2) overlap | Hard algebra questions belong to rule 1 only; rule 2 draws from the rest; no question appears twice, and a short rule 2 is reported at publish |
| Same stem typed with diacritics and Arabic-Indic digits as another question in the bank | Same `StemHash`: `409 QUESTION_DUPLICATE` with the existing question id; a new version of the same question with an unchanged stem is not a duplicate |
| Student calls a bank endpoint | `403` from the permission middleware; nothing loaded |
| Teacher of another subject, or of another school, opens a question id | `404 NOT_FOUND` |
| Old questions imported without unit or difficulty | Kept as `Draft`, excluded from blueprints, listed for tagging |
| Data at 100×: 200,000 questions and 5,000 students starting at once | Candidate lists are built once at publish with indexes on `(TenantId, BankId, Status, Difficulty)` and the tag table; each start draws in memory from the cached list; no bank query per attempt |
| Twice / parallel: two reviewers approve the same version | Conditional `InReview → Approved`; the second gets `409 INVALID_TRANSITION` |
| Twice / parallel: the same import file uploaded twice | Same file hash: rows already imported are skipped, the result lists them as duplicates |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SeededRandom(Seed: string) {
  let H = 2166136261
  for (const Ch of Seed) H = Math.imul(H ^ Ch.charCodeAt(0), 16777619)
  return () => {
    H = (H + 0x6d2b79f5) | 0
    let T = Math.imul(H ^ (H >>> 15), 1 | H)
    T = (T + Math.imul(T ^ (T >>> 7), 61 | T)) ^ T
    return ((T ^ (T >>> 14)) >>> 0) / 4294967296
  }
}

export function PartitionCandidates(Rules: { RuleId: string; Count: number; MatchingIds: string[] }[]) {
  const Owned = new Set<string>()
  return Rules.map((Rule) => {
    const CandidateIds = [...new Set(Rule.MatchingIds)].filter((Id) => !Owned.has(Id)).sort()
    for (const Id of CandidateIds) Owned.add(Id)
    if (CandidateIds.length < Rule.Count) throw new AppError("BLUEPRINT_SHORT", 409, { RuleId: Rule.RuleId, Needed: Rule.Count, Available: CandidateIds.length })
    return { RuleId: Rule.RuleId, Count: Rule.Count, CandidateIds }
  })
}

export function DrawQuestions(Rules: { RuleId: string; Count: number; CandidateIds: string[] }[], Seed: string) {
  const Rand = SeededRandom(Seed)
  return Rules.flatMap((Rule) => {
    const Pool = [...Rule.CandidateIds]
    for (let I = 0; I < Rule.Count; I++) {
      const J = I + Math.floor(Rand() * (Pool.length - I))
      const Picked = Pool[J]
      Pool[J] = Pool[I]
      Pool[I] = Picked
    }
    return Pool.slice(0, Rule.Count).map((QuestionVersionId) => ({ RuleId: Rule.RuleId, QuestionVersionId }))
  })
}
```

Publishing runs `PartitionCandidates` with the rules in `Position` order and stores the lists per exam version; each attempt start runs `DrawQuestions` with `Attempts.Seed` (random, stored) and inserts the result into `AttemptQuestions` in the start transaction. The lists are sorted, so the order rows come back from the database never changes a draw. `SeededRandom` is not for secrets; it only makes draws reproducible. Typechecked, and run under Bun: the same seed gives the same draw and overlapping rules never repeat a question.

Other stacks: any seeded PRNG with the seed stored on the attempt; never `ORDER BY random()` at attempt start.

## Verify

- [ ] `[M]` A student token on any bank route gets 403; a teacher of another subject gets 404 on a question id.
- [ ] `[M]` Updating a version used by an attempt fails at the database.
- [ ] `[S]` Re-running a draw with the attempt's seed returns the same questions in the same order.
- [ ] `[S]` A blueprint that cannot be filled is refused at publish, never at a student's start.
- [ ] `[S]` A regrade changes scores only for attempts on the named version.
- [ ] `[A]` Every export writes an audit row with the count.

## Pitfalls

- **Editing questions in place** → past attempts show a different question and key than the student saw → immutable versions.
- **Overlapping rules drawn independently** → the same question twice on one paper, or a rule that runs dry for some seeds → partition candidates at publish.
- **`ORDER BY random()` per attempt** → a full bank scan per student at the start rush, and review cannot reproduce the paper → cached candidates and a stored seed.
- **Auto-regrade on every key edit** → published grades change silently → explicit regrade with re-publish.
- **Bank readable by any logged-in user** → students download next week's exam → staff permission and subject scope.

## Related

`domains/education/exams-online.md` · `domains/education/grading.md` · `backend/workflows/state-machines.md` · `backend/files/idempotent-imports.md` · `domains/egypt/arabic-text-search.md` · `security/xss-user-content.md` · `backend/data/audit-log.md`
