# Polymorphic associations

- **Situation:** comments, attachments, notes, activities, tasks or reminders that can belong to an order, a customer, a ticket or an invoice; `EntityType` + `EntityId` columns; "the attachment points to a deleted record", "comments of another company's invoice were visible", loading the parent name for a mixed activity feed.
- **Skip when:** the child always belongs to one parent type: a normal foreign key. Tags: `backend/data/tags-labels.md`. Audit rows and embeddings already use `(EntityType, EntityId)` by design (`backend/data/audit-log.md`, `ai/semantic-search.md`).
- **Decision:** with up to about five parent types, the child table gets one nullable foreign key column per parent (`OrderId`, `CustomerId`, `TicketId`) with `CHECK (num_nonnulls(…) = 1)`, composite keys including `TenantId` and real `ON DELETE` rules; a generic `(EntityType, EntityId)` pair is kept only for append-only or derived data, with `EntityType` from a `CHECK` list and every access going through a loader that fetches the parent with the tenant filter and the caller's permission first. The column layout and codes are defaults when the project has none; the tenant filter and parent access check are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One child type (comments or attachments) on two or three parents |
| Standard | Several child types, mixed feeds, parent deletion and restore rules |
| Advanced | Many parent types added by modules or plugins, millions of children |

## Rules

### Minimum — always, never cut

- Never read or write a child by `(EntityType, EntityId)` from the request alone: load the parent with `TenantId` and the caller's scope (`backend/auth/scoped-access.md`); not found or not allowed → `404 <ENTITY>_NOT_FOUND`, then work with the child rows.
- `EntityType` (when present) is validated against an allowlist at the edge (`400 VALIDATION_FAILED`) and in the database (`CHECK ("EntityType" IN (…))`); it never names a table in SQL.
- Exclusive-arc layout: `CHECK (num_nonnulls("OrderId", "CustomerId", "TicketId") = 1)`; each column has a composite foreign key `(TenantId, OrderId) → Orders(TenantId, Id)` and a partial index `WHERE "OrderId" IS NOT NULL`.
- The child carries `TenantId` itself; every query on it filters by it, including deletes.
- The parent's delete rule is decided per child type: comments and notes cascade with a hard-deleted parent; attachments of a soft-deleted parent stay and are hidden with it; files are purged by the parent's purge job (`backend/data/data-retention.md`).

### Standard — adds

- Children of several parents in one screen (activity feed): read the page of children, group parent ids by type, load each type's parents with one `inArray` query (query count = number of types, not rows), join in memory with a `Map` (`quality/performance/n-plus-one-orm.md`).
- Parents the caller cannot see are dropped from the feed by those same loaders (scope filter in the SQL), and the page is filled by keyset over the children, so hidden rows never leak titles.
- Adding a parent type: a migration adds the column, its foreign key `NOT VALID` then `VALIDATE`, its partial index `CONCURRENTLY` (in the post-migrate script, `backend/data/migrations.md`), and replaces the `CHECK` (`NOT VALID`, then `VALIDATE`); existing rows already satisfy it.
- Generic `(EntityType, EntityId)` tables index `(TenantId, EntityType, EntityId, CreatedAt DESC)`; a cleanup job removes children whose parent was purged, in batches, since no foreign key does it.
- Moving a child to another parent (a note moved from a lead to the customer) is one `UPDATE` that clears one column and sets another, with both parents checked through the tenant and scope loaders.

### Advanced — adds

- More than ~5 parent types or types added by modules: a per-type child table (`OrderComments`, `TicketComments`) sharing one service, or a supertype table (`Commentables(Id, TenantId, Kind)`) that each parent references one-to-one, so children have a single real foreign key.
- Per-type permission checks are registered in one map (`EntityType → Loader`), and a test fails when an allowed `EntityType` has no loader.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Insert with both `OrderId` and `TicketId` set, or neither | Rejected by the `CHECK`: the service never builds it; a direct insert fails |
| `POST /comments` with `EntityType: "Users"` or `"Orders; DROP"` | `400 VALIDATION_FAILED`, `Details: [{ Field: "EntityType", Code: "invalid_value" }]` (Zod 4) |
| Attacker: tenant B lists comments with tenant A's `OrderId` | Parent loader with `TenantId` finds nothing → `404 ORDER_NOT_FOUND`; no comment query runs |
| Agent scoped to branch Giza opens comments on an Alexandria order | Scope filter in the parent loader → `404 ORDER_NOT_FOUND` |
| Order hard-deleted (draft never confirmed) | Its comments go by `ON DELETE CASCADE`; attachments' files enqueued for purge with `Enqueue` in the same transaction |
| Ticket soft-deleted, then restored | Comments and attachments stay; hidden while deleted (parent filter), visible again on restore |
| Generic `Activities` row whose parent was purged | The parent loader returns nothing, the feed drops it; the cleanup job deletes it in its next batch |
| Feed of 50 activities over orders, tickets and invoices | Four queries: activities page, then one per parent type with `inArray`; never 50 lookups |
| Data at 100×: 20M comments, one order's thread | Partial index `("TenantId", "OrderId", "CreatedAt") WHERE "OrderId" IS NOT NULL`; keyset page of 50; the other parent columns' indexes are not touched |
| Twice / parallel: comment added while the parent is being deleted | The insert's composite foreign key fails once the delete commits (`23503` → `404 ORDER_NOT_FOUND`), or the delete cascades the new comment; never an orphan |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Comments = pgTable("Comments", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  OrderId: uuid("OrderId"),
  TicketId: uuid("TicketId"),
  AuthorId: uuid("AuthorId").notNull(),
  Body: text("Body").notNull(),
}, (T) => [
  check("CommentsOneParent", sql`num_nonnulls(${T.OrderId}, ${T.TicketId}) = 1`),
  foreignKey({ columns: [T.TenantId, T.OrderId], foreignColumns: [Orders.TenantId, Orders.Id] }).onDelete("cascade"),
  foreignKey({ columns: [T.TenantId, T.TicketId], foreignColumns: [Tickets.TenantId, Tickets.Id] }).onDelete("cascade"),
  index("CommentsOrder").on(T.TenantId, T.OrderId, T.CreatedAt).where(sql`${T.OrderId} IS NOT NULL`),
  index("CommentsTicket").on(T.TenantId, T.TicketId, T.CreatedAt).where(sql`${T.TicketId} IS NOT NULL`),
])

