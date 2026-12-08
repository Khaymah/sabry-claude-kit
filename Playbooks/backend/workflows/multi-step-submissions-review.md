# Submissions with review and "request changes"

- **Situation:** an applicant submits a long application (vendor onboarding, KYC, scholarship, permit, product listing, loan file); a reviewer checks it, comments on specific fields ("the ID photo is blurry"), returns it for changes, the applicant fixes only those parts and resubmits; "the applicant changed the file while I was reviewing", "I approved the old version", "which revision did we approve?".
- **Skip when:** amount-based approval levels with no back-and-forth (`backend/workflows/approvals.md`); filling and saving the form before the first submit (`backend/workflows/drafts-autosave.md`, `frontend/wizards-multi-step.md`).
- **Decision:** each submit freezes an immutable `SubmissionRevisions` row (data snapshot plus file ids); the submission moves `Submitted → InReview → ChangesRequested → Resubmitted → InReview → Approved | Rejected` by guarded transitions; reviewer comments target a field path of a specific revision, a decision names the revision the reviewer saw (`409 REVISION_CHANGED` otherwise), and the applicant can edit only while `ChangesRequested`, only the fields the reviewer flagged when the owner wants that. Statuses, names and codes are defaults when the project has none, and the owner's or project's existing ones win; tenant and ownership filters, guarded transitions and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One reviewer role, approve, reject or return with a note |
| Standard | Field-level comments, revisions with diff, reviewer claim, deadlines for the applicant, internal notes |
| Advanced | Several review stages (compliance then finance), checklists per reviewer, SLA on review, re-review of only changed sections |

## Rules

### Minimum — always, never cut

- Submit validates the whole payload with the create schema, writes revision N with `Data jsonb` and the file ids, and sets the status in one transaction guarded on the expected status.
- The applicant cannot change anything while `Submitted`, `InReview`, `Approved` or `Rejected`: `409 SUBMISSION_LOCKED`.
- The reviewer is never the applicant (`403 SELF_REVIEW_FORBIDDEN`) and holds the review permission for that type and scope (`backend/auth/rbac.md`).
- A decision carries `RevisionNo`; the current revision differs → `409 REVISION_CHANGED` with the current revision number.
- Approval runs the effect (create the vendor, activate the listing, open the account) in the same transaction as `InReview → Approved`, from the approved revision's data, never from the applicant's latest edit.
- Files attached to a submitted revision are immutable; replacing a document uploads a new file and the next revision points to it.

### Standard — adds

- Reviewer claim: `UPDATE … SET "ReviewerId" = $me, "Status" = 'InReview' WHERE "Status" IN ('Submitted', 'Resubmitted') AND "ReviewerId" IS NULL` (or the same reviewer for a resubmission); no row → `409 ALREADY_CLAIMED`.
- `ReviewComments(SubmissionId, RevisionNo, FieldPath, Body, Visibility, Resolved)`; `FieldPath` validated against the form's field list; `Visibility` is `Applicant` or `Internal`, and `Internal` is never returned to the applicant by any route, export or email (one shared query helper).
- "Request changes" requires at least one applicant-visible comment; the flagged field paths are stored, and with `RestrictEdits` on, changing an unflagged field → `400 FIELD_NOT_REOPENED`.
- Resubmit writes revision N+1, sends the reviewer the field-level diff from N, and keeps every older revision and comment.
- Applicant deadline on `ChangesRequested` (default 30 days) with reminders, then `Expired` by a scheduled job (`backend/workflows/reminders-escalations.md`).
- Reject needs a reason code and text (1–1,000 characters); a rejected submission is terminal, a new application is a new submission.
- Each transition writes `StatusHistory` and an audit row; notifications go through the outbox.

### Advanced — adds

