# Offline sync for mobile apps

- **Situation:** the app must work without internet (field sales, delivery drivers, POS in a shop with weak signal), "save now, sync later", local queue of changes, two devices editing the same record, "the order was sent twice after the connection came back".
- **Skip when:** the app only reads cached data offline (TanStack Query persistence, `frontend/data-fetching.md`) or queues a few web edits (`frontend/optimistic-ui.md` Advanced).
- **Decision:** the app writes to a local database and an outbox of mutations, each carrying a device-generated record id (UUIDv7) and a `MutationId` used as the idempotency key; the server applies each mutation once, decides conflicts by data type (version check for human-edited records, server-authoritative for stock and money, append-only for events), and devices pull changes after a server sequence cursor, never by device clock.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Create-only offline (new orders, visits, notes), pull of reference data |
| Standard | Offline edits, multi-device users, deletes, conflicts, production |
| Advanced | Long offline periods, background sync, collaborative editing, encrypted local store |

## Rules

### Minimum — always, never cut

- New records get a UUIDv7 on the device; the server validates the format and inserts with `ON CONFLICT ("Id") DO NOTHING`, then checks the existing row belongs to the same tenant and user, otherwise `409` (never overwrite).
- Every queued mutation has a `MutationId` (UUID) generated once when queued and reused on every retry; the server claims it in `ProcessedMutations` unique on `(TenantId, MutationId)` and replays the stored result (`backend/reliability/idempotency.md`).
- Mutations are sent in queue order; a permanent `4xx` marks that mutation and its dependents failed and visible to the user; network errors and `5xx` retry with backoff; the queue never drops silently.
- Tenant, user and device come from the session, never from the payload; every handler runs the same validation and tenant filter as the online API.
- Client timestamps are stored as `ClientCreatedAt` for display only; ordering, windows and business time use the server's `ReceivedAt`. Each push also sends `ClientNow` (the device clock at sync); the server computes the device offset itself and corrects `ClientCreatedAt` with it (`backend/reliability/clock-skew.md`).
- Stock, prices and totals are recomputed and checked by the server at sync; an offline sale can be rejected (`409 OUT_OF_STOCK`) and the app shows it as rejected.
- The local database belongs to one user: on logout, unsent mutations are shown and must be synced or discarded explicitly; they are never sent under the next user's session.

### Standard — adds

- Pull: `GET /sync?Cursor=` is the change feed of `backend/api/delta-sync-endpoints.md`: changes ordered by `(TxId, ChangeSeq)` (writing transaction id and a server sequence, both set by one trigger on every insert, update and soft delete), including tombstones; pages of 500; the cursor is opaque. Index `(TenantId, TxId, ChangeSeq)` on every synced table, and the pull filters by the caller's tenant and scope.
- IMPORTANT: sequence values commit out of order. The pull reads `(TxId, ChangeSeq) > cursor` and only rows with `TxId < pg_snapshot_xmin(pg_current_snapshot())::text::bigint`, so every transaction that could still commit is excluded until it finishes. A cursor on `ChangeSeq` alone, even with that filter, skips a row from an older transaction that took a lower `ChangeSeq` and committed late (reproduced on PostgreSQL 16).
- Human-edited records carry `Version`; a push includes the base version; mismatch → `409 EDIT_CONFLICT` with the server copy, and the app shows the conflict (`backend/data/concurrency.md`). Last-write-wins only for fields declared so, ordered by server receive time.
- Dependent mutations reference parents by client id; a rejected parent rejects its children with `DEPENDENCY_REJECTED`.
- Push in batches (default up to 100 mutations), with a per-mutation result array; partial success is normal.
- Tombstones kept at least the maximum offline window (default 30 days); an older cursor gets `410 RESYNC_REQUIRED` and the app does a full resync after pushing its queue.
- Each mutation carries its payload schema version; the server accepts every version still inside the app's compatibility window (`mobile/force-update.md`).
- The app shows pending count, failed items with reason, and a retry action; one sync runs at a time per device (single-flight).

### Advanced — adds