const ParentLoaders = {
  Order: { Column: "OrderId", Load: (Ctx: TCtx, Id: string) => LoadOrderForUser(Ctx, Id) },
  Ticket: { Column: "TicketId", Load: (Ctx: TCtx, Id: string) => LoadTicketForUser(Ctx, Id) },
} as const

export const CommentInput = z.object({
  EntityType: z.enum(["Order", "Ticket"]),
  EntityId: z.string().uuid(),
  Body: z.string().trim().min(1).max(5000),
})

export async function AddComment(Ctx: TCtx, Input: z.infer<typeof CommentInput>) {
  const Parent = ParentLoaders[Input.EntityType]
  const NotFound = new AppError(`${Input.EntityType.toUpperCase()}_NOT_FOUND`, 404)
  if (!(await Parent.Load(Ctx, Input.EntityId))) throw NotFound
  const [Row] = await db.insert(Comments)
    .values({ TenantId: Ctx.TenantId, AuthorId: Ctx.UserId, Body: Input.Body, [Parent.Column]: Input.EntityId })
    .returning({ Id: Comments.Id })
    .catch((E) => { throw PgCode(E) === "23503" ? NotFound : E })
  return Row
}

export async function ParentTitles(Ctx: TCtx, Items: { OrderId: string | null; TicketId: string | null }[]) {
  const OrderIds = [...new Set(Items.flatMap((I) => I.OrderId ? [I.OrderId] : []))]
  const TicketIds = [...new Set(Items.flatMap((I) => I.TicketId ? [I.TicketId] : []))]
  const [O, T] = await Promise.all([
    OrderIds.length ? LoadOrdersForUser(Ctx, OrderIds) : [],
    TicketIds.length ? LoadTicketsForUser(Ctx, TicketIds) : [],
  ])
  return new Map<string, string>([...O.map((R) => [R.Id, R.Number] as const), ...T.map((R) => [R.Id, R.Subject] as const)])
}
```

`PgCode` is the SQLSTATE reader of `backend/data/advisory-locks.md`. `LoadOrderForUser` and `LoadOrdersForUser` are the same tenant and scope filtered loaders the order screens use; a comment whose parent is missing from the map is dropped from the response. The foreign-key error `23503` from a parent deleted between the check and the insert is mapped to the same `404`; Drizzle 0.44+ wraps driver errors, so the code is on `E.cause.code`, and the raw error (its message holds the SQL and parameters) is never returned.

Other stacks: Rails/Laravel "morph" relations are the generic pair; add the `CHECK` on the type column, the tenant column and the parent loader, or prefer explicit columns.

## Verify

- [ ] `[M]` A comment request with another tenant's parent id returns `404` and runs no query on `Comments` (query log).
- [ ] `[M]` Inserting a comment with two parents set fails at the database.
- [ ] `[S]` A feed of 50 mixed activities runs one query per parent type (query-count test with 1 and 50 rows).
- [ ] `[S]` Deleting a draft order removes its comments; soft-deleting a ticket hides them and restore shows them.
- [ ] `[A]` A test fails when an allowed `EntityType` has no registered loader.

## Pitfalls

- **`(EntityType, EntityId)` with no tenant column** → the tenant check needs a join per type, and gets skipped → `TenantId` on the child.
- **Checking only that the parent exists, not that the user may see it** → comments leak across branches → the screen's own loader.
- **`EntityType` used to build a table name** → SQL injection and arbitrary table reads → allowlist map to code.
- **One lookup per feed row** → N+1 → group by type, one `inArray` per type.

## Related

`backend/data/multi-tenancy.md` · `backend/auth/scoped-access.md` · `security/idor-object-access.md` · `backend/data/soft-delete.md` · `backend/workflows/comments-mentions.md` · `quality/performance/n-plus-one-orm.md`
