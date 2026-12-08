# Human review queue for AI output

- **Situation:** "a person should check what the AI decided before it goes out", one review inbox for several AI features (held comments, low-confidence extractions, flagged answers, AI-drafted replies), "two staff approved the same thing", "the queue has 3,000 items", "nobody reviews in the weekend", reviewer accuracy.
- **Skip when:** one feature already has its own review flow that fits (`ai/document-extraction.md` for extractions, `ai/moderation.md` for content, `backend/workflows/multi-step-submissions-review.md` for applicant revisions); use this file when several AI features share reviewers or a feature has none yet.
- **Decision:** one `AiReviewItems` table per tenant holds items from every AI feature, each pointing at a subject and the exact subject version the AI judged; reviewers claim items with a lease through one `FOR UPDATE SKIP LOCKED` statement, decide through a conditional update that matches their claim and the subject version, and the decision, its effect and an `AiDecisions` row commit in one transaction; overdue items escalate, they are never auto-approved. Names, statuses, lease and SLA values are defaults when the project has none; the owner's review rules win; tenant scoping, reviewer permission checks and one effective decision per item are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any AI output a person must approve: queue rows with subject version, lease claims, conditional decisions, permission per feature |
| Standard | Shared reviewers or daily volume: priorities and SLA escalation, sampling of auto-approved items, corrections into evals, cursor-paged queue |
| Advanced | Regulated or high-stakes decisions: four-eyes on high-value items, gold items to measure reviewer accuracy, per-reviewer agreement reports |

## Rules

### Minimum — always, never cut

