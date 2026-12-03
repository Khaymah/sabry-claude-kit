# Bulk AI work through the batch API

- **Situation:** "tag all 80,000 products with AI overnight", re-classify every ticket after a category change, back-fill summaries for old records, monthly narratives for all tenants, "the nightly AI job costs too much", "run it at half price".
- **Skip when:** a person waits for the result (use the live call, `ai/llm-calls.md`), or there are under a few hundred items a day (live calls in a job are simpler). Speed of database-side batch jobs: `quality/performance/batch-job-throughput.md`.
- **Decision:** non-urgent model work over many items goes through the provider's Message Batches API, with our own `AiBatchItems` table as the source of truth: one row per item whose id is the request's `custom_id`, submitted in chunks by a job, results applied by `custom_id` with the same validation as a live call and an idempotent tenant-filtered update, failures re-queued a bounded number of times, and no item resubmitted while a batch that holds it can still finish. Table names, chunk sizes and attempt limits are defaults when the project has none; the owner's schedule and budget win; tenant filtering, validation of every result and "never pay twice for an item" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any batch submission: item table with `custom_id`, results by id, same validation as live, budget reserved |
| Standard | Recurring runs: submission and polling jobs, error and expiry handling, orphan batch recovery, progress per tenant |
| Advanced | Millions of items or several features: lanes per model, shared prompt prefixes cached, cost per run reported |

## Rules

### Minimum — always, never cut

- `AiBatchItems(Id uuid, TenantId, Feature, EntityId, InputHash, PromptVersion, Model, Status, Attempts, ProviderBatchId, SubmittedAt, Result jsonb, Error)` with unique `(TenantId, Feature, EntityId, InputHash, PromptVersion)`: the same work is queued once.
- `custom_id` is our item `Id`: never a name, email, phone or tenant slug, since it is stored at the provider. Keep it within the API's documented format (short; letters, digits, `_`, `-`; a uuid fits).
- One item = one request = one tenant's content. Two tenants' records are never combined in one prompt.
- Each request's `params` come from the same builder as the live call (model from config, system prompt version, schema, `max_tokens`), so batch and live answers are comparable.
- Results arrive in any order: match by `custom_id`, never by position.
- Apply each result as a live result: check the result type and `stop_reason`, validate with the Zod schema (`ai/structured-output.md`), then update with `WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Submitted'`.
- The tenant's AI budget is reserved for the chunk before submission (`ai/cost-limits.md`), at the batch rate from the rate table; items over budget stay `Pending` until the reset.
- Batch limits, completion window, result retention and discount are provider facts that change: at the time of writing up to 100,000 requests or 256 MB per batch, most done within an hour, at most 24 hours, results kept 29 days, half price; keep them in config and check the docs.

### Standard — adds

- Submission job (pg-boss schedule): claims up to 10,000 `Pending` items (`FOR UPDATE SKIP LOCKED`), sets them `Submitting` with an `AiBatches` row, commits, then calls the provider (never inside the transaction), then stores `ProviderBatchId` and sets items `Submitted`.
- Poll job every 5 minutes: retrieve each open batch; when `processing_status` is `ended`, stream its results and apply them in chunks of 1,000 with set-based updates.
- Result types: `succeeded` → validate and apply; `errored` with an invalid request → `Failed` (a bug, no retry, alert); other `errored`, `expired` and `canceled` → back to `Pending`, `Attempts + 1`; after 3 attempts → `Failed`.
- Items `Submitting` or `Submitted` are never put back to `Pending` until 25 hours after `SubmittedAt` (the provider's 24-hour window plus margin): a crash between "created at the provider" and "saved our id" must not pay twice.
- Orphan recovery: the poll job also lists provider batches of the last 2 days; for one whose id is on no `AiBatches` row, it reads the first result's `custom_id`, finds that item's `SubmissionId`, sets that `AiBatches` row `Open` with the provider id and its `Submitting` items `Submitted`, then applies it like any other.
- Validation failure on a batch result → one live repair call through the adapter, then `Failed` with `LLM_INVALID_OUTPUT`.
- Progress per tenant and run (`Pending`, `Submitted`, `Applied`, `Failed` counts) on the admin screen; the user-facing screen says "processing, ready by <time>".
- After applying, delete the batch at the provider when the feature's vendor decision requires it (`ai/vendor-data-privacy.md`); check the SDK version for the call.

### Advanced — adds

- Separate lanes per model and feature so a large back-fill cannot delay the nightly tagging.
- Put the long shared instructions first in every request so prompt caching can apply across the batch (`ai/prompt-caching.md`); measure through the usage of returned messages.
- Report cost per run and per tenant from the usage of results.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Results come back shuffled | Each result is matched by `custom_id` to its item; a test shuffles them |
| Result `errored` with an invalid request | Item `Failed` with the error type; not resubmitted; alert names the feature and prompt version |
| Result `expired` after 24 hours | Item back to `Pending` with `Attempts + 1`; third expiry → `Failed` |
| Product edited after submission (input hash changed) | Apply sees a different current `InputHash`; result dropped; the new hash already queued a new item |
| Product deleted or tenant offboarded while the batch runs | Apply's tenant-filtered lookup finds nothing; result dropped; provider batch deleted per the vendor decision |
| Worker crashes after the provider created the batch, before our id was saved | Items stay `Submitting`; the list scan finds the unknown batch, links it to our row through the first result's `custom_id` → `SubmissionId`, and applies it; nothing resubmitted for 25 hours |
| A result's JSON fails the schema | One live repair call; still invalid → `Failed` with `LLM_INVALID_OUTPUT` |
| Data at 100×: 2M items in one night | ~200 batches of 10,000, submission paced to the provider's batch rate limits; apply in chunks of 1,000; indexes `(Status, CreatedAt)` and `(ProviderBatchId)` |
| Twice / parallel: two poll workers see the same ended batch | `UPDATE "AiBatches" SET "Status" = 'Applying' WHERE "Id" = $1 AND "Status" = 'Open'`; one applies; item updates are conditional on `Submitted` anyway |
| The same 80,000 products enqueued again by a second click | Unique key on `(TenantId, Feature, EntityId, InputHash, PromptVersion)`; zero new items |
| Tenant's budget runs out at item 30,000 | The remaining items stay `Pending`; the run shows "paused: AI budget" and resumes after the reset |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitChunk(Feature: string) {
  const SubmissionId = crypto.randomUUID()
  const Items = await db.transaction(async (Tx) => {
    const Rows = await Tx.execute<{ Id: string; TenantId: string; EntityId: string }>(sql`
      UPDATE "AiBatchItems" SET "Status" = 'Submitting', "SubmissionId" = ${SubmissionId}, "SubmittedAt" = now()
      WHERE "Id" IN (SELECT "Id" FROM "AiBatchItems" WHERE "Feature" = ${Feature} AND "Status" = 'Pending'
                     ORDER BY "CreatedAt" LIMIT 10000 FOR UPDATE SKIP LOCKED)
      RETURNING "Id", "TenantId", "EntityId"`)
    if (Rows.length) await Tx.insert(AiBatches).values({ Id: SubmissionId, Feature, Status: "Creating", ItemCount: Rows.length })
    return Rows
  })
  if (!Items.length) return
  const Requests = await Promise.all(Items.map(async (I) => ({ custom_id: I.Id, params: await BuildParams(Feature, I.TenantId, I.EntityId) })))
  const Batch = await Sdk.messages.batches.create({ requests: Requests })
  await db.update(AiBatches).set({ ProviderBatchId: Batch.id, Status: "Open" }).where(eq(AiBatches.Id, SubmissionId))
  await db.update(AiBatchItems).set({ Status: "Submitted", ProviderBatchId: Batch.id }).where(and(eq(AiBatchItems.SubmissionId, SubmissionId), eq(AiBatchItems.Status, "Submitting")))
}

