# Manual ordering (drag and drop)

- **Situation:** drag-and-drop reordering of menu items, kanban cards, playlist items, form questions, product images, checklist steps or homepage sections; "the order jumps back after refresh", two people reordering the same list, moving a card to another column, "reordering is slow on a long list".
- **Skip when:** the order comes from data (date, name, price): sort in the query. Sibling order inside a tree: `backend/data/hierarchies-trees.md` (same `SortOrder` rule, plus subtree moves). Ranking by score: a computed sort.
- **Decision:** each ordered row has an integer `SortOrder` with gaps (steps of 1,024) within its scope (the list it belongs to); the client sends a relative move ("put X after Y in list L", `AfterId` or null for the top), never an index or a full array; the server takes the midpoint between the neighbours under a lock on the list row, renumbers the whole list in one statement when the gap is used up, and every read orders by `SortOrder, Id`. Step size, caps and codes are defaults when the project has none; the tenant filter and the list lock are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Short lists (under ~200 items) reordered by one admin |
| Standard | Several users on the same board, moves across lists, filtered views |
| Advanced | Offline or real-time collaborative clients that create positions without the server |

## Rules

### Minimum — always, never cut

- Column `SortOrder integer NOT NULL`; index `(TenantId, ListId, SortOrder, Id)`. Every read: `ORDER BY "SortOrder", "Id"`, so equal values still give a stable order.
- The move request carries ids only: `POST /cards/{CardId}/move` with `{ ListId, AfterId | null }` (validated as uuids at the edge, `400 VALIDATION_FAILED` otherwise). A posted position number or a full ordering array is not accepted for lists that can be long.
- The moved item, the target list and `AfterId` are loaded with `TenantId`; `AfterId` must be in the target list and not deleted. Any of them missing → `404` for that entity (`CARD_NOT_FOUND`, `LIST_NOT_FOUND`).
- New items go to the end: `max(SortOrder) + 1024` read under the same list lock.
- Moves on one list lock the list row (`SELECT … FROM "Lists" … FOR UPDATE`) before reading neighbours, so two moves cannot compute the same midpoint from stale neighbours.

### Standard — adds

- Midpoint: `floor((Prev + Next) / 2)` with `Prev` = `AfterId`'s value (or `Next - 2048` at the top) and `Next` = the first item after it (or `Prev + 2048` at the end). When `Next - Prev < 2`, renumber the list first with one `UPDATE … FROM (SELECT "Id", row_number() OVER (ORDER BY "SortOrder", "Id") * 1024 …)`, then compute again.
- A move to another list locks both list rows in `Id` order (no deadlock between two opposite moves), updates `ListId` and `SortOrder` in one statement, and adjusts list counters if any (`backend/data/denormalised-counters.md`).
- In a filtered view (only my cards, only one label), "after Y" refers to Y's real position; the item lands right after Y in the full list, which is what users expect when the filter is cleared.
- Each list's `Version` (or `UpdatedAt`) is returned with reads; a client that sees a newer version after its move re-fetches the list. Moves are pushed to other viewers through `backend/api/realtime-sse.md`.
- A bulk "reorder all" endpoint exists only for short lists (≤ 500 items): the body must be exactly the current set of ids (a permutation), else `409 STALE_ORDER` with the current ids.
- Caps: 5,000 items per list; past it, `409 LIST_FULL`.

### Advanced — adds

- Offline or multi-writer clients use fractional string keys (fractional indexing between two keys, client-generated) in a `text` column compared with `COLLATE "C"`; the server validates the key format (`^[0-9A-Za-z]{1,64}$`) and order, and rebalances keys that grow past 64 characters.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Move X after Y where Y = 2048 and the next item = 2049 | No gap: the list is renumbered (1024, 2048, …) in one statement, then X gets the midpoint |
| Move X to the top (`AfterId: null`) | `SortOrder` = first item's value − 1,024 (negative values are fine); the list is renumbered when a value would pass −2,000,000,000 |
| Move X after itself | No-op, `200` |
| `AfterId` from a different list, or soft-deleted | `404 CARD_NOT_FOUND`; nothing moves |
| Attacker: tenant B moves its card after tenant A's `AfterId` | Neighbour loaded with `TenantId` → `404 CARD_NOT_FOUND` |
| Client sends `SortOrder: -2147483648` or a 10,000-element order array | Not accepted by the schema: `400 VALIDATION_FAILED` |
| Bulk reorder with a stale id set (someone added a card meanwhile) | `409 STALE_ORDER` with the current ids; the client merges and retries |
| Card moved from list A to B while another user moves a card from B to A | Both lock A and B in `Id` order; one waits; both moves apply; no deadlock |
| Data at 100×: 5,000 cards in one list, renumber needed | One `UPDATE … FROM (row_number())` over 5,000 rows, a few ms, under the list lock; typical moves update one row |
| Twice / parallel: two users drop different cards after the same card at once | The list lock serialises them; the second reads the first's new position and takes the next midpoint; both end up after Y in commit order |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Step = 1024
const Limit = 2_000_000_000