- Stages: each stage reviews the same revision; a change request at any stage returns to the applicant and restarts from the first stage whose fields changed.
- Review SLA timers per stage (`backend/workflows/sla-timers.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Applicant edits a field while `InReview` | `409 SUBMISSION_LOCKED`; nothing changes |
| Reviewer approves revision 2 after the applicant resubmitted revision 3 | `409 REVISION_CHANGED { Current: 3 }`; nothing decided |
| Reviewer flagged `NationalIdPhoto`; applicant also changes `BankAccount` with `RestrictEdits` on | `400 FIELD_NOT_REOPENED { Field: "BankAccount" }` |
| Applicant fetches their submission | Applicant-visible comments only; internal notes absent from body, export and emails |
| Comment on `FieldPath = "__proto__"` or a field not in the form | `400 VALIDATION_FAILED` |
| Applicant ignores changes requested for 30 days | Two reminders, then `Expired`; the data stays for the retention period |
| Reviewer opens another tenant's submission id | `404 SUBMISSION_NOT_FOUND` |
| Approval effect fails (vendor code already taken) | The transaction rolls back; status stays `InReview`; the reviewer sees `409` with the conflict |
| Data at 100×: 300k submissions, review queue "oldest first" | Partial index `("TenantId", "Type", "SubmittedAt") WHERE "Status" IN ('Submitted', 'Resubmitted')`; keyset paged; snapshots not selected in the list; `Data` capped at 256 KB per revision |
| Twice / parallel: two reviewers claim the same submission | One guarded update wins; the other gets `409 ALREADY_CLAIMED` with the current reviewer's name |
| Twice / parallel: Resubmit double-clicked | Guarded `ChangesRequested → Resubmitted` matches once; one revision N+1; the second call returns `200` with it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Decide(Ctx: TCtx, SubmissionId: string, Input: { RevisionNo: number; Decision: "Approve" | "Reject" | "RequestChanges"; Reason?: string }) {
  return Db.transaction(async (Tx) => {
    const [S] = await Tx.select().from(Submissions)
      .where(and(eq(Submissions.TenantId, Ctx.TenantId), eq(Submissions.Id, SubmissionId))).for("update")
    if (!S) throw new AppError("SUBMISSION_NOT_FOUND", 404)
    if (S.ApplicantId === Ctx.UserId) throw new AppError("SELF_REVIEW_FORBIDDEN", 403)
    if (S.Status !== "InReview" || S.ReviewerId !== Ctx.UserId) throw new AppError("INVALID_TRANSITION", 409, { Current: S.Status })
    if (S.CurrentRevisionNo !== Input.RevisionNo) throw new AppError("REVISION_CHANGED", 409, { Current: S.CurrentRevisionNo })
    if (Input.Decision === "RequestChanges") {
      const Flags = await Tx.select({ FieldPath: ReviewComments.FieldPath }).from(ReviewComments)
        .where(and(eq(ReviewComments.TenantId, Ctx.TenantId), eq(ReviewComments.SubmissionId, S.Id), eq(ReviewComments.RevisionNo, S.CurrentRevisionNo), eq(ReviewComments.Visibility, "Applicant")))
      if (Flags.length === 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Comments", Code: "too_small", Params: { Min: 1 } }])
      await Tx.update(Submissions).set({ Status: "ChangesRequested", ReopenedFields: [...new Set(Flags.map((F) => F.FieldPath))], ChangesDueAt: sql`now() + interval '30 days'` })
        .where(and(eq(Submissions.TenantId, Ctx.TenantId), eq(Submissions.Id, S.Id)))
    } else {
      const Next = Input.Decision === "Approve" ? "Approved" : "Rejected"
      if (Next === "Approved") {
        const [Rev] = await Tx.select().from(SubmissionRevisions)
          .where(and(eq(SubmissionRevisions.TenantId, Ctx.TenantId), eq(SubmissionRevisions.SubmissionId, S.Id), eq(SubmissionRevisions.RevisionNo, S.CurrentRevisionNo)))
        await ApplyApprovedSubmission(Tx, Ctx, S.Type, Rev.Data)
      }
      await Tx.update(Submissions).set({ Status: Next, DecidedAt: sql`now()`, DecisionReason: Input.Reason })
        .where(and(eq(Submissions.TenantId, Ctx.TenantId), eq(Submissions.Id, S.Id)))
    }
    await WriteHistory(Tx, Ctx, S, Input.Decision)
    await Enqueue(Tx, Ctx.TenantId, "Submission.Notify", { SubmissionId: S.Id, Decision: Input.Decision })
    return { Decision: Input.Decision }
  })
}
```

The route validates `RevisionNo` as a positive integer, `Decision` as the enum, and `Reason` (required for `Reject`, 1–1,000 characters). The row lock serialises a decision against a resubmission, so the revision check cannot be overtaken. `ApplyApprovedSubmission` reads only the revision's frozen data and re-checks current facts (a vendor code taken since submit throws `409`; a unique violation is read as `23505` with `PgCode` (`backend/data/advisory-locks.md`, `cause` first, since drizzle-orm 0.44+ wraps driver errors), and the raw error, which holds the SQL and bound values, is never returned or logged).

Other stacks: the same lock, revision check and guarded transition in any ORM; BPM engines only for many stages that business users redesign often.

## Verify

- [ ] `[M]` Editing during review returns 409; approving an old revision returns 409.
- [ ] `[M]` The applicant never receives an internal comment (check API, export and email templates).
- [ ] `[S]` Two parallel claims: one reviewer wins.
- [ ] `[S]` With `RestrictEdits`, only flagged fields change on resubmission; the reviewer sees a diff of exactly those.
- [ ] `[S]` An approval whose effect fails leaves the status `InReview`.
- [ ] `[A]` A change in stage 2's fields restarts review at stage 2, not stage 1.

## Pitfalls

- **One mutable row for the application** → the reviewer approves data that changed under them → frozen revisions plus `RevisionNo` on decisions.
- **Comments as one free-text box** → the applicant cannot tell what to fix, the reviewer cannot verify → field-path comments.
- **Approval effect from the latest draft** → unreviewed data goes live → approved revision only.
- **Internal notes filtered in the UI only** → leaked by the API or an export → shared query helper.

## Related

`backend/workflows/drafts-autosave.md` · `backend/workflows/approvals.md` · `backend/workflows/state-machines.md` · `domains/marketplace/vendor-onboarding.md` · `domains/fintech/kyc-onboarding.md` · `backend/files/uploads.md`