export async function ApplyBatch(ProviderBatchId: string, Schema: z.ZodTypeAny) {
  const Claimed = await db.update(AiBatches).set({ Status: "Applying" })
    .where(and(eq(AiBatches.ProviderBatchId, ProviderBatchId), eq(AiBatches.Status, "Open"))).returning({ Id: AiBatches.Id })
  if (!Claimed.length) return
  for await (const R of await Sdk.messages.batches.results(ProviderBatchId)) {
    const Item = await db.query.AiBatchItems.findFirst({ where: eq(AiBatchItems.Id, R.custom_id) })
    if (!Item || Item.Status !== "Submitted") continue
    const Done = R.result.type === "succeeded" && R.result.message.stop_reason === "end_turn"
      ? Schema.safeParse(SafeJson(R.result.message.content.map((B) => (B.type === "text" ? B.text : "")).join("")))
      : null
    const Next = Done?.success ? { Status: "Applied", Result: Done.data } : NextAfterFailure(Item, R.result.type)
    await db.update(AiBatchItems).set(Next)
      .where(and(eq(AiBatchItems.Id, Item.Id), eq(AiBatchItems.TenantId, Item.TenantId), eq(AiBatchItems.Status, "Submitted")))
  }
  await db.update(AiBatches).set({ Status: "Applied" }).where(eq(AiBatches.Id, Claimed[0].Id))
}
```

`BuildParams` is the live call's request builder, loading the entity with the tenant filter. `NextAfterFailure` maps `errored`/`expired`/`canceled` and schema failures to `Pending` (with `Attempts + 1`), a live repair, or `Failed` per the rules. For volume, replace the per-result lookup and the per-item `BuildParams` load with chunks of 1,000 ids loaded through `inArray` (no N+1). If the process dies between `create` and the `ProviderBatchId` update, the items stay `Submitting` and the orphan scan links and recovers them (`ApplyBatch` itself only takes `Open` batches and `Submitted` items). The write to the target table is conditional on the entity's current `InputHash`, so an edited product drops the old result. The limits in the rules match the Anthropic batch docs as of December 2026. A crash while `Applying` is reset by a sweeper after 30 minutes; item updates are conditional, so re-applying is safe.

Other stacks: the Python SDK has the same `messages.batches` calls; the item table and rules do not change.

## Verify

- [ ] `[M]` A test with shuffled results applies each to the right item.
- [ ] `[M]` No `custom_id` contains anything but our item id.
- [ ] `[M]` An invalid batch result never reaches the target table.
- [ ] `[S]` Killing the worker after `batches.create` leads to the results being applied once, with no resubmission.
- [ ] `[S]` Two parallel poll workers apply a batch once.
- [ ] `[A]` The run report shows cost per tenant at the batch rate.

## Pitfalls

- **Matching results by array position** → answers written to the wrong records → `custom_id`.
- **Calling the provider inside the claim transaction** → long locks and lost ids on rollback → claim, commit, call.
- **Resubmitting "stuck" items after an hour** → double cost when the first batch finishes → 25-hour rule plus orphan scan.
- **Skipping validation because "it's offline"** → bad tags on 80,000 products → same checks as live.

## Related

`ai/llm-calls.md` · `ai/structured-output.md` · `ai/cost-limits.md` · `ai/prompt-caching.md` · `backend/reliability/background-jobs.md` · `backend/data/queue-tables-skip-locked.md` · `quality/performance/batch-job-throughput.md` · `ai/vendor-data-privacy.md`
