# User-generated content moderation

- **Situation:** comments, reviews, community posts, profile photos or chat that go live at once and are moderated after: "report this post", auto-hide after many reports, new accounts spamming links, bans, appeals; "20 fake accounts reported a good post and it disappeared", "a banned user's comments are still showing".
- **Skip when:** content is reviewed before it goes live (vendor listings: `domains/marketplace/listing-moderation.md`, which also covers banned-word normalisation and claim-based queues), or a single admin deletes things by hand with no reports.
- **Decision:** content publishes immediately for trusted users and is held for new or restricted ones; each report is a row unique per `(CaseId, ReporterId, CaseEpoch)` that adds the reporter's trust weight to the content's single `ModerationCases` row with an atomic increment, and the case auto-hides the content when the weight crosses a threshold; every moderator action is an append-only `ModerationActions` row, content is hidden (never hard-deleted) and the author can appeal each decision once. Weights, thresholds and codes are defaults when the project has none; the owner's policy and existing code win. Tenant filter, atomic counters, audit of every action and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Report button, manual hide by an admin, audit of actions |
| Standard | Weighted reports, auto-hide, trust levels for new accounts, bans, appeals |
| Advanced | Classifier pre-checks, image hash matching, moderator quality sampling, legal takedown requests |

## Rules

### Minimum — always, never cut

- A report is accepted only for content the reporter can see; another tenant's or invisible content → `404`.
- Report reason is an enum plus optional text of at most 1,000 characters; anything else → `400`.
- Hiding sets `HiddenAt` and `HiddenReason`; the row and its history stay for audit and appeals (`backend/data/audit-log.md`).
- Every moderation decision writes `ModerationActions(CaseId, ModeratorId, Action, Reason, CreatedAt)`; no decision without a reason code.
- Public reads exclude hidden content and content whose author is banned, by a filter in the query, not by rewriting rows.

### Standard — adds

- Reporter weight from trust level: accounts younger than 7 days or with no verified phone weigh 1, normal accounts 3, trusted 5; auto-hide at a case weight of 15 by default.
- Reporting adds weight with `UPDATE "ModerationCases" SET "Weight" = "Weight" + $w … RETURNING`, so concurrent reports never lose a count; crossing the threshold hides the content in the same transaction.
- A decision closes the case and bumps `CaseEpoch`; later reports open a new epoch, and the same reporters cannot re-trigger a dismissed case in the same epoch.
- Trust level 0 (new account) content with links, phone numbers or more than 3 posts in 10 minutes is held for review (`Status = 'Held'`) and visible only to its author.
- Editing hidden or held content keeps it hidden and puts the edit in the case.
- Appeals: one per action, unique `(ActionId)`; a different moderator decides it.
- Moderator queue is ordered by weight and age with a claim (`backend/workflows/bulk-operations.md` style guarded update), never two moderators on one case.

### Advanced — adds

- Classifier scores (`ai/moderation.md`) feed `Hold` or add case weight; the model alone never hides trusted users' content or bans anyone.
- Known-illegal image hashes are blocked at upload and escalated per the owner's lawyer's procedure; evidence is preserved, never shown unblurred to moderators.
- A sample of decisions is re-reviewed weekly to measure moderator agreement.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same user reports the same post 5 times | Unique `(CaseId, ReporterId, CaseEpoch)`: one report counts; the rest return `200` with no change |
| 20 accounts created today report a legitimate post | Each weighs 1, total 20 ≥ 15 → hidden pending review; a moderator restores it and the epoch closes, so those accounts cannot re-hide it |
| Author reports their own post | Ignored with `200`; no weight added |
| User reports a comment from another tenant or a hidden post | `404`; nothing reveals the post exists |
| Report reason text of 10,000 characters | `400 REASON_TOO_LONG`; no row |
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
    await Tx.insert(ModerationCases).values({ TenantId: Ctx.TenantId, ContentType, ContentId, Status: "Open", Weight: 0, Epoch: 1 })
      .onConflictDoNothing({ target: [ModerationCases.TenantId, ModerationCases.ContentType, ModerationCases.ContentId] })
    const [Case] = await Tx.select({ Id: ModerationCases.Id, Epoch: ModerationCases.Epoch, Status: ModerationCases.Status }).from(ModerationCases)
      .where(and(ForTenant(ModerationCases), eq(ModerationCases.ContentType, ContentType), eq(ModerationCases.ContentId, ContentId))).for("update")
    const [Report] = await Tx.insert(Reports)
      .values({ TenantId: Ctx.TenantId, CaseId: Case.Id, CaseEpoch: Case.Epoch, ReporterId: Ctx.UserId, Reason, Note })
      .onConflictDoNothing({ target: [Reports.CaseId, Reports.ReporterId, Reports.CaseEpoch] })
      .returning({ Id: Reports.Id })
    if (!Report) return { Counted: false }
    const Weight = TrustWeight(Ctx.User)
    const [Updated] = await Tx.update(ModerationCases)
      .set({ Weight: sql`${ModerationCases.Weight} + ${Weight}`, Status: "Open" })
      .where(and(eq(ModerationCases.Id, Case.Id), ForTenant(ModerationCases)))
      .returning({ Weight: ModerationCases.Weight })
    if (Updated.Weight >= HIDE_THRESHOLD) await HideContent(Tx, Ctx.TenantId, ContentType, ContentId, "AutoReports")
    return { Counted: true }
  })
}
```

The case row is locked before the epoch is read, so a report racing a moderator's decision lands either in the closed epoch (before) or the new one (after), never half in each. `HideContent` is a no-op when the content is already hidden and writes a `ModerationActions` row with the system as actor.

Other stacks: the same case-plus-reports shape works with any ORM; managed tools (Hive, Perspective API) only add a score that feeds `Weight` or holds content.

## Verify

- [ ] `[M]` Reporting another tenant's content id returns `404`.
- [ ] `[M]` Every hide, restore and ban has a `ModerationActions` row with a reason.
- [ ] `[S]` 30 parallel reports from distinct users give a case `Weight` equal to the sum of their weights.
- [ ] `[S]` After a moderator restores content, the same reporters cannot hide it again.
- [ ] `[A]` A known-bad image hash is refused at upload and creates an escalation.

## Pitfalls

- **Auto-hide on a raw report count** → brigading by fake accounts → trust-weighted reports and epochs.
- **Hard delete on moderation** → no appeal, no evidence → hidden flag plus action log.
- **Rewriting every row of a banned user** → slow, and unban cannot restore → filter by author status at read time.
- **`SELECT COUNT(*)` of reports then hide** → two reports race past the threshold or miss it → atomic weight increment.

## Related

`domains/marketplace/listing-moderation.md` · `ai/moderation.md` · `domains/marketplace/reviews-ratings.md` · `backend/workflows/comments-mentions.md` · `backend/data/audit-log.md` · `backend/reliability/rate-limit.md` · `domains/egypt/arabic-text-search.md`