- Background sync with WorkManager (Android) and BGTaskScheduler (iOS); best-effort, never the only trigger.
- Local store encrypted (SQLCipher) when it holds personal or financial data.
- CRDTs only for collaborative free text; never for stock or money.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request reached the server, response lost in a tunnel | Retry with the same `MutationId` returns the stored result; one order exists |
| Two devices edit the same customer offline | First push applies; second gets `409 EDIT_CONFLICT` with the server copy |
| Last unit sold offline on two devices | First sync wins; the second sale is rejected `OUT_OF_STOCK` (or backordered if the owner chose that) and shown to the seller |
| Device clock set to 2030 | Ordering and windows unaffected; the offset from `ClientNow` corrects `ClientCreatedAt`, flagged only if the corrected time is far from `ReceivedAt` |
| User logs out with 12 unsynced mutations | Warned; must sync or discard; nothing sent under the next user |
| Record deleted on the server while edited offline | Push returns `404`; the app shows "deleted on the server" and keeps the local edit viewable until dismissed |
| Device offline 45 days, retention 30 | Pull returns `410 RESYNC_REQUIRED`; queue pushed first, then full resync |
| App updated with queued mutations in an old payload schema | Server accepts the old version inside the window, or the new build migrates the queue before sending |
| Client UUID matches another tenant's row | `409`; nothing overwritten; the app regenerates the id for a create |
| Old rows: server rows from before `ChangeSeq` existed | Backfilled in id order through the trigger (`TxId` of the backfill, `ChangeSeq` from the sequence); devices start with a full sync |
| Data at 100×: 5,000 queued mutations on one device, 2,000 devices syncing at 8 a.m. | Batches of 100 in order, resumable after each batch, one short transaction per mutation; pull pages of 500 by `(TenantId, TxId, ChangeSeq)` index range, never `OFFSET` or a full table scan |
| Attacker: replays another user's `MutationId` or sends a `DeviceId` that is not theirs | Device from the session; a claim owned by another user comes back as `Rejected` with `MUTATION_ID_CONFLICT`, never their stored result |
| Twice / parallel: foreground and background sync flush the same queue | Device single-flight lock; server claim on `MutationId` makes the second a replay |

## Example — Standard, Bun + Hono + Drizzle

```ts
App.post("/sync/push", RequireAuth, async (C) => {
  const User = C.get("User")
  const Body = SyncPushSchema.parse(await C.req.json())
  const Results = []
  const DeviceId = C.get("DeviceId")
  for (const M of Body.Mutations) Results.push(await ApplyMutation(User, DeviceId, M))
  return C.json({ Data: Results })
})

async function ApplyMutation(User: TUser, DeviceId: string, M: TMutation) {
  return db.transaction(async (Tx) => {
    const [Claim] = await Tx.insert(ProcessedMutations)
      .values({ TenantId: User.TenantId, MutationId: M.MutationId, DeviceId, UserId: User.Id })
      .onConflictDoNothing()
      .returning()
    if (!Claim) {
      const [Prev] = await Tx.select().from(ProcessedMutations)
        .where(and(eq(ProcessedMutations.TenantId, User.TenantId), eq(ProcessedMutations.MutationId, M.MutationId), eq(ProcessedMutations.UserId, User.Id)))
      if (!Prev) return { MutationId: M.MutationId, Status: "Rejected", Code: "MUTATION_ID_CONFLICT" }
      return { MutationId: M.MutationId, ...Prev.Result, Replayed: true }
    }
    const Result = await Tx.transaction((Inner) => MUTATION_HANDLERS[M.Type](Inner, User, M.Payload)).then(
      (Data) => ({ Status: "Applied", Data }),
      (Err) => {
        if (Err instanceof AppError && Err.Status < 500) return { Status: "Rejected", Code: Err.Code }
        throw Err
      },
    )
    await Tx.update(ProcessedMutations).set({ Result }).where(and(eq(ProcessedMutations.TenantId, User.TenantId), eq(ProcessedMutations.Id, Claim.Id)))
    return { MutationId: M.MutationId, ...Result }
  })
}
```

The inner transaction is a savepoint: a rejected mutation rolls back its own writes but keeps the claim and its stored rejection. A concurrent duplicate blocks on the unique index until the first commits, then replays. A `5xx` rolls back the claim, so the device retries. `SyncPushSchema` caps the batch size at 100 and validates every payload with a discriminated union on `Type`, so `MUTATION_HANDLERS[M.Type]` only ever sees a known key. `DeviceId` is set by the auth middleware from the session's registered device.

Other stacks: WatermelonDB or PowerSync on the device with the same push contract; Laravel with the same `ProcessedMutations` table.

## Verify

- [ ] `[M]` Sending the same batch twice creates each record once and returns `Replayed: true` the second time.
- [ ] `[M]` A mutation with another tenant's record id returns `409` and changes nothing.
- [ ] `[M]` Logging out with pending items never sends them under the next account.
- [ ] `[S]` Two devices editing one record: the second push gets `409` with the server copy.
- [ ] `[S]` A cursor older than tombstone retention gets `410`.
- [ ] `[A]` Background sync and a manual sync started together apply each mutation once.

## Pitfalls

- **New `MutationId` per HTTP attempt** → duplicates after timeouts → generate once at queue time.
- **Server ids assigned on sync** → children can't reference parents created offline → device UUIDs.
- **Pull by `UpdatedAt > lastSync` using the device clock** → missed changes → server `ChangeSeq` cursor.
- **Pull cursor on a raw sequence, or on `ChangeSeq` alone** → rows committed late are skipped forever → `(TxId, ChangeSeq)` cursor plus `TxId < pg_snapshot_xmin(...)`.
- **Trusting offline totals** → wrong prices and negative stock → server recomputes and may reject.

## Related

`backend/reliability/idempotency.md` · `backend/data/concurrency.md` · `backend/data/soft-delete.md` · `frontend/optimistic-ui.md` · `mobile/force-update.md` · `backend/api/versioning.md` · `backend/api/delta-sync-endpoints.md` · `backend/reliability/clock-skew.md`
