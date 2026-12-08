# Merging duplicate records

- **Situation:** the same product, supplier, item, category, company or account entered twice; "merge these two", a possible-duplicates list, child rows (orders, prices, stock, attachments) that must move to the kept record, a merge that failed on a unique constraint, a merge someone wants undone, old links and integrations pointing at the merged-away id.
- **Skip when:** contacts and customers matched by phone or email: `domains/crm/contacts-dedup.md` (matching, review queue and survivor rules for people) uses the same engine. Preventing duplicates at create time: `backend/data/unique-business-keys.md`. Duplicate import files: `backend/files/idempotent-imports.md`.
- **Decision:** a merge is one transaction that locks the survivor and losers in `Id` order, re-points every referencing row listed in a per-entity merge registry (plain re-point, re-point dropping rows that would duplicate a unique key, or a domain handler such as stock), records each moved row in `MergeRePoints`, marks losers soft-deleted with `MergedIntoId` (collapsing older chains onto the survivor), writes a `Merges` row and an audit entry, and enqueues outbox events for search, caches and integrations; a CI test fails when a foreign key to the entity is missing from the registry. Codes, caps and table names are defaults when the project has none; the tenant filter, locking and completeness of the registry are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Rare manual merges of one entity type with few child tables |
| Standard | Merges as a routine admin task, children with unique keys, unmerge within a window |
| Advanced | Records with hundreds of thousands of children, automatic candidate detection, external systems holding the ids |

## Rules

### Minimum — always, never cut

- Input: one survivor and 1–20 distinct losers, all uuids, survivor not among losers → else `400 VALIDATION_FAILED` with `Details`. All are loaded with `TenantId`, `FOR UPDATE`, in `Id` order; any missing or another tenant's → `404 <ENTITY>_NOT_FOUND`; a loser already merged → `409 ALREADY_MERGED` with its `MergedIntoId`.
- Re-point, never copy or sum: orders, invoices, payments and ledger rows move to the survivor unchanged; money is never added into a field.
- Every table that holds the entity's id is in the registry: foreign keys (checked by the CI test against `pg_constraint`) and id columns without one (generic `(EntityType, EntityId)` tables, audit references are left as history).
- Losers stay as soft-deleted rows with `MergedIntoId`; rows that pointed at a loser through `MergedIntoId` are updated to the survivor in the same transaction, so chains are one hop.
- Every statement in the merge carries `TenantId`.
- The merge is audited with the actor, survivor, losers and the fields chosen (`backend/data/audit-log.md`).

### Standard — adds

- Survivor fields: the user picks per field in the merge screen; default is the survivor's non-empty value, else the newest loser's; the picks are written in the same transaction with the survivor's `Version`.
- Children with a unique key involving the entity (`ProductSuppliers(ProductId, SupplierId)`, tag links) are re-pointed one loser at a time with `NOT EXISTS` against the survivor's rows; the leftovers are true duplicates and are deleted, recorded in `MergeRePoints` with `Action = 'Dropped'` and their data in `Before`.
- Domain handlers own what cannot be re-pointed blindly: stock per branch moves by ledger transfer movements (`domains/inventory/stock-ledger.md`), effective-dated prices keep the survivor's schedule (`backend/data/effective-dating.md`).
- Reads by a loser id follow `MergedIntoId` once and return the survivor with `MergedFrom` set; writes on a loser id → `409 RECORD_MERGED` with `MergedIntoId`.
- Unmerge within 30 days (default): restores the loser and moves back exactly the rows listed in `MergeRePoints`; rows created on the survivor after the merge stay there; dropped duplicates are reinserted from `Before`.
- Outbox events (`architecture/events-side-effects.md`) `RecordMerged { EntityType, SurvivorId, LoserIds }` update search indexes, caches and integration mappings after commit.

### Advanced — adds

