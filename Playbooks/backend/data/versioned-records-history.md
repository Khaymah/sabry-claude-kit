# Versioned records and restore

- **Situation:** "show me the contract as it was when the client signed", "restore the previous version", version 1, 2, 3 of a quote, policy, price list, menu, article or form template; compare two versions; an invoice must keep pointing at the terms it was issued under; published vs draft.
- **Skip when:** the question is only "who changed which field when": `backend/data/audit-log.md`. Values that change on a future date (price from 1 March): `backend/data/effective-dating.md`. Unsaved drafts and autosave: `backend/workflows/drafts-autosave.md`.
- **Decision:** the live row carries `Version`; every meaningful save writes, in the same transaction, an immutable row to `<Entity>Versions` with the full snapshot (the record plus its child lines) keyed by `(TenantId, EntityId, VersionNo)`; documents that depend on a version store `(EntityId, VersionNo)`; restore writes a new version with the old content, and history is never edited or deleted except by the retention purge. Table names, caps and codes are defaults when the project has none; tenant filter, atomic version numbering and the immutability of referenced versions are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Users ask to see or restore earlier content of a few record types |
| Standard | Other documents reference a specific version (invoice → contract terms), compare view, publish flow |
| Advanced | Legal evidence of what was shown or signed (hash per version), large documents, many versions per day |

## Rules

### Minimum — always, never cut

- The version number comes from the live row's conditional update: `UPDATE … SET "Version" = "Version" + 1 WHERE "Id" = $1 AND "TenantId" = $2 AND "Version" = $3 RETURNING "Version"`; the same number goes into the versions row. Unique `(TenantId, EntityId, VersionNo)` makes a duplicate impossible.
- Live update and version insert are one transaction; a failed save leaves neither.
- The snapshot holds everything needed to show the version without today's data: child lines, names and prices as they were, the `SchemaVersion` of the snapshot shape.
- Versions rows are append-only: the app role has `INSERT` and `SELECT` only.
- Every history read and restore loads the live row with `TenantId` first; another tenant's entity id → `404`.

### Standard — adds

- A save whose content hash equals the latest version's (`ContentHash` over the canonical JSON) writes no new version and returns the current one.
- Autosave never creates versions; only an explicit save, publish or status change does.
- Restore = load version N, write it as the live content with a new `VersionNo` (N+k), `ChangeNote` "Restored from v N"; never delete later versions.
- Documents that rely on terms (invoice, order, signed contract) store `ContractId` and `ContractVersionNo`, with a composite foreign key to the versions table, so the referenced version can never disappear.
- Publish flow: the live row holds the draft; `PublishedVersionNo` points at the version customers see; publishing is a version write plus pointer move in one transaction.
- Compare is computed on read from two snapshots (field diff and line diff), not stored.
- The reader upgrades old snapshot shapes by `SchemaVersion`; snapshots are never rewritten to the new shape.
- History lists are keyset-paginated by `VersionNo DESC`, 20 per page, selecting `VersionNo`, `ChangedBy`, `ChangedAt`, `ChangeNote` only.

### Advanced — adds

