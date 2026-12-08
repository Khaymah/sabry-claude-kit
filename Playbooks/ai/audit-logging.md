# Audit trail for AI decisions

- **Situation:** "why did the AI hide my review", "which model approved this invoice", a customer disputes an AI answer, a regulator or enterprise client asks how AI decisions are made, "we changed the prompt, which results came from the old one", tracing what an agent did.
- **Skip when:** the AI only drafts text a person edits and sends as their own, with no automatic effect. Token and cost metering: `ai/cost-limits.md`; application logs: `ai/llm-calls.md`; data changes made by people: `backend/data/audit-log.md`.
- **Decision:** every AI output that changes data, decides about a person or is shown as fact writes one append-only `AiDecisions` row in the same transaction as its effect: tenant, feature, subject, model id, prompt and schema versions, input references and hash (not raw text by default), the structured output, the action taken, and later human overrides as new rows linked to it. Table and column names are defaults when the project has none; the project's existing audit tables win if they hold these fields; append-only, tenant scoping and no secrets or unrequested raw personal data are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | AI output with an effect: one row per decision with model, prompt version, output and action, append-only |
| Standard | Customers or staff can dispute: overrides, explanation view, raw-input opt-in with retention, export per subject |
| Advanced | Regulated or enterprise clients: tamper evidence, partitioning, periodic reports per model and prompt version |

## Rules

### Minimum — always, never cut

- Write the `AiDecisions` row in the same transaction as the effect (comment hidden, extraction marked, refund drafted); an effect without its row, or a row without its effect, is impossible.
- Columns: `Id`, `TenantId`, `Feature`, `SubjectType`, `SubjectId`, `ActorUserId` (who triggered it, nullable for jobs), `Model`, `PromptVersion`, `SchemaVersion`, `InputRefs` (ids of records read), `InputHash`, `Output` (validated JSON), `Action`, `Confidence`, `RunId`, `CreatedAt`.
- Model id is the exact id returned by the API response, not the config alias, so a later provider change is visible.
- The app's database role (not the table owner) can `INSERT` and `SELECT` on `AiDecisions`, never `UPDATE` or `DELETE` (`REVOKE` in the migration); corrections are new rows.
- No raw prompt, document text, secret or tool credential in the row; tool arguments are stored only after the redaction of `ai/pii-redaction.md`, or as a hash.
- Reading decisions goes through the tenant filter and a permission (`AiAudit.Read`); a subject's own decisions are visible to that subject only through a dedicated, filtered endpoint (`backend/auth/rbac.md`).

### Standard — adds

- Human override: a reviewer's change writes a new row (`Action = 'Overridden'`, `OverridesId`, `ActorUserId`, `Reason`) and the normal audit-log entry for the data change.
- Explanation view per subject: what the AI decided, when, which policy and prompt version, and whether a person reviewed it; the `Reason` field from the model is shown as the model's reason, not as fact.
- Raw inputs stored only when the tenant opts in for that feature: in a separate `AiDecisionInputs` table, encrypted, with a retention date (default 90 days) and purged by a job (`backend/data/data-retention.md`); the decision row and its hash stay.
- A deletion request for a person purges their raw inputs and redacts `Output` fields that hold their data; the row remains with hashes (`security/personal-data.md`).
- Export per subject or per period, paginated by cursor.

### Advanced — adds

