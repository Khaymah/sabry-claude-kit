# "What changed since" endpoints

- **Situation:** an ERP or accounting system pulls "orders changed since last sync", a mobile app refreshes its cached catalogue, a warehouse loads yesterday's changes, `GET /changes?Since=`, "the integration missed some orders", "deleted products still show in the partner's system".
- **Skip when:** the app also writes offline and pushes a mutation queue: `mobile/offline-sync.md` owns the push side and its pull uses the cursor below. Full reloads of a few hundred rows are cheaper than a feed. Bulk analytics copies belong to `backend/reporting/read-replicas-warehouse.md`.
- **Decision:** a change feed pages by an opaque cursor over `("TxId", "ChangeSeq")`, both stamped by a trigger on every insert, update and soft delete (`TxId` = writing transaction id, `ChangeSeq` = global sequence), and returns only rows whose `TxId` is below the current snapshot's `xmin`, so a transaction that commits late can never fall behind the cursor; deletes and rows that left the caller's scope come back as id-only tombstones; a cursor older than the tombstone retention gets `410 RESYNC_REQUIRED`; a first sync is the same endpoint from an empty cursor. Never `UpdatedAt > :since`. Page sizes and codes are defaults when the project has none; the tenant filter, the snapshot guard and tombstones are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One integration or one cached list: stamped columns, guarded cursor, soft-delete tombstones |
| Standard | Several consumers, scoped keys, hard purges: tombstone table, retention and `410`, a doorbell instead of tight polling |
| Advanced | Millions of changes a day or a warehouse: logical replication or CDC instead of polling |

## Rules

### Minimum — always, never cut

- Never filter by `UpdatedAt > :since`: equal timestamps, clock skew and transactions that commit after a later one already did all lose rows.
- Every synced table has `ChangeSeq bigint` and `TxId bigint`, set by one `BEFORE INSERT OR UPDATE` trigger (`nextval` and `pg_current_xact_id()`), and an index `("TenantId", "TxId", "ChangeSeq")`.
- The pull reads `("TxId", "ChangeSeq") > (cursor)` and `"TxId" < pg_snapshot_xmin(pg_current_snapshot())`, ordered by `"TxId", "ChangeSeq"`. Every transaction that could still commit has an id at or above `xmin`, so nothing can land behind the cursor. A cursor on `ChangeSeq` alone with the `xmin` filter still skips rows: an older transaction can take a lower `ChangeSeq` and commit after a younger one with a higher `ChangeSeq` was returned.
- Deletes are soft (`backend/data/soft-delete.md`) and appear in the feed as `{ Id, IsDeleted: true }` with no other fields.
- Tenant and scope come from the session or API key; the feed query filters by them like any list.
- `Limit` 1–500 (default 200); the response is `{ Items, NextCursor, HasMore }`; the client loops until `HasMore` is false and stores `NextCursor` only after it has saved the page.
- The cursor is base64url JSON `{ V, T, S, At }`, parsed with a schema; anything else is `400 INVALID_CURSOR`. It carries positions, never a tenant id.
- Each item has the same response schema as the resource's own read endpoint; the feed never exposes columns the read endpoint hides.

### Standard — adds