- More than 10,000 child rows: the merge sets the losers to `Merging` (writes on them → `409 RECORD_MERGED`), and a job re-points in batches of 5,000 per transaction, recording progress; the final step soft-deletes the losers.
- Candidate detection: blocking keys (`NameKeyV2`, barcode, tax id, `NormalizePhone`) pair rows in one grouped query; pairs go to `MergeCandidates` unique on `(TenantId, LowId, HighId)` with `Dismissed` kept, so a dismissed pair never returns.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Survivor listed among losers, or a loser twice | `400 VALIDATION_FAILED`, `Details: [{ Field: "LoserIds", Code: "invalid" }]` |
| Attacker: tenant B merges its product with tenant A's product id | Locked load with `TenantId` misses it → `404 PRODUCT_NOT_FOUND`; nothing changes |
| Both products are linked to supplier S | Survivor keeps its `ProductSuppliers` row; the loser's row is dropped and recorded with its data for unmerge |
| C was merged into A last month; now A is merged into B | A and C both point to B (`MergedIntoId` collapsed); a link to C resolves to B in one hop |
| Two admins merge overlapping sets at the same moment | Locks taken in `Id` order: the second waits, then sees a loser already merged → `409 ALREADY_MERGED` |
| Someone adds an order with the loser while the merge runs | Order creation reads its products `FOR SHARE` (stock reservation already locks them): either the order commits first and the merge re-points its lines, or it waits, sees the merged product and gets `409 RECORD_MERGED` |
| New table `ProductWarranties` with a foreign key to `Products`, not in the registry | CI test fails; the merge would otherwise fail on the foreign key or leave rows on a dead record |
| Unmerge 10 days later after 30 new orders on the survivor | Only the rows in `MergeRePoints` move back; the 30 new orders stay on the survivor |
| Data at 100×: a supplier with 300,000 purchase lines | Advanced path: losers marked `Merging`, 60 batches of 5,000 through the `("TenantId", "SupplierId")` index; each batch short; progress visible |
| Twice / parallel: the merge request retried after a timeout | Idempotency key on the request (`backend/reliability/idempotency.md`); without one, the retry gets `409 ALREADY_MERGED`, never a second merge |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TRef = { Table: string; Column: string; UniqueWith?: string[] }
export const ProductRefs: TRef[] = [
  { Table: "OrderLines", Column: "ProductId" },
  { Table: "PurchaseLines", Column: "ProductId" },
  { Table: "ProductSuppliers", Column: "ProductId", UniqueWith: ["SupplierId"] },
]

