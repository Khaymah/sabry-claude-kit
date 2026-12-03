# Record locking and check-out

- **Situation:** "show 'Ahmed is editing this contract' and stop others from editing", long edits of a contract, a patient chart, a product page or a document, check-out and check-in of a file, a lock left behind when the laptop slept or the tab closed, "an admin must be able to unlock it", two tabs of the same user.
- **Skip when:** short form edits where a `409` on save is acceptable: optimistic `Version` alone (`backend/data/concurrency.md`, `backend/api/conditional-requests.md`). Live co-editing of the same text (CRDT) is a different design.
- **Decision:** an edit lock is a lease row `RecordLocks` keyed by `(TenantId, EntityType, EntityId)` with `HolderId`, a random `LockToken` and `ExpiresAt` (default 3 minutes, renewed by a heartbeat every 60 s), taken by one `INSERT … ON CONFLICT DO UPDATE … WHERE "ExpiresAt" <= now()`; a save must present the current token and the record's `Version`, so the lock is a courtesy for people and the version check stays the real guard. Lease, codes and names are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, the token check on save and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One record type with long edits, lock with lease and release |
| Standard | Heartbeat, admin force-unlock with audit, same-user takeover, holder shown to viewers |
| Advanced | File check-out and check-in with versions, locks on a record and its children, lock reports |

## Rules

### Minimum — always, never cut

- Locks expire by time, compared with the database clock (`now()`), never by a cleanup job alone and never by the client's clock.
- Acquire first loads the record with the tenant filter and the edit permission; missing or foreign → `404`, no permission → `403`, before any lock row is written.
- `LockToken` is 32 random bytes (base64url), returned only to the holder, compared in SQL (`WHERE "LockToken" = $1`); never in URLs or logs.
- Save runs in one transaction: verify the token row (`FOR UPDATE`) and do the versioned update (`WHERE "Version" = $v`); token not current → `409 LOCK_LOST`, version moved → `409 EDIT_CONFLICT` with the current data.
- Writes that do not go through the editor (jobs, imports, API clients) ignore the lock but bump `Version`, so the holder's next save gets `409 EDIT_CONFLICT` instead of overwriting them.

### Standard — adds

- Heartbeat `POST …/lock/renew` with the token extends `ExpiresAt` if the token is still the current one, even after expiry when nobody else took it; the client stops renewing when the tab is hidden for more than the lease.
- Locked by someone else → `409 RECORD_LOCKED { HolderName, Since, ExpiresAt }`; the holder's name only to users who can view the record.
- Same user, different tab or device: `409 RECORD_LOCKED { SameUser: true }`; the client may call takeover, which replaces the token and makes the old tab's next save `409 LOCK_LOST`.
- Force unlock needs `Locks.Override`, writes an audit row and notifies the holder; the holder's unsaved changes stay in their draft (`backend/workflows/drafts-autosave.md`).
- Release (`DELETE` with the token) on save-and-close and on `pagehide` with `navigator.sendBeacon`; the lease covers the cases where neither runs.
- Deactivating a user deletes their locks.

### Advanced — adds

- Check-out of a file: the lock row plus `CheckedOutVersion`; check-in creates the new version by the rules of `backend/files/document-versions.md` (`VersionNo` from the locked document row) and releases the lock in the same transaction; cancelling check-out releases without a version.
- Locking a parent (contract) covers its children (clauses); child edits check the parent lock.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Holder closes the tab without releasing | Lock expires 3 minutes after the last heartbeat; the next user acquires it |
| Laptop sleeps 10 minutes, wakes, user saves; nobody else took the lock | Token is still current: save accepted if `Version` matches, lease renewed |
| Laptop sleeps; Mona acquired the lock meanwhile and saved | Ahmed's save → `409 LOCK_LOST`; his edits stay in his draft for a manual merge |
| Two users click Edit at the same instant | One `INSERT … ON CONFLICT` wins; the other gets `409 RECORD_LOCKED` with the winner's name |
| Nightly import updates the locked product's price | Import bumps `Version`; the holder's save gets `409 EDIT_CONFLICT` showing the new price |
| Forged or old `LockToken` on save | `409 LOCK_LOST`; nothing written |
| Lock request for a record of another tenant | `404`; no lock row is created and no holder name leaks |
| Admin force-unlocks a contract | Lock row deleted, audit row written, holder notified; holder's next save `409 LOCK_LOST` |
| Data at 100×: 5,000 people editing, heartbeats every 60 s | About 85 single-row updates per second on a primary key; rows stay small, updates are HOT; no table scans |
| Twice / parallel: the same user opens the record in two tabs | Second tab gets `409 RECORD_LOCKED { SameUser: true }`; takeover moves the lock and the first tab becomes read-only on its next heartbeat |

## Example — Standard, Bun + Hono + Drizzle