- Tamper evidence: each row stores `PrevHash` of the tenant's previous row, written under `pg_advisory_xact_lock` on the tenant so parallel inserts cannot fork the chain; a nightly job verifies the chain and alerts on a break.
- Monthly partitions by `CreatedAt`; old partitions moved to cheaper storage per retention. A partitioned table's primary key and unique indexes must include `CreatedAt`, so the retry dedupe moves to a small unpartitioned `AiDecisionRuns` key table inserted in the same transaction.
- Reports per model and prompt version: decisions, override rate, appeal outcomes; a rising override rate blocks the next model rollout (`ai/evals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The moderation job hides a comment and crashes before writing the decision | Both are in one transaction; the job retries and does both or neither |
| Retry of the same job after a timeout | Unique `("TenantId", "Feature", "SubjectType", "SubjectId", "RunId")`: the second insert is a no-op; one decision row |
| Twice / parallel: two reviewers override the same decision | The override is a conditional update on the subject (`ReviewedBy IS NULL`); one wins, the other gets `409 ALREADY_DECIDED`; both attempts are never two effective overrides |
| Customer asks "why was my review hidden" | Explanation endpoint returns label, date, policy version and review status for their own content; another customer's review id → `404` |
| Staff of tenant A queries decisions with a tenant B `SubjectId` | Query carries tenant A's filter → empty result / `404`, never B's rows |
| Agent tool call contained an API key in its arguments | Arguments redacted before storage; the secret never appears in `AiDecisions` or logs |
| Provider silently moves an alias to a new snapshot | `Model` holds the id from the response, so decisions before and after are separable |
| A person exercises deletion | Raw inputs purged, personal fields in `Output` replaced by `"[redacted]"` through a privileged purge function (the only `UPDATE` path, itself audited); hashes and actions remain |
| Data at 100×: 50M decisions, one subject's history requested | Index `("TenantId", "SubjectType", "SubjectId", "CreatedAt" DESC)`, cursor pagination, only listed columns selected; monthly partitions prune old ranges |
| Auditor wants "all decisions by prompt v12 last month" | Index `("TenantId", "Feature", "PromptVersion", "CreatedAt")`; export runs as a job for large ranges (`backend/reporting/large-exports.md`) |
| Prompt file edited without bumping the version | CI fails: the prompt file's hash must match the registered version |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const AiDecisions = pgTable("AiDecisions", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  Feature: text("Feature").notNull(),
  SubjectType: text("SubjectType").notNull(),
  SubjectId: uuid("SubjectId").notNull(),
  ActorUserId: uuid("ActorUserId"),
  RunId: text("RunId").notNull(),
  Model: text("Model").notNull(),
  PromptVersion: text("PromptVersion").notNull(),
  SchemaVersion: integer("SchemaVersion").notNull(),
  InputRefs: jsonb("InputRefs").$type<string[]>().notNull(),
  InputHash: text("InputHash").notNull(),
  Output: jsonb("Output").notNull(),
  Action: text("Action").notNull(),
  Confidence: integer("Confidence"),
  OverridesId: uuid("OverridesId"),
  Reason: text("Reason"),
  CreatedAt: timestamp("CreatedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [
  uniqueIndex("AiDecisionsRun").on(T.TenantId, T.Feature, T.SubjectType, T.SubjectId, T.RunId),
  index("AiDecisionsSubject").on(T.TenantId, T.SubjectType, T.SubjectId, T.CreatedAt.desc()),
])

export async function OverrideDecision(Ctx: { TenantId: string; UserId: string }, DecisionId: string, NewAction: "Allow" | "Hide", Reason: string) {
  return db.transaction(async (Tx) => {
    const [Original] = await Tx.select({ SubjectId: AiDecisions.SubjectId, SubjectType: AiDecisions.SubjectType, Feature: AiDecisions.Feature, Model: AiDecisions.Model, PromptVersion: AiDecisions.PromptVersion, SchemaVersion: AiDecisions.SchemaVersion })
      .from(AiDecisions).where(and(eq(AiDecisions.TenantId, Ctx.TenantId), eq(AiDecisions.Id, DecisionId)))
    if (!Original || Original.SubjectType !== "Comment") throw new AppError("NOT_FOUND", 404)
    const Changed = await Tx.update(Comments).set({ Status: NewAction === "Allow" ? "Visible" : "Hidden", ReviewedBy: Ctx.UserId })
      .where(and(eq(Comments.TenantId, Ctx.TenantId), eq(Comments.Id, Original.SubjectId), isNull(Comments.ReviewedBy)))
      .returning({ Id: Comments.Id })
    if (!Changed.length) throw new AppError("ALREADY_DECIDED", 409)
    await Tx.insert(AiDecisions).values({ ...Original, TenantId: Ctx.TenantId, ActorUserId: Ctx.UserId, RunId: `override:${DecisionId}`, InputRefs: [DecisionId], InputHash: "", Output: {}, Action: "Overridden", OverridesId: DecisionId, Reason: Reason.slice(0, 500) })
    await WriteAuditLog(Tx, Ctx, "Comment.ModerationOverride", Original.SubjectId, { NewAction })
  })
}
```

Migration adds `REVOKE UPDATE, DELETE ON "AiDecisions" FROM app_role;`. The override keeps the original row untouched and only succeeds while no person has reviewed the comment (held, auto-hidden or auto-allowed alike, so appeals work), which is what makes two parallel overrides resolve to one. `Reason` is validated at the route (1–500 characters).

Other stacks: the same append-only table; an external log store is acceptable only as a copy, with the database row as the record written in the same transaction.

## Verify

- [ ] `[M]` Every code path that applies an AI result also inserts an `AiDecisions` row in the same transaction (test by forcing the insert to fail: the effect rolls back).
- [ ] `[M]` The app role cannot `UPDATE` or `DELETE` `AiDecisions` (migration test).
- [ ] `[M]` No row contains prompt text or secrets in a fixture run with seeded secrets.
- [ ] `[S]` Two parallel overrides: one succeeds, one `409 ALREADY_DECIDED`.
- [ ] `[S]` Raw inputs are purged after their retention date; decision rows remain.
- [ ] `[A]` The nightly hash-chain check passes and alerts when a row is altered by hand.

## Pitfalls

- **Logging decisions only to application logs** → rotated away, not queryable per subject → table row in the same transaction.
- **Storing the config alias as the model** → cannot tell which snapshot decided → id from the response.
- **Updating the decision on override** → history lost → new linked row.
- **Full prompts stored "for debugging"** → personal data copied everywhere → refs, hash and opt-in raw storage with retention.
- **One audit endpoint without tenant filter for "admins"** → cross-tenant leak → tenant filter plus permission.

## Related

`backend/data/audit-log.md` · `ai/moderation.md` · `ai/document-extraction.md` · `ai/agent-loops.md` · `ai/pii-redaction.md` · `ai/evals.md` · `backend/data/data-retention.md` · `security/personal-data.md` · `backend/reporting/large-exports.md`
