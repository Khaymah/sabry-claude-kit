# Trees and hierarchies

- **Situation:** categories and sub-categories, an org chart (manager → employees), departments, chart of accounts, locations (governorate → city → area), folders; "move this category under another", "show everything under X", "it went into an infinite loop", "count products in a category including its children".
- **Skip when:** the hierarchy is fixed at two levels with no moves (a `CategoryId` and a `SubCategoryId` column are simpler), or access by branch only (`backend/auth/scoped-access.md` uses the same path idea for scopes).
- **Decision:** every node stores `ParentId` and a materialised `Path` of ancestor ids (`/12/57/301/`) maintained by the server in the same transaction; subtree reads are one indexed prefix match, cycles are refused by checking the new parent's path, depth is capped, and moves rewrite the subtree's paths in one statement while the tree is locked per tenant. Limits and codes are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, the cycle check and the lock are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small trees (< 1,000 nodes), rare moves: `ParentId` plus a recursive CTE with a depth cap is enough |
| Standard | Catalogues, org charts and folders that users reorganise; subtree counts and filters |
| Advanced | Very large or very hot trees, history of the structure ("who reported to whom last year") |

## Rules

### Minimum — always, never cut

- Every node carries `TenantId`; a parent must exist in the same tenant (checked in the same statement), never trusted from the body alone.
- A node cannot be its own parent or the parent of any of its ancestors: before setting `ParentId = P`, check that `P`'s path does not contain the node's id → `409 TREE_CYCLE`.
- Depth is capped (default 6 for categories, 15 for org charts and folders) → `400 TREE_TOO_DEEP`, checked on create and on move including the moved subtree's own depth.
- Recursive queries (`WITH RECURSIVE`) always carry a depth limit and the tenant filter, so bad data cannot loop forever.
- Deleting a node with children → `409 HAS_CHILDREN` by default; the owner may choose "move children to the parent" instead, done in the same transaction. Nodes referenced by records (products in a category) follow `backend/data/soft-delete.md`.

### Standard — adds

- `Path text NOT NULL` (`/RootId/…/OwnId/`) with a `text_pattern_ops` btree index on `("TenantId", "Path")`; subtree = `"Path" LIKE $prefix || '%'`; ancestors = the ids in the path, fetched in one query; `Depth` stored for display and the cap.
- Structure changes (create, move, delete) take a per-tenant, per-tree advisory lock (`pg_advisory_xact_lock(hashtext('Categories:' || TenantId))`): two moves at once can otherwise create a cycle that neither check sees.
- A move rewrites the subtree in one `UPDATE … SET "Path" = $newPrefix || substr("Path", length($oldPrefix) + 1)` and adjusts `Depth` by the difference.
- Sibling order is an integer `SortOrder` with gaps (1000, 2000); a reorder updates only the moved node unless the gap is exhausted, then renumbers the siblings.
- "Products in category X including sub-categories" joins on the path prefix, never loads the tree into JS and loops.
- Tree reads for menus return the whole tree once (cached per tenant and locale, invalidated on structure change), built into nested JSON in one pass by `ParentId` (`backend/reliability/caching.md`).
- Moves and deletes write an audit entry with old and new parent (`backend/data/audit-log.md`).

### Advanced — adds

