# User-generated content moderation

- **Situation:** comments, reviews, community posts, profile photos or chat that go live at once and are moderated after: "report this post", auto-hide after many reports, new accounts spamming links, bans, appeals; "20 fake accounts reported a good post and it disappeared", "a banned user's comments are still showing".
- **Skip when:** content is reviewed before it goes live (vendor listings: `domains/marketplace/listing-moderation.md`, which also covers banned-word normalisation and claim-based queues), or a single admin deletes things by hand with no reports.
- **Decision:** content publishes immediately for trusted users and is held for new or restricted ones; each report is a row unique per `(TenantId, CaseId, ReporterId)` that adds the reporter's trust weight to the content's single `ModerationCases` row with an atomic increment, and the case auto-hides the content when the weight crosses a threshold; weight from new accounts is capped per case so they can never hide content on their own, and content a moderator cleared or a trusted author wrote is never auto-hidden by reports, only queued; every moderator action is an append-only `ModerationActions` row, content is hidden (never hard-deleted) and the author can appeal each decision once. Weights, thresholds and codes are defaults when the project has none; the owner's policy and existing code win. Tenant filter, atomic counters, audit of every action and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Report button, manual hide by an admin, audit of actions |
| Standard | Weighted reports, auto-hide, trust levels for new accounts, bans, appeals |
| Advanced | Classifier pre-checks, image hash matching, moderator quality sampling, legal takedown requests |

## Rules

### Minimum — always, never cut

- A report is accepted only for content the reporter can see; another tenant's or invisible content → `404`.
- Report reason is an enum plus optional text of at most 1,000 characters; anything else → `400 VALIDATION_FAILED`.
- Hiding sets `HiddenAt` and `HiddenReason`; the row and its history stay for audit and appeals (`backend/data/audit-log.md`).
- Every moderation decision writes `ModerationActions(CaseId, ModeratorId, Action, Reason, CreatedAt)`; no decision without a reason code.
- Public reads exclude hidden content and content whose author is banned, by a filter in the query, not by rewriting rows.

### Standard — adds

- Reporter weight from trust level: normal accounts 3, trusted 5, accounts younger than 7 days or with no verified phone 1 each into a separate `NewWeight` capped at 5 per case; auto-hide when `Weight + NewWeight >= 15` by default, so new accounts alone never reach it.
- Each reporter may file 20 reports per hour across all content → `429`; a reporter whose reports moderators reject 5 times in 30 days drops to weight 1.
- Reporting adds weight with `UPDATE "ModerationCases" SET "Weight" = "Weight" + $w … RETURNING`, so concurrent reports never lose a count; crossing the threshold hides the content in the same transaction.
- A decision closes the case; a moderator restore sets `Cleared = true`, after which new reports only reopen the case in the queue and never auto-hide; a reporter counts once per content, ever. Content by trusted authors is never auto-hidden either, only queued first.
- Trust level 0 (new account) content with links, phone numbers or more than 3 posts in 10 minutes is held for review (`Status = 'Held'`) and visible only to its author.
- Editing hidden or held content keeps it hidden and puts the edit in the case.
- Appeals: one per action, unique `(TenantId, ActionId)`; a different moderator decides it.
- Moderator queue is ordered by weight and age with a claim (`backend/workflows/bulk-operations.md` style guarded update), never two moderators on one case.

### Advanced — adds

- Classifier scores (`ai/moderation.md`) feed `Hold` or add case weight; the model alone never hides trusted users' content or bans anyone.
- Known-illegal image hashes are blocked at upload and escalated per the owner's lawyer's procedure; evidence is preserved, never shown unblurred to moderators.
- A sample of decisions is re-reviewed weekly to measure moderator agreement.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same user reports the same post 5 times | Unique `(TenantId, CaseId, ReporterId)`: one report counts; the rest return `200` with no change |
| Attacker: 20 accounts created today report a legitimate post | `NewWeight` stops at 5 < 15: the post stays visible and the case is queued; once a moderator clears it, no number of reports auto-hides it again |
| Author reports their own post | Ignored with `200`; no weight added |
| User reports a comment from another tenant or a hidden post | `404`; nothing reveals the post exists |
| Report note of 10,000 characters, or a reason outside the enum | `400 VALIDATION_FAILED` with `Details: [{ Field: "Note", Code: "too_big" }]`; no report, no weight |
| Banned user has 3,000 comments | All hidden at read time by the author-status filter; nothing rewritten; unbanning restores them |
| New account posts a WhatsApp number in its first hour | Held for review; visible to the author only; released or rejected by a moderator |
| Author edits a post that was auto-hidden | Stays hidden; the new text is attached to the open case |
| Author appeals the same removal twice | Second appeal → `409 APPEAL_EXISTS` |
| Data at 100×: 10M comments, 50k open cases | Queue index `(TenantId, Status, Weight DESC, CreatedAt)` on `ModerationCases`; one case per content, not one row per report in the queue |
| Twice / parallel: two moderators decide the same case | Guarded `UPDATE … WHERE "Status" = 'Open'`; the second gets `409 CASE_ALREADY_DECIDED` |
| Old content from before moderation existed | No case rows needed; the first report creates the case lazily with `onConflictDoNothing` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ReportSchema = z.object({ Reason: z.enum(["Spam", "Abuse", "Sexual", "Violence", "Other"]), Note: z.string().max(1000).optional() })