- Each version stores `ContentHash`; signed or legally shown versions also store the hash given to the signer, so the evidence can be checked later.
- Large bodies (over ~100 KB) are stored once by hash in a `VersionBlobs` table, so 50 versions of a 2 MB contract with small edits do not take 100 MB when only metadata changed.
- Retention per record type from `SystemSettings`; versions referenced by documents are never purged; personal data inside snapshots is anonymised by the deletion job (`backend/data/data-retention.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two editors save version 4 at the same moment | The conditional update matches for one; the other gets `409 EDIT_CONFLICT` with `CurrentVersion: 5`; one version 5 exists |
| Save with no change (same content) | No new version; `200` with the current `VersionNo` |
| Restore version 2 while the record is at version 7 | Version 8 is created with version 2's content; versions 3–7 stay |
| Invoice issued under contract v3, contract later edited to v5 | The invoice shows v3's terms; deleting v3 is impossible (foreign key, append-only role) |
| Snapshot from before a field was added (`SchemaVersion: 1`) | The reader fills defaults for display; the stored snapshot is unchanged |
| Restore of a version whose product lines refer to deleted products | Restored as text lines with a warning listing them; restore never revives a deleted product silently |
| Attacker: tenant B requests `/contracts/:Id/versions/2` with tenant A's id | Live row lookup with `TenantId` fails → `404 CONTRACT_NOT_FOUND`; the versions table is never read by bare `EntityId` |
| Customer views the published menu while the owner edits the draft | Customers read `PublishedVersionNo`'s snapshot; draft edits are invisible until publish |
| Data at 100×: 2M contracts, 40M versions, history of one contract | Index `(TenantId, EntityId, VersionNo DESC)`; page of 20 by keyset; snapshot bodies loaded only for the version opened |
| Twice / parallel: the same save retried after a timeout | The latest version already has the same content hash: `200` with that `VersionNo`, no second version and no false `409` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ContractVersions = pgTable("ContractVersions", {
  TenantId: uuid("TenantId").notNull(),
  ContractId: uuid("ContractId").notNull(),
  VersionNo: integer("VersionNo").notNull(),
  Snapshot: jsonb("Snapshot").notNull(),
  ContentHash: text("ContentHash").notNull(),
  ChangedBy: uuid("ChangedBy").notNull(),
  ChangedAt: timestamp("ChangedAt", { withTimezone: true }).notNull().defaultNow(),
  ChangeNote: text("ChangeNote"),
}, (T) => [
  primaryKey({ columns: [T.TenantId, T.ContractId, T.VersionNo] }),
  foreignKey({ columns: [T.TenantId, T.ContractId], foreignColumns: [Contracts.TenantId, Contracts.Id] }),
])

const Canonical = (V: unknown): string => Array.isArray(V) ? `[${V.map(Canonical).join(",")}]`
  : V && typeof V === "object" ? `{${Object.keys(V).sort().map((K) => `${JSON.stringify(K)}:${Canonical((V as Record<string, unknown>)[K])}`).join(",")}}`
  : JSON.stringify(V)

export async function SaveContract(TenantId: string, ActorId: string, Id: string, ExpectedVersion: number, Content: TContractContent, Note?: string) {
  const Snapshot = JSON.parse(JSON.stringify({ SchemaVersion: 2, ...Content }))
  const Hash = new Bun.CryptoHasher("sha256").update(Canonical(Snapshot)).digest("hex")
  return db.transaction(async (Tx) => {
    const [Latest] = await Tx.select({ VersionNo: ContractVersions.VersionNo, ContentHash: ContractVersions.ContentHash }).from(ContractVersions)
      .where(and(eq(ContractVersions.TenantId, TenantId), eq(ContractVersions.ContractId, Id)))
      .orderBy(desc(ContractVersions.VersionNo)).limit(1)
    if (Latest?.ContentHash === Hash) return { VersionNo: Latest.VersionNo, Changed: false }
    const [Row] = await Tx.update(Contracts)
      .set({ ...Content, Version: sql`${Contracts.Version} + 1`, UpdatedAt: new Date() })
      .where(and(eq(Contracts.TenantId, TenantId), eq(Contracts.Id, Id), eq(Contracts.Version, ExpectedVersion), NotDeleted(Contracts)))
      .returning({ Version: Contracts.Version })
    if (!Row) {
      const [Exists] = await Tx.select({ Version: Contracts.Version }).from(Contracts).where(and(eq(Contracts.TenantId, TenantId), eq(Contracts.Id, Id), NotDeleted(Contracts)))
      if (!Exists) throw new AppError("CONTRACT_NOT_FOUND", 404)
      throw new AppError("EDIT_CONFLICT", 409, { CurrentVersion: Exists.Version })
    }
    await Tx.insert(ContractVersions).values({ TenantId, ContractId: Id, VersionNo: Row.Version, Snapshot, ContentHash: Hash, ChangedBy: ActorId, ChangeNote: Note?.slice(0, 500) })
    return { VersionNo: Row.Version, Changed: true }
  })
}
```

```sql
REVOKE UPDATE, DELETE ON "ContractVersions" FROM app_user;
```

The contract's creation writes version 1 the same way, so the latest version always equals the live `Version`. `TContractContent` (fields plus `Lines`) is validated by the route schema; amounts inside the snapshot are minor-unit strings (`backend/data/jsonb-columns.md`). `Canonical` sorts keys so the hash does not depend on property order; the `JSON.parse(JSON.stringify(…))` round trip first makes the snapshot exactly what `jsonb` stores (dates as ISO strings, `undefined` keys dropped), because `Canonical` alone would hash a `Date` as `{}` and treat a date-only edit as "no change". The retention purge runs as a separate role that may delete.

Other stacks: a Prisma `$transaction` with `updateMany` on `version` and a `create` on the versions model; Laravel inside `DB::transaction` with the same conditional update.

## Verify

- [ ] `[M]` 20 parallel saves with the same expected version produce exactly one new version and 19 `409`s.
- [ ] `[M]` `UPDATE "ContractVersions"` as the app role fails.
- [ ] `[S]` An invoice shows the contract terms of its stored version after the contract changes.
- [ ] `[S]` Restoring v2 creates a new version and leaves the history list complete.
- [ ] `[A]` Recomputing the hash of a stored snapshot equals its `ContentHash`.

## Pitfalls

- **Version number from `max(VersionNo) + 1`** → two saves both write v5 → number from the live row's conditional update.
- **Snapshot without child lines** → old versions show today's lines → snapshot the whole document.
- **Restore by deleting newer versions** → evidence lost → restore is a new version.
- **Using the audit diff log to rebuild old versions** → missing fields and secret masking break it → full snapshots.

## Related

`backend/data/audit-log.md` · `backend/data/concurrency.md` · `backend/data/effective-dating.md` · `backend/workflows/drafts-autosave.md` · `backend/data/data-retention.md` · `backend/data/jsonb-columns.md`