- Closure table `(AncestorId, DescendantId, Depth)` when queries need "all ancestors of many nodes" at scale.
- Effective-dated hierarchy (org chart with `ValidFrom`/`ValidTo`) when reports must show the structure at a past date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Move category 5 under its own grandchild 31 | `409 TREE_CYCLE`; nothing changes |
| `ParentId` = the node's own id | `409 TREE_CYCLE` |
| User A moves X under Y while user B moves Y under X | The tenant tree lock serialises them; the second sees the first's new path and gets `409 TREE_CYCLE` |
| Move a node whose deepest descendant is 3 levels below it under a node at depth 4 (root = 0), cap 6 | `400 TREE_TOO_DEEP { Max: 6, Resulting: 8 }` |
| Parent id of another tenant in the body | `404 PARENT_NOT_FOUND`, same as a missing id |
| Delete a category that has children | `409 HAS_CHILDREN { Count }`, unless the owner's rule moves the children up |
| Old rows with a cycle or a missing parent (imported data) | A check query finds them (recursive with depth cap, or path inconsistent with `ParentId`); fixed by a reviewed migration before the path column becomes `NOT NULL` |
| Employee who is their own manager's manager in an imported org chart | Rejected at import as a row error (`backend/files/idempotent-imports.md`) |
| Approval routed "to the manager" when the user has none (CEO) | The org-chart lookup returns null; the approval policy escalates to the role above (`backend/workflows/approvals.md`) |
| Data at 100×: 200k categories, move a subtree of 50k nodes | One `UPDATE` on the prefix-indexed path within the statement timeout; menu cache invalidated once |
| Twice / parallel: the same move submitted twice | The second finds the node already under the target: `200` with no change and no second audit entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MoveNode(TenantId: string, ActorId: string, NodeId: string, NewParentId: string | null) {
  const Moved = await Db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${"Categories:" + TenantId}))`)
    const [Node] = await Tx.select().from(Categories).where(and(eq(Categories.Id, NodeId), eq(Categories.TenantId, TenantId)))
    if (!Node) throw new AppError("NODE_NOT_FOUND", 404)
    if (Node.ParentId === NewParentId) return Node
    const Parent = NewParentId
      ? (await Tx.select().from(Categories).where(and(eq(Categories.Id, NewParentId), eq(Categories.TenantId, TenantId))))[0]
      : null
    if (NewParentId && !Parent) throw new AppError("PARENT_NOT_FOUND", 404)
    if (Parent && Parent.Path.startsWith(Node.Path)) throw new AppError("TREE_CYCLE", 409)
    const [{ MaxDepth }] = await Tx.execute<{ MaxDepth: number }>(sql`
      SELECT max("Depth") AS "MaxDepth" FROM "Categories" WHERE "TenantId" = ${TenantId} AND "Path" LIKE ${Node.Path + "%"}`)
    const NewDepth = (Parent?.Depth ?? -1) + 1
    const Resulting = MaxDepth - Node.Depth + NewDepth
    if (Resulting > MAX_DEPTH) throw new AppError("TREE_TOO_DEEP", 400, { Max: MAX_DEPTH, Resulting })
    const NewPath = `${Parent?.Path ?? "/"}${Node.Id}/`
    await Tx.execute(sql`
      UPDATE "Categories" SET
        "Path" = ${NewPath} || substr("Path", ${Node.Path.length + 1}),
        "Depth" = "Depth" + ${NewDepth - Node.Depth},
        "ParentId" = CASE WHEN "Id" = ${NodeId} THEN ${NewParentId} ELSE "ParentId" END
      WHERE "TenantId" = ${TenantId} AND "Path" LIKE ${Node.Path + "%"}`)
    await WriteAudit(Tx, { TenantId, ActorId, Action: "Category.Moved", EntityType: "Category", EntityId: NodeId, Changes: { ParentId: [Node.ParentId, NewParentId] } })
    return { ...Node, ParentId: NewParentId, Path: NewPath }
  })
  await InvalidateTreeCache(TenantId)
  return Moved
}
```

The cache is invalidated after commit: inside the transaction a reader could re-cache the old tree before the move is visible, and the transaction would wait on Redis. `Parent.Path.startsWith(Node.Path)` is the cycle check: the target is the node itself or inside its subtree. Ids in the path are the project's ids; `%` and `_` cannot appear in them, so the `LIKE` prefix is safe. Index: `CREATE INDEX ON "Categories" ("TenantId", "Path" text_pattern_ops)`.

Other stacks: Postgres `ltree` with a GiST index works the same way when ids are integers; `django-treebeard` (materialised path) or Laravel `nestedset` where the project already uses them.

## Verify

- [ ] `[M]` Moving a node under its descendant or itself returns 409 and changes nothing.
- [ ] `[M]` A recursive query over a deliberately corrupted cycle stops at the depth cap.
- [ ] `[S]` Two concurrent crossing moves end with one success and one `TREE_CYCLE`.
- [ ] `[S]` After a move, every descendant's `Path` starts with the new parent's path and `Depth` is consistent.
- [ ] `[S]` "Products under X" includes products of every descendant in one query.

## Pitfalls

- **Recursive loops in JS (`GetChildren` per node)** → N+1 queries and infinite loops on bad data → path prefix or capped CTE.
- **Cycle check without a lock** → two crossing moves create a cycle → per-tenant tree lock.
- **Path updated in a later request or job** → subtree reads wrong in between → same transaction as the move.
- **No depth cap** → menus and reports that never end → cap on create and move.

## Related

`backend/auth/scoped-access.md` · `backend/data/concurrency.md` · `backend/data/soft-delete.md` · `backend/reliability/caching.md` · `backend/workflows/approvals.md` · `backend/data/audit-log.md`
