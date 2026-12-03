# Surveys and form builder

- **Situation:** admins build their own forms or surveys (feedback, registration, CSAT, applications) with question types, required fields, conditional questions, a response limit or close date; "I renamed a question and the report broke", "the same person submitted 40 times", results and export.
- **Skip when:** a fixed form coded by developers (`frontend/forms.md` plus the API schema), or a hosted tool (Google Forms, Typeform) is enough and only its link is shown.
- **Decision:** a form definition is versioned: publishing freezes a `FormVersions` row (questions as jsonb with stable `QuestionId`s and `OptionId`s), every response points to that version and is validated on the server against it with the same conditional-logic evaluator the client uses, and editing a published form creates a new version; reports group answers by `QuestionId`/`OptionId`, never by label or position. Limits, codes and names are defaults when the project has none; the owner's rules and existing code win. Tenant filter, server-side validation, response caps as atomic updates and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One form type, logged-in respondents, a few question types |
| Standard | Admin-built forms, public links, conditional logic, versions, limits and close dates, export |
| Advanced | Forms with a million responses, file questions, scoring or quizzes, partial save and resume, personal-data retention |

## Rules

### Minimum — always, never cut

- Every answer is validated server-side against the version the respondent loaded: type, required, option ids that exist, min/max, text length (default 5,000 per answer, 256 KB per response → `400 VALIDATION_FAILED` with `Code: "too_big"`).
- `QuestionId` and `OptionId` are generated once and never reused; labels can change freely.
- A response stores `FormVersionId`; nothing reads the "current" definition to interpret an old response.
- Admin results routes load the form through the tenant filter; another tenant's form id → `404`.

### Standard — adds

- Publishing is a guarded status change; editing a form that has responses creates version N+1; deleting a question hides it from the next version only, old answers stay in reports and exports.
- Conditional logic is a small JSON rule language evaluated by one shared module in client and server; a required question hidden by logic is not required, and answers to hidden questions are dropped on the server.
- Close date stored as an instant from the admin's local time in the tenant zone; a submit after it → `410 FORM_CLOSED`.
- Response limit: `UPDATE "Forms" SET "ResponseCount" = "ResponseCount" + 1 WHERE "Id" = $1 AND "ResponseCount" < "MaxResponses" RETURNING` in the submit transaction; no row → `409 FORM_FULL`.
- One response per respondent: unique `(TenantId, FormId, RespondentId)` for logged-in forms (a violation rolls back the count and returns `409 ALREADY_RESPONDED`); public forms use an unguessable slug, per-IP rate limit (10/min), a honeypot field and optional captcha, and say plainly that they cannot guarantee one per person.
- Every submit carries a client `SubmissionId` (uuid); unique `(TenantId, FormId, SubmissionId)` makes a double click return the first response.
- Choice answers are also written to `ResponseChoices(FormId, QuestionId, OptionId)` so summaries are an indexed `GROUP BY`; free text stays in the response jsonb.
- Exports run as jobs (`backend/reporting/large-exports.md`) with one column per `QuestionId` across versions, header = latest label.

### Advanced — adds

