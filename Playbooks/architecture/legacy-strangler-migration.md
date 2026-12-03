# Legacy replacement (strangler)

- **Situation:** "rewrite the old system", replacing an old PHP or .NET app, an Access database or Excel sheets used as the system, moving off an old ERP screen by screen, "can we run both while we switch", importing years of old data, old links and old ids that must keep working.
- **Skip when:** the old system is small (under ~20 tables), downtime is accepted and one rehearsed cutover script moves everything in one window; then do that with the import rules below. Restructuring inside one codebase: `quality/maintainability/refactoring.md`.
- **Decision:** replace in slices behind one routing front (Nginx): each slice (a screen or route group) moves to the new system together with write ownership of its entities, so every entity has exactly one writer at any time; the other side is kept current by a one-way idempotent sync job, never by dual writes from request code. Old ids live in a `LegacyIdMap`, imported rows are validated against the new rules with violations quarantined, and every slice keeps a tested route-back until its old code is deleted. The owner's slice order and cutover dates win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Rehearsed one-shot import: id map, validation, quarantine, reconciliation report |
| Standard | Live old system: slices behind Nginx, one writer per entity, one-way sync, route-back |
| Advanced | Large or busy legacy: change capture from the old database, dual-run comparison, staged decommission |

## Rules

### Minimum — always, never cut

- No big-bang rewrite of a system people use daily; the first slice reaches production within weeks.
- An ownership table (Entity, Writer: Old or New, Sync direction, Since) is kept in `Plan/` and changed only at a slice cutover.
- Never write both databases from one request: a failure between the two leaves them different with nobody knowing. The writer commits; a job syncs the other side.
- Old ids are kept: `LegacyIdMap (TenantId, EntityType, LegacyId, NewId)` unique on `(TenantId, EntityType, LegacyId)` and on `(TenantId, EntityType, NewId)`.
- Imported rows pass the new validation; failures go to `ImportIssues` with the legacy id and reason, never silently fixed or dropped.
- Old money as floats or decimals is converted to minor units with one stated rounding rule, and a report lists every row where rounding changed the value (`backend/data/money.md`).
- Old local times without a zone are read as Africa/Cairo through the tz database (DST since 2023), never a fixed `+02:00`; times that fall in a DST gap or overlap are quarantined.
- Each legacy database maps to a `TenantId` chosen at import; the tenant is never guessed from row contents.

### Standard — adds

- Nginx routes by path prefix: moved slices to the new app, the rest to the old one. Switching a slice is a reviewed config change and a reload.
- Before a slice's writer moves to the new system, the reverse sync (new → old) exists and is tested, so routing back loses no writes.
- Sync jobs advance their watermark only after the batch commits and upsert by legacy id, so a rerun is harmless.
- Users sign in once: the new system issues its own session after verifying the old credentials or session server-side; it never trusts a cookie or header the old app forwards without verification.
- Old password hashes are verified once at login and replaced with the new hash; unused accounts get a reset (`security/password-storage-hashing.md`).
- A daily reconciliation compares row counts and money sums per tenant between the two databases for every synced entity.

### Advanced — adds