```ts
const LeaseSeconds = 180

export async function AcquireLock(Ctx: TCtx, EntityType: TLockable, EntityId: string, Attempt = 0): Promise<{ LockToken: string; ExpiresAt: string }> {
  await LoadEditableOrThrow(Ctx, EntityType, EntityId)
  const Token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")
  const Rows = await Db.execute<{ ExpiresAt: string }>(sql`
    INSERT INTO "RecordLocks" ("TenantId", "EntityType", "EntityId", "HolderId", "LockToken", "AcquiredAt", "ExpiresAt")
    VALUES (${Ctx.TenantId}, ${EntityType}, ${EntityId}, ${Ctx.UserId}, ${Token}, now(), now() + make_interval(secs => ${LeaseSeconds}))
    ON CONFLICT ("TenantId", "EntityType", "EntityId") DO UPDATE
      SET "HolderId" = excluded."HolderId", "LockToken" = excluded."LockToken", "AcquiredAt" = now(), "ExpiresAt" = excluded."ExpiresAt"
      WHERE "RecordLocks"."ExpiresAt" <= now()
    RETURNING "ExpiresAt"`)
  if (Rows.length) return { LockToken: Token, ExpiresAt: Rows[0].ExpiresAt }
  const [Held] = await Db.select({ HolderId: RecordLocks.HolderId, Since: RecordLocks.AcquiredAt, ExpiresAt: RecordLocks.ExpiresAt }).from(RecordLocks)
    .where(and(eq(RecordLocks.TenantId, Ctx.TenantId), eq(RecordLocks.EntityType, EntityType), eq(RecordLocks.EntityId, EntityId)))
  if (!Held && Attempt < 3) return AcquireLock(Ctx, EntityType, EntityId, Attempt + 1)
  if (!Held) throw new AppError("RECORD_LOCKED", 409, { SameUser: false })
  throw new AppError("RECORD_LOCKED", 409, { HolderName: await DisplayName(Ctx.TenantId, Held.HolderId), Since: Held.Since, ExpiresAt: Held.ExpiresAt, SameUser: Held.HolderId === Ctx.UserId })
}

export async function SaveContract(Ctx: TCtx, Id: string, LockToken: string, Version: number, Changes: TContractChanges) {
  return Db.transaction(async (Tx) => {
    const [Lock] = await Tx.select({ HolderId: RecordLocks.HolderId }).from(RecordLocks)
      .where(and(eq(RecordLocks.TenantId, Ctx.TenantId), eq(RecordLocks.EntityType, "Contract"), eq(RecordLocks.EntityId, Id), eq(RecordLocks.LockToken, LockToken))).for("update")
    if (!Lock || Lock.HolderId !== Ctx.UserId) throw new AppError("LOCK_LOST", 409)
    const [Row] = await Tx.update(Contracts).set({ ...Changes, Version: sql`${Contracts.Version} + 1` })
      .where(and(eq(Contracts.TenantId, Ctx.TenantId), eq(Contracts.Id, Id), eq(Contracts.Version, Version), NotDeleted(Contracts))).returning()
    if (!Row) throw new AppError("EDIT_CONFLICT", 409, { Current: await GetContract(Tx, Ctx, Id) })
    await Tx.update(RecordLocks).set({ ExpiresAt: sql`now() + make_interval(secs => ${LeaseSeconds})` })
      .where(and(eq(RecordLocks.TenantId, Ctx.TenantId), eq(RecordLocks.EntityType, "Contract"), eq(RecordLocks.EntityId, Id), eq(RecordLocks.LockToken, LockToken)))
    return Row
  })
}
```

The retry in `AcquireLock` covers a lock released between the two statements and stops after 3 attempts. `LockToken` is validated at the edge as 43 base64url characters. `GetContract` returns `null` for a deleted contract, which the route maps to `404`. `Changes` comes from the strict update schema (`security/mass-assignment.md`), never containing `Version` or `TenantId`.

Other stacks: the same lease row in any SQL database; Redis `SET key token NX PX 180000` works for the lock itself, but the save must still check the version in the database.

## Verify

- [ ] `[M]` A lock not renewed for the lease time can be taken by another user.
- [ ] `[M]` Saving with a wrong or old token returns 409 and writes nothing.
- [ ] `[M]` A job update during an edit makes the holder's save return `409 EDIT_CONFLICT`.
- [ ] `[S]` 20 parallel acquires on one record: one token issued, 19 `409 RECORD_LOCKED`.
- [ ] `[S]` Force unlock writes an audit row and the old holder's save fails.
- [ ] `[A]` Check-in creates exactly one file version and releases the lock.

## Pitfalls

- **Lock without expiry** → records stuck forever after a crash → lease with `ExpiresAt`.
- **Lock as the only guard** → jobs and API clients overwrite the editor or vice versa → `Version` on every save.
- **`IsLocked` boolean on the record** → every heartbeat rewrites a wide hot row and triggers → separate small lock table.
- **Expiry compared with the client or app-server clock** → skew steals or extends locks → `now()` in SQL.

## Related

`backend/data/concurrency.md` · `backend/api/conditional-requests.md` · `backend/workflows/drafts-autosave.md` · `backend/data/audit-log.md` · `security/mass-assignment.md`