- File questions use `backend/files/uploads.md`; the response stores `FileId`s owned by that respondent session only.
- Partial save and resume use `backend/workflows/drafts-autosave.md` with a resume token.
- Questions flagged `Sensitive` (national ID, health) are masked in lists, excluded from exports without a permission, and purged per `backend/data/data-retention.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin renames "City" to "Governorate" after 300 responses | Version 2; reports show one column for that `QuestionId` with the new label; old answers intact |
| Admin deletes an option that 120 people chose | Hidden from new respondents; summary still shows its 120 under the old label marked "removed" |
| Respondent loaded version 1, admin publishes version 2, respondent submits | Validated against version 1 (the `FormVersionId` they loaded) and stored as such |
| Required question hidden by a condition the respondent triggered | Not required; any answer sent for it is dropped server-side |
| Multi-select with max 3 receives 5 options, or an `OptionId` from another question | `400 VALIDATION_FAILED` with `Details: [{ Field: "Answers.<QuestionId>", Code: "too_big" }]` (or `invalid_option`), every bad answer listed; nothing stored |
| Submit one minute after the Cairo close time | `410 FORM_CLOSED`; the count is unchanged |
| Two respondents submit the 500th (last) slot at once | Conditional increment lets one through (`201`); the other gets `409 FORM_FULL` |
| A bot posts 1,000 submissions a minute to a public form | After 10 per IP per minute → `429`; honeypot-filled posts are accepted with `201` and discarded |
| Admin requests `/forms/<other tenant's id>/responses` | `404`; no counts or labels leak |
| Data at 100×: one form with 1M responses, summary page, 300 submits/s at launch | `GROUP BY "QuestionId", "OptionId"` on index `(TenantId, FormId, QuestionId, OptionId)` in `ResponseChoices`; lists keyset-paged, 100 per page; export runs as a job; submits serialise on the form row for a few ms each, so one form takes a few hundred per second |
| Twice / parallel: Submit double-clicked | Unique `(TenantId, FormId, SubmissionId)`: the second returns the first response with `200`; the count rises once |
| Old responses stored before versioning existed | Migration creates version 1 from the definition at that time and points them to it; labels kept as they were |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitResponse(Ctx: TCtx, FormSlug: string, Input: unknown) {
  const Body = SubmitSchema.parse(Input)
  const Version = await LoadVersion(Ctx, FormSlug, Body.FormVersionId)
  if (!Version) throw new AppError("FORM_NOT_FOUND", 404)
  const Answers = ValidateAnswers(Version.Questions, Body.Answers)
  if (!Answers.Ok) throw new AppError("VALIDATION_FAILED", 400, { Details: Answers.Errors })
  return Db.transaction(async (Tx) => {
    const [Form] = await Tx.select({ Id: Forms.Id }).from(Forms)
      .where(and(eq(Forms.Id, Version.FormId), eq(Forms.TenantId, Version.TenantId))).for("update")
    if (!Form) throw new AppError("FORM_NOT_FOUND", 404)
    const [Existing] = await Tx.select({ Id: Responses.Id }).from(Responses)
      .where(and(eq(Responses.TenantId, Version.TenantId), eq(Responses.FormId, Version.FormId), eq(Responses.SubmissionId, Body.SubmissionId)))
    if (Existing) return { Id: Existing.Id, Created: false }
    if (Ctx.UserId) {
      const [Mine] = await Tx.select({ Id: Responses.Id }).from(Responses)
        .where(and(eq(Responses.TenantId, Version.TenantId), eq(Responses.FormId, Version.FormId), eq(Responses.RespondentId, Ctx.UserId))).limit(1)
      if (Mine) throw new AppError("ALREADY_RESPONDED", 409)
    }
    const [Slot] = await Tx.update(Forms).set({ ResponseCount: sql`${Forms.ResponseCount} + 1` })
      .where(and(eq(Forms.Id, Version.FormId), eq(Forms.TenantId, Version.TenantId), eq(Forms.Status, "Published"),
        sql`(${Forms.ClosesAt} IS NULL OR ${Forms.ClosesAt} > now())`,
        sql`(${Forms.MaxResponses} IS NULL OR ${Forms.ResponseCount} < ${Forms.MaxResponses})`))
      .returning({ ClosesAt: Forms.ClosesAt })
    if (!Slot) throw await FormRefusal(Tx, Version)
    const [Row] = await Tx.insert(Responses).values({
      TenantId: Version.TenantId, FormId: Version.FormId, FormVersionId: Version.Id,
      SubmissionId: Body.SubmissionId, RespondentId: Ctx.UserId ?? null, Answers: Answers.Value,
    }).returning({ Id: Responses.Id })
    const Choices = Answers.Choices.map((C) => ({ TenantId: Version.TenantId, FormId: Version.FormId, ResponseId: Row.Id, QuestionId: C.QuestionId, OptionId: C.OptionId }))
    if (Choices.length) await Tx.insert(ResponseChoices).values(Choices)
    return { Id: Row.Id, Created: true }
  })
}
```

The `Forms` row is locked before the duplicate check, so a parallel double click waits, then finds the first response and returns it without counting, and a second response by the same logged-in user is refused with `409 ALREADY_RESPONDED` before any count; unique `(TenantId, FormId, SubmissionId)` stays as the backstop. `FormRefusal` re-reads the form and throws `410 FORM_CLOSED` or `409 FORM_FULL`. `LoadVersion` resolves the public slug to its tenant and accepts only a published `FormVersionId` of that form; a logged-in respondent's tenant must match.

Other stacks: JSON Schema plus Ajv can replace `ValidateAnswers` when the definition is stored as JSON Schema; the conditional rules still need the shared evaluator.

## Verify

- [ ] `[M]` Posting an `OptionId` not in the loaded version returns `400 VALIDATION_FAILED` naming that `QuestionId`.
- [ ] `[M]` Another tenant's form id on admin routes returns `404`.
- [ ] `[S]` 20 parallel submits on a form with 5 slots left: 5 `201`, 15 `409 FORM_FULL`, `ResponseCount` equals the row count.
- [ ] `[S]` Renaming a question keeps the export to one column for it.
- [ ] `[A]` A `Sensitive` answer is masked for a user without the permission in list, API and export.

## Pitfalls

- **Answers keyed by label or question index** → reports break after an edit → stable `QuestionId`.
- **Validation only in the browser builder** → any JSON accepted by the API → server validation against the version.
- **`SELECT COUNT(*)` then insert for the limit** → oversubscribed forms → conditional increment.
- **Summaries by scanning jsonb of every response** → slow pages at 1M rows → `ResponseChoices` with an index.

## Related

`backend/workflows/drafts-autosave.md` · `backend/reporting/large-exports.md` · `backend/reliability/rate-limit.md` · `backend/data/concurrency.md` · `security/personal-data.md` · `frontend/forms.md`