- Hard deletes (retention purges, GDPR erasure) write a `Tombstones(TenantId, Entity, EntityId, TxId, ChangeSeq, DeletedAt)` row by trigger, merged into the feed; tombstones are kept 30 days (or the owner's window) and a cursor whose `At` is older gets `410 RESYNC_REQUIRED`.
- A row that leaves the caller's scope (moved to a branch the key cannot see) is returned to that caller as an id-only tombstone; its fields never are.
- `idle_in_transaction_session_timeout` and `statement_timeout` are set: one open transaction holds `xmin` back and pauses every feed; alert when the oldest transaction passes 5 minutes.
- Consumers poll at most once a minute; when they need less latency, an outgoing webhook or SSE hint says "changes waiting" and they pull (`backend/reliability/webhooks-outgoing.md`, `backend/api/realtime-sse.md`).
- An initial load of millions of rows runs as a large export (`backend/reporting/large-exports.md`) that records the cursor at its start; the consumer then pulls deltas from that cursor.

### Advanced — adds

- Above tens of millions of changes a day, or for a warehouse, use logical replication or a CDC tool from the primary instead of polling (`backend/reporting/read-replicas-warehouse.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Transaction A takes `ChangeSeq` 10, transaction B (older id) takes 11 and commits, the feed is read, then A commits | A's id is ≥ `xmin` while it runs, so the first pull stops before it; the next pull returns A's row. Nothing is skipped |
| A row updated 50 times between two pulls | Returned once, with its latest state and stamps |
| A row created and deleted between two pulls | Returned as `{ Id, IsDeleted: true }`; the consumer ignores an id it never had |
| Cursor from 45 days ago, retention 30 | `410 RESYNC_REQUIRED`; the consumer reloads from an empty cursor |
| Consumer polls every minute, tenant has no changes for 40 days | Each empty page returns the same position with a fresh `At`; never `410` |
| Malformed or hand-edited cursor (`"abc"`, `T` = `1e30`) | `400 INVALID_CURSOR`; values are validated integers within `bigint` range |
| Attacker: tenant A's key with `?TenantId=B` or a cursor taken from tenant B | Tenant comes from the key; the cursor is only a position, so the result is tenant A's rows |
| A migration updates 200,000 rows in one transaction | All share one `TxId`; the consumer pages through them by `ChangeSeq` within that `TxId`, 500 at a time |
| A session left `idle in transaction` for an hour | Feeds return nothing new while `xmin` is held; the timeout kills the session and alerts fire; no row is lost |
| Old rows from before the columns existed | Backfilled in batches in `Id` order (which stamps them); consumers start with a full sync |
| Data at 100×: 20M orders, 300 consumers polling every minute | Each poll is one index range scan on `("TenantId", "TxId", "ChangeSeq")` with `LIMIT 501`; an empty poll is one index probe |
| Twice / parallel: a consumer runs two pulls with the same cursor | Both get the same page; the consumer upserts by `Id` and ignores an item whose `ChangeSeq` is not newer than what it stored |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE SEQUENCE "ChangeSeq";
CREATE FUNCTION "StampChange"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."ChangeSeq" := nextval('"ChangeSeq"');
  NEW."TxId" := pg_current_xact_id()::text::bigint;
  RETURN NEW;
END $$;
CREATE TRIGGER "OrdersStampChange" BEFORE INSERT OR UPDATE ON "Orders" FOR EACH ROW EXECUTE FUNCTION "StampChange"();
CREATE INDEX CONCURRENTLY "IdxOrdersChanges" ON "Orders" ("TenantId", "TxId", "ChangeSeq");
```

The index is built by its own script outside `drizzle-kit migrate` (which runs pending files in one transaction, where `CONCURRENTLY` fails), and `pg_index.indisvalid` is checked afterwards: an invalid index is dropped and rebuilt.

```ts
const CursorSchema = z.object({ V: z.literal(1), T: z.string().regex(/^\d{1,18}$/), S: z.string().regex(/^\d{1,18}$/), At: z.number().int() })
const RetentionMs = 30 * 86_400_000

function ParseCursor(Raw: string | undefined) {
  if (!Raw) return { T: "0", S: "0" }
  let Parsed: unknown
  try { Parsed = JSON.parse(Buffer.from(Raw.slice(0, 200), "base64url").toString()) } catch { throw new AppError("INVALID_CURSOR", 400) }
  const C = CursorSchema.safeParse(Parsed)
  if (!C.success) throw new AppError("INVALID_CURSOR", 400)
  if (Date.now() - C.data.At > RetentionMs) throw new AppError("RESYNC_REQUIRED", 410)
  return C.data
}

export async function OrderChanges(TenantId: string, RawCursor: string | undefined, Limit: number) {
  const Cur = ParseCursor(RawCursor)
  const Rows = await db.select({ ...PublicOrderColumns, TxId: Orders.TxId, ChangeSeq: Orders.ChangeSeq, IsDeleted: Orders.IsDeleted })
    .from(Orders)
    .where(and(
      eq(Orders.TenantId, TenantId),
      sql`(${Orders.TxId}, ${Orders.ChangeSeq}) > (${Cur.T}::bigint, ${Cur.S}::bigint)`,
      sql`${Orders.TxId} < pg_snapshot_xmin(pg_current_snapshot())::text::bigint`))
    .orderBy(asc(Orders.TxId), asc(Orders.ChangeSeq))
    .limit(Limit + 1)
  const Page = Rows.slice(0, Limit)
  const Last = Page.at(-1)
  const Position = Last ? { T: String(Last.TxId), S: String(Last.ChangeSeq) } : { T: Cur.T, S: Cur.S }
  const NextCursor = Buffer.from(JSON.stringify({ V: 1, ...Position, At: Date.now() })).toString("base64url")
  return {
    Items: Page.map(({ TxId, ChangeSeq, ...R }) => (R.IsDeleted ? { Id: R.Id, IsDeleted: true, ChangeSeq: String(ChangeSeq) } : { ...R, ChangeSeq: String(ChangeSeq) })),
    NextCursor,
    HasMore: Rows.length > Limit,
  }
}
```

`TxId` and `ChangeSeq` are `bigint` columns in `mode: "bigint"`, sent as strings. `At` is refreshed on every page, empty ones included (same position, new `At`), so a consumer polling a quiet tenant never reaches the retention limit; tombstones are purged one day after the retention window, which covers a transaction still open at the last poll. The trigger is shared by every synced table.

Other stacks: Laravel or Prisma use the same trigger and a raw query for the row comparison; Debezium replaces polling at the Advanced level.

## Verify

- [ ] `[M]` `grep -rn "UpdatedAt >" ` finds no sync query.
- [ ] `[M]` Test with two connections: open transaction A (stamps first), commit B, pull, commit A, pull again; A's row arrives in the second pull.
- [ ] `[M]` A soft-deleted order appears in the feed as `{ Id, IsDeleted: true }` only.
- [ ] `[S]` A cursor older than 30 days returns 410; a tampered cursor returns 400.
- [ ] `[S]` `EXPLAIN` of a pull uses `IdxOrdersChanges` with no sort node.

## Pitfalls

- **`WHERE "UpdatedAt" > $LastSync`** → rows committed late or in the same millisecond are lost forever → stamped cursor with the snapshot guard.
- **Cursor on `ChangeSeq` only** → a younger transaction's higher sequence passes an older one still running → order and compare by `("TxId", "ChangeSeq")`.
- **Hard delete without a tombstone** → the partner keeps selling a deleted product → soft delete or a tombstone row.

## Related

`mobile/offline-sync.md` · `backend/api/pagination.md` · `backend/data/soft-delete.md` · `backend/data/data-retention.md` · `backend/reliability/webhooks-outgoing.md` · `backend/auth/api-keys.md`