export async function MoveCard(TenantId: string, CardId: string, ToListId: string, AfterId: string | null) {
  if (AfterId === CardId) return
  return db.transaction(async (Tx) => {
    const [Card] = await Tx.select({ ListId: Cards.ListId }).from(Cards)
      .where(and(eq(Cards.TenantId, TenantId), eq(Cards.Id, CardId), NotDeleted(Cards)))
    if (!Card) throw new AppError("CARD_NOT_FOUND", 404)
    const ListIds = [...new Set([Card.ListId, ToListId])].sort()
    const Locked = await Tx.select({ Id: Lists.Id }).from(Lists)
      .where(and(eq(Lists.TenantId, TenantId), inArray(Lists.Id, ListIds), NotDeleted(Lists))).orderBy(Lists.Id).for("update")
    if (Locked.length !== ListIds.length) throw new AppError("LIST_NOT_FOUND", 404)
    const [Still] = await Tx.select({ ListId: Cards.ListId }).from(Cards).where(and(eq(Cards.TenantId, TenantId), eq(Cards.Id, CardId)))
    if (!Still || !ListIds.includes(Still.ListId)) throw new AppError("EDIT_CONFLICT", 409)
    let Pos = await Neighbours(Tx, TenantId, ToListId, CardId, AfterId)
    if (Pos === null) {
      await Renumber(Tx, TenantId, ToListId)
      Pos = await Neighbours(Tx, TenantId, ToListId, CardId, AfterId)
    }
    if (Pos === null) throw new Error("renumber left no gap")
    await Tx.update(Cards).set({ ListId: ToListId, SortOrder: Pos })
      .where(and(eq(Cards.TenantId, TenantId), eq(Cards.Id, CardId)))
  })
}

async function Neighbours(Tx: TTx, TenantId: string, ListId: string, CardId: string, AfterId: string | null) {
  const InList = and(eq(Cards.TenantId, TenantId), eq(Cards.ListId, ListId), NotDeleted(Cards), ne(Cards.Id, CardId))
  let Prev: number | null = null
  if (AfterId) {
    const [A] = await Tx.select({ SortOrder: Cards.SortOrder, Id: Cards.Id }).from(Cards).where(and(InList, eq(Cards.Id, AfterId)))
    if (!A) throw new AppError("CARD_NOT_FOUND", 404)
    Prev = A.SortOrder
  }
  const [N] = await Tx.select({ SortOrder: Cards.SortOrder }).from(Cards)
    .where(and(InList, Prev === null ? undefined : gt(Cards.SortOrder, Prev)))
    .orderBy(asc(Cards.SortOrder), asc(Cards.Id)).limit(1)
  if (Prev === null) return !N ? 0 : N.SortOrder - Step > -Limit ? N.SortOrder - Step : null
  if (!N) return Prev + Step < Limit ? Prev + Step : null
  return N.SortOrder - Prev >= 2 ? Math.floor((Prev + N.SortOrder) / 2) : null
}

const Renumber = (Tx: TTx, TenantId: string, ListId: string) => Tx.execute(sql`
  UPDATE "Cards" AS C SET "SortOrder" = R."Pos"
  FROM (SELECT "Id", (row_number() OVER (ORDER BY "SortOrder", "Id") * ${Step})::int AS "Pos"
        FROM "Cards" WHERE "TenantId" = ${TenantId} AND "ListId" = ${ListId} AND "IsDeleted" = false) AS R
  WHERE C."Id" = R."Id" AND C."TenantId" = ${TenantId}`)
```

Neighbours exclude the moved card, so moving within the same list works. The card is re-read after the list locks because a parallel move may have taken it to a third list (`409 EDIT_CONFLICT`, the client re-fetches); locking the card row first instead would deadlock against a renumber of its list. Ties in `SortOrder` (from a past bug or an import) are broken by `Id` and disappear at the next renumber. The 5,000-item cap times 1,024 keeps renumbered values far inside `integer`; repeated moves to the top or the end renumber once a value would pass ±2,000,000,000. Inserting a new card uses the same list lock and `coalesce(max("SortOrder"), 0) + 1024`.

Other stacks: the same SQL through Prisma `$transaction` with `SELECT … FOR UPDATE` via `$queryRaw`; Laravel `lockForUpdate()` on the list.

## Verify

- [ ] `[M]` Moving a card and refreshing shows the same order; another tenant's `AfterId` returns `404`.
- [ ] `[S]` 20 parallel drops after the same card: all 20 end up after it, no two with equal `SortOrder`.
- [ ] `[S]` Eleven moves into the same gap trigger exactly one renumber and keep the order.
- [ ] `[S]` Opposite cross-list moves in parallel finish without a deadlock error.
- [ ] `[A]` Fractional keys sort the same in Postgres (`COLLATE "C"`) and in the client.

## Pitfalls

- **Client sends its whole ordering array** → a stale tab overwrites a teammate's moves → relative move by ids.
- **Renumbering the list on every move** → writes grow with list size, contention on big boards → gaps, renumber only when exhausted.
- **Fractional strings sorted with the database's default collation** → order differs from the client's → `COLLATE "C"`.
- **Midpoint from neighbours read without a lock** → two items get the same position → lock the list row first.

## Related

`backend/data/hierarchies-trees.md` · `backend/data/concurrency.md` · `backend/api/realtime-sse.md` · `frontend/optimistic-ui.md` · `backend/data/denormalised-counters.md`