export async function ReportContent(Ctx: TCtx, ContentType: TContentType, ContentId: string, Input: unknown) {
  const { Reason, Note } = ReportSchema.parse(Input)
  return Db.transaction(async (Tx) => {
    const Content = await LoadVisibleContent(Tx, Ctx, ContentType, ContentId)
    if (!Content) throw new AppError("CONTENT_NOT_FOUND", 404)
    if (Content.AuthorId === Ctx.UserId) return { Counted: false }
    await Tx.insert(ModerationCases).values({ TenantId: Ctx.TenantId, ContentType, ContentId, Status: "Open", Weight: 0, NewWeight: 0, Cleared: false })
      .onConflictDoNothing({ target: [ModerationCases.TenantId, ModerationCases.ContentType, ModerationCases.ContentId] })
    const [Case] = await Tx.select({ Id: ModerationCases.Id, Cleared: ModerationCases.Cleared }).from(ModerationCases)
      .where(and(ForTenant(ModerationCases), eq(ModerationCases.ContentType, ContentType), eq(ModerationCases.ContentId, ContentId))).for("update")
    const [Report] = await Tx.insert(Reports)
      .values({ TenantId: Ctx.TenantId, CaseId: Case.Id, ReporterId: Ctx.UserId, Reason, Note })
      .onConflictDoNothing({ target: [Reports.TenantId, Reports.CaseId, Reports.ReporterId] })
      .returning({ Id: Reports.Id })
    if (!Report) return { Counted: false }
    const W = TrustWeight(Ctx.User)
    const [Updated] = await Tx.update(ModerationCases)
      .set(W.IsNew
        ? { NewWeight: sql`LEAST(${ModerationCases.NewWeight} + 1, 5)`, Status: "Open" }
        : { Weight: sql`${ModerationCases.Weight} + ${W.Value}`, Status: "Open" })
      .where(and(eq(ModerationCases.Id, Case.Id), ForTenant(ModerationCases)))
      .returning({ Total: sql<number>`${ModerationCases.Weight} + ${ModerationCases.NewWeight}` })
    if (!Case.Cleared && !Content.AuthorTrusted && Updated.Total >= HIDE_THRESHOLD) await HideContent(Tx, Ctx.TenantId, ContentType, ContentId, "AutoReports")
    return { Counted: true }
  })
}
```

The case row is locked before `Cleared` is read, so a report racing a moderator's restore either counts before it or sees `Cleared` and only re-queues the case. `HideContent` is a no-op when the content is already hidden and writes a `ModerationActions` row with the system as actor.

Other stacks: the same case-plus-reports shape works with any ORM; managed tools (Hive, Perspective API) only add a score that feeds `Weight` or holds content.

## Verify

- [ ] `[M]` Reporting another tenant's content id returns `404`.
- [ ] `[M]` Every hide, restore and ban has a `ModerationActions` row with a reason.
- [ ] `[S]` 30 parallel reports from distinct users give a case `Weight` equal to the sum of their weights.
- [ ] `[S]` 20 reports from new accounts leave a post visible; after a moderator clears it, 10 normal-account reports re-queue it without hiding it.
- [ ] `[A]` A known-bad image hash is refused at upload and creates an escalation.

## Pitfalls

- **Auto-hide on a raw report count** → brigading by fake accounts → trust-weighted reports, a cap on new-account weight, and `Cleared` content never auto-hidden.
- **Hard delete on moderation** → no appeal, no evidence → hidden flag plus action log.
- **Rewriting every row of a banned user** → slow, and unban cannot restore → filter by author status at read time.
- **`SELECT COUNT(*)` of reports then hide** → two reports race past the threshold or miss it → atomic weight increment.

## Related

`domains/marketplace/listing-moderation.md` · `ai/moderation.md` · `domains/marketplace/reviews-ratings.md` · `backend/workflows/comments-mentions.md` · `backend/data/audit-log.md` · `backend/reliability/rate-limit.md` · `domains/egypt/arabic-text-search.md`