- Row: `TenantId`, `Feature`, `SubjectType`, `SubjectId`, `SubjectVersion`, `Reason` (code from the feature, e.g. `LOW_CONFIDENCE`, `GUARD_BLOCKED`, `MODEL_REFUSED`), `Priority`, `Status` (`Open`, `Claimed`, `Decided`, `Expired`), `CreatedBy` (the subject's author), `ClaimId`, `ClaimedBy`, `ClaimedUntil`, `DueAt`, `Decision`, `DecidedBy`, `DecidedAt`.
- One open item per subject version: partial unique index on `("TenantId", "Feature", "SubjectId", "SubjectVersion") WHERE "Status" IN ('Open', 'Claimed')`; enqueuing again is a no-op.
- Claim is one statement with `FOR UPDATE SKIP LOCKED` and a lease (default 15 minutes) that sets a new `ClaimId` (`backend/data/queue-tables-skip-locked.md`); an expired lease is claimable again.
- Decide is a conditional update `WHERE "TenantId" = $t AND "Id" = $id AND "ClaimId" = $claim AND "Status" = 'Claimed' AND "ClaimedUntil" > now()`; no row (decided, re-claimed or lease expired) → `409 ALREADY_DECIDED`. The subject is re-read in the same transaction; a different version → `409 REVISION_CHANGED` and the item is closed `Expired` with a fresh item for the new version.
- The decision's effect (publish the comment, post the extraction, send the draft), the item update and the `AiDecisions` override row commit together (`ai/audit-logging.md`); external sends go through the outbox after commit (`backend/reliability/background-jobs.md`).
- Every route loads items with the tenant filter (another tenant's item id → `404`) and checks the reviewer's permission for that feature (`Review.<Feature>`, `backend/auth/rbac.md`). A user never reviews a subject they created.
- The reviewer sees the source next to the AI output (image, document page, original message) and the AI's reason labelled as AI-written; personal fields follow the reviewer's view permissions (`ai/pii-redaction.md`).

### Standard — adds

- `DueAt` from the feature's SLA in the tenant's business hours (`backend/workflows/sla-timers.md`); overdue items raise priority and notify a supervisor. Items that hold money, payments or account actions never auto-approve on timeout; content items follow the owner's rule (stay hidden by default).
- Queue list is cursor-paged, ordered by `Priority DESC, DueAt, Id`, filtered by the features the reviewer may see; index `("TenantId", "Status", "Priority" DESC, "DueAt", "Id")`.
- Sampling: a share of auto-approved outputs (default 5%) is queued with reason `SAMPLE`, so silent errors are found.
- Corrections are stored per field or label and exported monthly into the eval set with personal data removed (`ai/evals.md`).
- Backlog alert when open items exceed the owner's threshold or the oldest is past its SLA (`quality/observability/alerting.md`).

### Advanced — adds

- Four-eyes: items above a value threshold need two different reviewers; the second decision is a separate claim and the effect runs only after both agree.
- Gold items (known answers) are mixed in at a low rate; reviewer accuracy and time per item are reported, and rubber-stamping (median under 3 s) is flagged.
- Agreement between reviewers and the model per label tunes thresholds (`ai/moderation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two reviewers press "next item" at the same moment | `SKIP LOCKED` hands them different items; never the same one |
| Reviewer closes the laptop mid-review | Lease expires after 15 minutes; the item is claimable; a late decision with the old `ClaimId` fails the `ClaimedUntil > now()` condition → `409 ALREADY_DECIDED`, even if nobody re-claimed it |
| Twice / parallel: double click on "approve" | First conditional update wins; second gets `409 ALREADY_DECIDED`; the effect ran once |
| The customer edits the comment while it waits for review | Decision finds `SubjectVersion` changed → `409 REVISION_CHANGED`; old item `Expired`; the new version is classified and queued |
| Reviewer opens `/review/<id>` of another tenant | Loaded with the tenant filter → `404` |
| Staff member who wrote the reply tries to approve the AI's edit of it | `ClaimNext` never hands them the item; a direct decide call → `403` from the self-review check (transaction rolled back); logged |
| Item for a subject that was deleted | Claim skips it; a sweeper sets `Expired`; nothing is applied |
| AI pipeline enqueues the same subject version twice (retry) | Partial unique index makes the second insert a no-op |
| SLA passes on a refund draft over the weekend | Priority raised, supervisor notified; the refund is not sent without a decision |
| Data at 100×: 50,000 open items across 300 tenants | Claim query uses the partial index on open items; list is cursor-paged at 50; no `COUNT(*)` on each load (counter per tenant and feature) |
| Decision body with `Decision: "Approve"` and a 10,000-character note | Note capped at 2,000 characters → `400 VALIDATION_FAILED`; `Decision` validated against the feature's enum |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimNext(Ctx: TReviewerCtx, Features: string[]) {
  if (!Features.length) return null
  const Rows = await db.execute<{ Id: string; ClaimId: string }>(sql`
    UPDATE "AiReviewItems" SET "Status" = 'Claimed', "ClaimId" = gen_random_uuid(), "ClaimedBy" = ${Ctx.UserId}, "ClaimedUntil" = now() + interval '15 minutes'
    WHERE "Id" = (
      SELECT "Id" FROM "AiReviewItems"
      WHERE "TenantId" = ${Ctx.TenantId} AND "Feature" IN (${sql.join(Features.map((F) => sql`${F}`), sql`, `)})
        AND "CreatedBy" IS DISTINCT FROM ${Ctx.UserId}
        AND ("Status" = 'Open' OR ("Status" = 'Claimed' AND "ClaimedUntil" < now()))
      ORDER BY "Priority" DESC, "DueAt", "Id"
      LIMIT 1 FOR UPDATE SKIP LOCKED)
    AND "TenantId" = ${Ctx.TenantId}
    RETURNING "Id", "ClaimId"`)
  return Rows[0] ?? null
}

export async function Decide(Ctx: TReviewerCtx, ItemId: string, Body: { ClaimId: string; Decision: string; Note: string | null }) {
  return db.transaction(async (Tx) => {
    const [Item] = await Tx.update(AiReviewItems)
      .set({ Status: "Decided", Decision: Body.Decision, DecidedBy: Ctx.UserId, DecidedAt: sql`now()` })
      .where(and(eq(AiReviewItems.TenantId, Ctx.TenantId), eq(AiReviewItems.Id, ItemId), eq(AiReviewItems.ClaimId, Body.ClaimId), eq(AiReviewItems.Status, "Claimed"), gt(AiReviewItems.ClaimedUntil, sql`now()`)))
      .returning()
    if (!Item) throw new AppError("ALREADY_DECIDED", 409)
    if (Item.CreatedBy === Ctx.UserId) throw new AppError("SELF_REVIEW_FORBIDDEN", 403)
    const Subject = await Subjects[Item.Feature].LoadForUpdate(Tx, Ctx.TenantId, Item.SubjectId)
    if (!Subject || Subject.Version !== Item.SubjectVersion) throw new AppError("REVISION_CHANGED", 409)
    await Subjects[Item.Feature].Apply(Tx, Ctx, Subject, Body.Decision)
    await RecordAiOverride(Tx, Ctx, Item, Body.Decision, Body.Note)
    return { Id: Item.Id, Decision: Body.Decision }
  })
}
```

The route checks `Review.<Feature>` before calling `ClaimNext` (only permitted features are passed) and validates `Body` with Zod (`Decision` from the feature's enum, `Note` ≤ 2,000 characters). `REVISION_CHANGED` rolls the transaction back; a follow-up statement then marks the item `Expired` and the feature re-runs on the new version. `CreatedBy` is the user who created the subject. `LoadForUpdate` locks the subject row with the tenant filter; `Apply` writes only database rows and outbox entries.

Other stacks: any queue UI works; the lease claim, the conditional decision and the same-transaction effect are the parts that matter.

## Verify

- [ ] `[M]` Two parallel claims never return the same item.
- [ ] `[M]` Two parallel decisions on one item: one succeeds, one `409 ALREADY_DECIDED`.
- [ ] `[M]` A decision after the subject changed returns `409 REVISION_CHANGED` and applies nothing.
- [ ] `[S]` An overdue money item is escalated and stays undecided.
- [ ] `[A]` Gold-item accuracy per reviewer appears in the monthly report.

## Pitfalls

- **Reading the item, then updating it in a second statement** → two reviewers decide → claim and decide as conditional statements.
- **Approving the content as it is now, not as the AI judged it** → an edited post goes live unreviewed → match `SubjectVersion`.
- **Auto-approving on SLA timeout** → the queue becomes a delay, not a check → escalate instead.
- **Effect applied after the transaction in app code** → approved but never published, or published twice → same transaction plus outbox.
- **Showing only the AI output to the reviewer** → rubber-stamping → source beside the output.

## Related

`ai/document-extraction.md` · `ai/moderation.md` · `ai/audit-logging.md` · `backend/data/queue-tables-skip-locked.md` · `backend/workflows/sla-timers.md` · `backend/workflows/multi-step-submissions-review.md` · `backend/auth/rbac.md` · `ai/evals.md`