export async function MergeProducts(TenantId: string, ActorId: string, SurvivorId: string, LoserIds: string[]) {
  return db.transaction(async (Tx) => {
    const Ids = [SurvivorId, ...LoserIds].sort()
    const Rows = await Tx.select({ Id: Products.Id, MergedIntoId: Products.MergedIntoId, IsDeleted: Products.IsDeleted }).from(Products)
      .where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, Ids))).orderBy(Products.Id).for("update")
    const ById = new Map(Rows.map((R) => [R.Id, R]))
    if (Ids.some((Id) => !ById.has(Id)) || ById.get(SurvivorId)!.IsDeleted) throw new AppError("PRODUCT_NOT_FOUND", 404)
    const Merged = LoserIds.find((Id) => ById.get(Id)!.MergedIntoId)
    if (Merged) throw new AppError("ALREADY_MERGED", 409, { Id: Merged, MergedIntoId: ById.get(Merged)!.MergedIntoId })
    const [Merge] = await Tx.insert(Merges).values({ TenantId, EntityType: "Product", SurvivorId, LoserIds, ActorId }).returning({ Id: Merges.Id })
    for (const Loser of LoserIds) for (const Ref of ProductRefs) {
      const T = sql.identifier(Ref.Table), C = sql.identifier(Ref.Column)
      const Clash = Ref.UniqueWith?.length
        ? sql`AND NOT EXISTS (SELECT 1 FROM ${T} AS S WHERE S."TenantId" = ${TenantId} AND S.${C} = ${SurvivorId} AND ${sql.join(Ref.UniqueWith.map((K) => sql`S.${sql.identifier(K)} = X.${sql.identifier(K)}`), sql` AND `)})`
        : sql``
      await Tx.execute(sql`WITH U AS (UPDATE ${T} AS X SET ${C} = ${SurvivorId} WHERE X."TenantId" = ${TenantId} AND X.${C} = ${Loser} ${Clash} RETURNING X."Id")
        INSERT INTO "MergeRePoints" ("MergeId", "TableName", "RowId", "Action") SELECT ${Merge.Id}::uuid, ${Ref.Table}::text, "Id", 'Moved' FROM U`)
      if (Ref.UniqueWith?.length) await Tx.execute(sql`WITH D AS (DELETE FROM ${T} AS X WHERE X."TenantId" = ${TenantId} AND X.${C} = ${Loser} RETURNING X."Id", to_jsonb(X) AS "Before")
        INSERT INTO "MergeRePoints" ("MergeId", "TableName", "RowId", "Action", "Before") SELECT ${Merge.Id}::uuid, ${Ref.Table}::text, "Id", 'Dropped', "Before" FROM D`)
    }
    await Tx.update(Products).set({ MergedIntoId: SurvivorId }).where(and(eq(Products.TenantId, TenantId), inArray(Products.MergedIntoId, LoserIds)))
    await Tx.update(Products).set({ MergedIntoId: SurvivorId, IsDeleted: true, DeletedAt: new Date(), DeletedBy: ActorId }).where(and(eq(Products.TenantId, TenantId), inArray(Products.Id, LoserIds)))
    await WriteAudit(Tx, { TenantId, ActorId, Action: "Product.Merged", EntityType: "Product", EntityId: SurvivorId, Changes: { LoserIds: [null, LoserIds] } })
    await Enqueue(Tx, TenantId, "RecordMerged", { EntityType: "Product", SurvivorId, LoserIds })
    return { MergeId: Merge.Id }
  })
}
```

```ts
test("every foreign key to Products is in ProductRefs", async () => {
  const Fks = await db.execute<{ Table: string; Column: string }>(sql`
    SELECT C.conrelid::regclass::text AS "Table", A.attname AS "Column" FROM pg_constraint C
    JOIN pg_attribute A ON A.attrelid = C.conrelid AND A.attnum = ANY (C.conkey)
    WHERE C.contype = 'f' AND C.confrelid = '"Products"'::regclass AND A.attname <> 'TenantId'`)
  const Known = new Set([...ProductRefs.map((R) => `${R.Table}.${R.Column}`), "Products.MergedIntoId"])
  expect(Fks.map((F) => `${F.Table.replaceAll('"', "")}.${F.Column}`).filter((K) => !Known.has(K))).toEqual([])
})
```

`ProductRefs` is a code constant, so `sql.identifier` only ever receives names from it; ids are bound parameters. The route validates `LoserIds` (`z.array(z.string().uuid()).min(1).max(20)`, distinct, not containing the survivor). Losers are processed one at a time so two losers linked to the same supplier cannot both move onto the survivor and break the unique key. Survivor field picks are applied with the survivor's `Version` before the re-points (left out here). Every referencing table has an `Id` column and an index on `("TenantId", <Column>)`.

Other stacks: the same registry and SQL from Prisma `$executeRaw` or Laravel `DB::statement`; Rails has no built-in merge.

## Verify

- [ ] `[M]` The registry test passes; adding a foreign key to `Products` without a registry entry fails CI.
- [ ] `[M]` After a merge, no row in any registered table points at a loser id.
- [ ] `[S]` Two products sharing a supplier merge without a unique violation; unmerge restores both links.
- [ ] `[S]` Parallel overlapping merges: one succeeds, the other `409 ALREADY_MERGED`.
- [ ] `[A]` A dismissed candidate pair is not suggested again after the nightly scan.

## Pitfalls

- **Hand-written list of tables to update** → a new child table keeps pointing at the dead record → registry plus the `pg_constraint` test.
- **Re-pointing link rows in one statement for all losers** → unique violation aborts the merge → one loser at a time with `NOT EXISTS`.
- **Hard-deleting the loser** → old links, exports and integrations break → soft-delete with `MergedIntoId`.
- **Summing balances or stock numbers into the survivor** → books no longer reconcile → move the rows, or ledger transfers.

## Related

`domains/crm/contacts-dedup.md` · `backend/data/unique-business-keys.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `domains/inventory/stock-ledger.md` · `architecture/events-side-effects.md` · `backend/reliability/idempotency.md`
