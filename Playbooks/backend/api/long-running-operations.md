# Long-running operations (202 and a status URL)

- **Situation:** an endpoint that takes more than a few seconds (export, import, report, bulk action, provider sync, PDF batch), "the request times out", "the spinner never ends", the user wants to see progress, cancel, or download the result later.
- **Skip when:** the work finishes well under the proxy timeout and must answer inline; or a fire-and-forget side effect the user never tracks (`backend/reliability/background-jobs.md`).
- **Decision:** the POST validates, inserts an `Operations` row and answers `202 { OperationId }` with `Location: /api/v1/operations/<Id>`; a job does the work and moves the row through `Queued → Running → Succeeded | Failed | Cancelled` (`Cancelling` in between when a cancel arrives) with conditional updates; the client polls the status route (tenant- and actor-scoped) and reads the result through a link that re-checks permission. Route names, statuses and polling interval are defaults when the project has none; the owner's or project's existing ones win. Tenant scoping, validation before `202` and idempotent job handlers are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One slow action: `202`, a status row, polling |
| Standard | Several operation types: progress, cancel, dedup, result expiry, per-tenant concurrency cap |
| Advanced | Public API: push on completion (SSE or webhook), operation listing, documented SLAs per type |

## Rules

### Minimum — always, never cut

- Validate everything before `202`: a request that can never succeed is a `400` now, not a `Failed` operation later.
- No HTTP request waits for the job (no long-polling that holds a connection or a database client).
- The status route loads by `Id` with the tenant filter and the actor (or a permission to see others' operations); anything else is `404`.
- The job claims the row with `UPDATE … SET "Status" = 'Running' WHERE "Id" = $1 AND "Status" = 'Queued' RETURNING`; no row back means another worker has it or it was cancelled, and the job ends quietly.
- `Failed` carries an error code (`EXPORT_TOO_LARGE`, `PROVIDER_UNAVAILABLE`) and a translated message; never a stack trace or SQL.
- The job payload holds ids only (`OperationId`, `TenantId`); inputs live on the row, validated, so a retried job reads the same input. The worker sets the tenant context from the payload and claims the row with both ids in the `WHERE`.

### Standard — adds

- Row: `Operations(Id, TenantId, ActorId, Type, Status, Input jsonb, InputHash, Processed, Total, Cursor jsonb, Attempts, ResultFileId, ErrorCode, HeartbeatAt, CreatedAt, FinishedAt, ExpiresAt)`.
- Enqueue in the insert's transaction with `Enqueue(Tx, TenantId, …)` (`backend/reliability/background-jobs.md`, an `Outbox` row), so the job exists if and only if the row committed; a sweeper still re-enqueues `Queued` rows older than 2 minutes.
- Dedup: an `Idempotency-Key` replays the same `202` and `OperationId` (`backend/reliability/idempotency.md`); a partial unique index `("TenantId", "Type", "InputHash") WHERE "Status" IN ('Queued', 'Running')` returns the running operation instead of starting a second.
- Per-tenant cap on open (`Queued`/`Running`) operations per type (default 3), checked inside the insert's transaction after `pg_advisory_xact_lock` on the tenant and type, so two parallel POSTs cannot both pass a count of 2; over it → `429 OPERATIONS_LIMIT` with `Retry-After`.
- Progress (`Processed`, `Total`) and `HeartbeatAt` are written per chunk, not per row; a `Running` row with a heartbeat older than 10 minutes is put back to `Queued` by the sweeper (`WHERE "Status" = 'Running' AND "HeartbeatAt" < now() - interval '10 minutes'`, so a live worker's row is never stolen) and retried from its checkpoint, or marked `Failed` after 3 attempts.
- `202` and every non-final status response carry `Retry-After: 2`; the client backs off to 10 s.
- Cancel: `POST /operations/:Id/cancel` is one conditional update: `Queued` → `Cancelled` at once (no job will claim it), `Running` → `Cancelling`, which the job checks between chunks and ends as `Cancelled`; a finished operation → `409 OPERATION_FINISHED`.
- Results are files in private storage served through `backend/files/signed-urls-storage.md`; rows and files expire (default 7 days) and a purge job deletes both.

### Advanced — adds

- Completion is pushed (`backend/api/realtime-sse.md` or a webhook) so clients stop polling.
- `GET /operations?Type=&Status=` lists the actor's operations with keyset pagination.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: `GET /operations/<another tenant's Id>` | `404 OPERATION_NOT_FOUND`, same as a random uuid |
| Same POST with the same `Idempotency-Key` twice | Second gets the same `202` and `OperationId`; one job runs |
| Two different users export the same filter at once | Each gets their own operation (different `ActorId` in the hash); the cap applies per tenant |
| The job is enqueued twice (sweeper and original) | The second claim updates no row and exits; work runs once |
| Worker killed at 60% | Heartbeat goes stale; the retry resumes from the last checkpoint; `Processed` never counts a chunk twice |
| Cancel while `Queued`, or after `Succeeded` | `Queued` → `Cancelled` at once and the job's claim later finds no row; after `Succeeded` → `409 OPERATION_FINISHED`, the result stays downloadable |
| Result requested after `ExpiresAt` | `404`; the client starts a new operation |
| Client polls every 100 ms | `Retry-After` ignored → the route's rate limit answers `429`; the status read is a primary-key lookup either way |
| The actor loses the permission while the job runs | Checked per chunk; the operation ends `Failed` with `PERMISSION_REVOKED` |
| Input with 2 million ids in the body | `400` at the edge (cap 1,000; larger sets go by filter or an uploaded file id) |
| Data at 100×: 20,000 operations/day, 300 status reads/s | Status by primary key; list by index `("TenantId", "ActorId", "CreatedAt" DESC, "Id" DESC)`; expired rows purged daily in batches |
| Twice / parallel: user double-clicks "Export" | Idempotency key or the partial unique index returns the first operation; never two jobs. A fourth different export while 3 are open → `429 OPERATIONS_LIMIT`, even when sent in parallel (advisory lock) |

## Example — Standard, Bun + Hono + Drizzle

```ts
OperationsRoutes.post("/exports/orders", Auth, Require("Orders.Export"), Idempotent, zValidator("json", ExportOrdersBody, ValidationHook), async (c) => {
  const Input = c.req.valid("json")
  const TenantId = CurrentTenantId()
  const ActorId = c.get("User").Id
  const InputHash = HashJson({ ActorId, Input })
  const { Id } = await InTenant(TenantId, async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${TenantId}:ExportOrders`}, 0))`)
    const Active = await FindActive(Tx, TenantId, "ExportOrders", InputHash)
    if (Active) return { Id: Active }
    const Open = await Tx.$count(Operations, and(eq(Operations.TenantId, TenantId), eq(Operations.Type, "ExportOrders"), inArray(Operations.Status, ["Queued", "Running"])))
    if (Open >= 3) throw new AppError("OPERATIONS_LIMIT", 429, { RetryAfter: 30 })
    const [Row] = await Tx.insert(Operations)
      .values({ TenantId, ActorId, Type: "ExportOrders", Status: "Queued", Input, InputHash, ExpiresAt: sql`now() + interval '7 days'` })
      .returning({ Id: Operations.Id })
    await Enqueue(Tx, TenantId, "operations.export-orders", { OperationId: Row.Id })
    return { Id: Row.Id }
  })
  c.header("Location", `/api/v1/operations/${Id}`)
  c.header("Retry-After", "2")
  return c.json({ Success: true, Data: { OperationId: Id, Status: "Queued" } }, 202)
})