- Change capture from the old database (triggers writing to a change table, or logical decoding) when the old code cannot be changed to emit events.
- Dual-run for risky logic (pricing, permissions) before cutover: `quality/maintainability/refactoring.md` Advanced.
- Decommission per slice: old tables read-only (write grants revoked), archived, dropped after the retention period.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Old and new system both edit customers during the move | Not allowed: one writer per entity; the sync job detects a change on the non-writer side and alerts instead of overwriting |
| Sync job crashes mid-batch | Watermark unchanged; the rerun upserts the same rows by legacy id; no duplicates |
| Old price `149.99000001` stored as float | Rounded half-up to `14999` piasters; the row appears in the rounding report |
| Two old customers with the same phone, now unique per tenant | The batch checks phones against the batch and the table first: the second goes to `ImportIssues` as `DUPLICATE_PHONE`, the rest of the batch imports; the owner decides the merge |
| Old timestamp `2024-04-26 00:30` local, inside the Cairo spring-forward gap | Quarantined as `INVALID_LOCAL_TIME`; not shifted silently |
| Bookmarked old link `/order.php?id=123` | `302` (not `301`: the target depends on the session's tenant, so browsers must not cache it) to `/orders/<NewId>` via `LegacyIdMap` for the signed-in user's tenant |
| Attacker: walks `/order.php?id=1..100000` to map ids | Route needs a session, looks up only the session's tenant, answers `404` for anything else, and is rate-limited |
| Slice rolled back after three days on the new writer | Reverse sync kept the old database current; Nginx routes back; nothing re-entered |
| Old rows that violate the new rules (negative stock, missing tax id) | Imported only if the new schema allows a flagged state; otherwise quarantined and listed for the owner |
| Data at 100×: 30M legacy rows in the first load | Keyset batches of 5,000 on the legacy primary key, multi-row upserts, resumable watermark, run off-hours with `statement_timeout`; secondary indexes built `CONCURRENTLY` after the load |
| Twice / parallel: the initial import is started twice | Advisory lock per entity type; upserts keyed by `(TenantId, EntityType, LegacyId)`, so a second run creates nothing new |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const LegacyIdMap = pgTable("LegacyIdMap", {
  TenantId: uuid("TenantId").notNull(),
  EntityType: text("EntityType").notNull(),
  LegacyId: text("LegacyId").notNull(),
  NewId: uuid("NewId").notNull(),
}, (T) => [
  primaryKey({ columns: [T.TenantId, T.EntityType, T.LegacyId] }),
  uniqueIndex("LegacyIdMapNew").on(T.TenantId, T.EntityType, T.NewId),
])

export async function ImportCustomersBatch(TenantId: string, Rows: TLegacyCustomer[]) {
  if (Rows.length === 0) return
  await db.transaction(async (Tx) => {
    await Tx.insert(LegacyIdMap)
      .values(Rows.map((R) => ({ TenantId, EntityType: "Customer", LegacyId: String(R.CustId), NewId: uuidv7() })))
      .onConflictDoNothing()
    const Mapped = await Tx.select({ LegacyId: LegacyIdMap.LegacyId, NewId: LegacyIdMap.NewId }).from(LegacyIdMap)
      .where(and(eq(LegacyIdMap.TenantId, TenantId), eq(LegacyIdMap.EntityType, "Customer"), inArray(LegacyIdMap.LegacyId, Rows.map((R) => String(R.CustId)))))
    const NewIdOf = new Map(Mapped.map((M) => [M.LegacyId, M.NewId]))
    const Parsed = Rows.map((R) => ({ LegacyId: String(R.CustId), Result: LegacyCustomer.safeParse(R) }))
    const Phones = Parsed.flatMap((P) => (P.Result.success ? [P.Result.data.Phone] : []))
    const PhoneOwner = new Map((Phones.length ? await Tx.select({ Phone: Customers.Phone, Id: Customers.Id }).from(Customers)
      .where(and(eq(Customers.TenantId, TenantId), inArray(Customers.Phone, Phones))) : []).map((C) => [C.Phone, C.Id]))
    const Good: TCustomerInsert[] = []
    const Issues: TImportIssue[] = []
    for (const { LegacyId, Result } of Parsed) {
      const Id = NewIdOf.get(LegacyId)!
      if (!Result.success) Issues.push({ TenantId, EntityType: "Customer", LegacyId, Reason: Result.error.issues[0].code })
      else if ((PhoneOwner.get(Result.data.Phone) ?? Id) !== Id) Issues.push({ TenantId, EntityType: "Customer", LegacyId, Reason: "DUPLICATE_PHONE" })
      else { PhoneOwner.set(Result.data.Phone, Id); Good.push({ ...Result.data, Id, TenantId }) }
    }
    if (Good.length) await Tx.insert(Customers).values(Good).onConflictDoUpdate({
      target: Customers.Id,
      set: { Name: sql`excluded."Name"`, Phone: sql`excluded."Phone"`, UpdatedAt: sql`now()` },
      setWhere: sql`${Customers.TenantId} = ${TenantId}`,
    })
    if (Issues.length) await Tx.insert(ImportIssues).values(Issues).onConflictDoNothing()
  })
}
```

```nginx
location /api/v1/customers/ { proxy_pass http://new_app; }
location /customers/        { proxy_pass http://new_app; }
location /                  { proxy_pass http://legacy_app; }
```

`LegacyCustomer` is the Zod schema that applies the new rules (`NormalizePhone`, `NameKeyV2`, lengths); `Reason` stores the issue code, never the rejected value. Batches come from the old database by keyset on its primary key, and the watermark is saved after this transaction commits.

Other stacks: the same map and batches in Laravel or .NET; for the routing front, any reverse proxy with path rules works.

## Verify

- [ ] `[M]` Running the import twice leaves row counts unchanged.
- [ ] `[M]` Every legacy row is either imported or listed in `ImportIssues` (counts add up).
- [ ] `[M]` The rounding report lists every money value that changed in conversion.
- [ ] `[S]` Routing a slice back to the old app after writes on the new side shows those writes in the old app.
- [ ] `[S]` An old link with another tenant's id returns 404.
- [ ] `[A]` The old tables of a decommissioned slice reject writes from the old app's role.

## Pitfalls

- **Dual writes from the request** → silent divergence on partial failure → one writer, one-way sync.
- **Route-back without reverse sync** → rollback loses days of data → reverse sync before moving the writer.
- **"Cleaning" data during import** → wrong merges nobody approved → quarantine and owner decision.
- **New random ids with no map** → broken links, impossible reconciliation → `LegacyIdMap`.

## Related

`quality/maintainability/refactoring.md` · `architecture/anti-corruption-layer.md` · `backend/files/idempotent-imports.md` · `backend/data/migrations.md` · `security/password-storage-hashing.md` · `devops/nginx-tls.md`