OperationsRoutes.get("/:Id", Auth, zValidator("param", IdParam, ValidationHook), async (c) => {
  const { Id } = c.req.valid("param")
  const [Op] = await db.select({ Id: Operations.Id, Status: Operations.Status, Processed: Operations.Processed, Total: Operations.Total, ErrorCode: Operations.ErrorCode, ResultFileId: Operations.ResultFileId })
    .from(Operations)
    .where(and(ForTenant(Operations), eq(Operations.Id, Id), eq(Operations.ActorId, c.get("User").Id), gt(Operations.ExpiresAt, sql`now()`)))
  if (!Op) throw new AppError("OPERATION_NOT_FOUND", 404)
  if (Op.Status === "Queued" || Op.Status === "Running") c.header("Retry-After", "2")
  return c.json({ Success: true, Data: { ...Op, ResultUrl: Op.ResultFileId ? `/api/v1/files/${Op.ResultFileId}/download` : null } })
})

export async function ClaimOperation(OperationId: string, TenantId: string) {
  const [Op] = await db.update(Operations)
    .set({ Status: "Running", HeartbeatAt: sql`now()` })
    .where(and(eq(Operations.TenantId, TenantId), eq(Operations.Id, OperationId), eq(Operations.Status, "Queued")))
    .returning()
  return Op ?? null
}
```

The advisory lock serialises creates per tenant and type, so the active-operation lookup, the count of open operations (index `("TenantId", "Type", "Status")`) and the insert cannot interleave; the partial unique index stays as the last guard. `Enqueue` writes an `Outbox` row in the same transaction and adds `TenantId` to the job data; duplicates are stopped by the row claim, not by `singletonKey`. The worker sets the tenant context from the payload's `TenantId` (RLS needs it before the claim) and never logs `Input`.

## Verify

- [ ] `[M]` Another tenant's or another user's operation id returns 404.
- [ ] `[M]` Two workers given the same `OperationId` run the work once.
- [ ] `[S]` Killing the worker mid-run and restarting finishes with exact counts.
- [ ] `[S]` Double POST with one idempotency key returns one `OperationId`.
- [ ] `[S]` Expired results return 404 and their files are gone from storage after the purge.

## Pitfalls

- **Doing the work in the request with a raised timeout** → Nginx or the client gives up, the work runs twice on retry → `202` and a job.
- **`Boss.send` straight to the queue inside the transaction** → the job runs before commit and finds no row, or runs for a rolled-back one → `Enqueue` writes an outbox row in the transaction.
- **Status route by id only** → any user reads any export → tenant and actor in the `WHERE`.

## Related

`backend/reliability/background-jobs.md` · `backend/workflows/bulk-operations.md` · `backend/reporting/large-exports.md` · `backend/files/signed-urls-storage.md` · `backend/reliability/idempotency.md`
