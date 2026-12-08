# Ids inside requests (IDOR beyond the main query)

- **Situation:** a request carries ids other than the record in the URL: `AssigneeId`, `CategoryId`, `CustomerId`, `FileId`, `ParentId`, arrays of `TagIds`, ids in query strings, export or job ids, WebSocket channel names, "a user attached another company's file to their order", a pentest finding about IDOR.
- **Skip when:** the endpoint takes no ids at all. Ownership of the main record in the URL, 404 vs 403 and role checks: `backend/auth/rbac.md`; the tenant column itself: `backend/data/multi-tenancy.md`.
- **Decision:** every id a client sends, wherever it sits, is resolved through the caller's tenant and scope before it is used, and a composite foreign key `(TenantId, RefId)` makes a cross-tenant link impossible in the database too; an id that does not resolve is `404`, exactly like a missing record. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app with more than one user: resolve every referenced id with the owner or tenant filter |
| Standard | Several tenants or branches: composite foreign keys, one resolve helper, a cross-tenant test per endpoint |
| Advanced | Regulated data or a public API: RLS as a second line, probing alerts, opaque public ids |

## Rules

### Minimum — always, never cut

- Ids are validated at the edge for format before any query: the project's id type (`z.uuid()`, or a positive integer below 2^63 for `bigint`); a malformed id is `400`, never a database cast error turned into `500`.
- Every referenced id in a body, query string or nested array is loaded with the tenant filter (and the user's scope, `backend/auth/scoped-access.md`) and `IsDeleted = false` in the same transaction as the write that uses it. Not found → `404 REFERENCE_NOT_FOUND` with the field name only.
- Arrays of ids have a maximum length (default 100), are deduplicated, and are resolved with one `inArray` query; a count mismatch fails the whole write, nothing is partly saved.
- Server-owned references (`TenantId`, `OwnerId`, `CreatedBy`) never come from the body (`security/mass-assignment.md`).
- Every `UPDATE` and `DELETE` carries the tenant filter in its own `WHERE`, even after a scoped `SELECT`; zero affected rows → `404`.
- Download, export, job-status and notification endpoints that take an id resolve it like any record: a file id from another tenant is `404`, not a signed URL.
- Unguessable ids (UUIDs) are not access control; the check runs anyway.

### Standard — adds

- Every tenant-owned parent has `UNIQUE ("TenantId", "Id")`; every child references it by `FOREIGN KEY ("TenantId", "ParentId")`. A nullable reference stays checked when present (default `MATCH SIMPLE` skips it only when null).
- One helper (`AssertOwned`) resolves references for all services; route handlers never write their own lookup.
- A cross-tenant test for every endpoint that accepts an id anywhere: tenant B's id in tenant A's request returns `404` and changes no row.
- Subscriptions (WebSocket, SSE) authorise the channel on subscribe with the same resolve: `order:<id>` of another tenant is refused.
- Cache keys and search results for referenced records include the tenant id (`backend/reliability/caching.md`).

### Advanced — adds

- RLS on every tenant table (`security/row-level-security-postgres.md`) so a missed filter returns nothing.
- Many `404 REFERENCE_NOT_FOUND` from one user in a short window is a security event (`security/security-events.md`).
- Public, shareable references (a receipt link) use a separate random token or a signed URL (`backend/files/signed-urls-storage.md`), never the internal id.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Create a task with `AssigneeId` of a user in another tenant | `404 REFERENCE_NOT_FOUND` (`Field: "AssigneeId"`), no task row written |
| `PATCH /orders/:Id` changing `CustomerId` to another tenant's customer | `404 REFERENCE_NOT_FOUND`; the order keeps its customer |
| `TagIds` with 3 own ids and 1 foreign id | `404` for the whole request; no tag links written, the foreign id is not echoed back (bulk actions on the caller's own records keep `backend/auth/rbac.md`'s partial "not found" list) |
| `TagIds` with 10,000 entries, or the same id 50 times | Over 100 → `400`; duplicates collapse to one before the query |
| Id `"abc"`, `"1 OR 1=1"`, or `99999999999999999999` for a `bigint` key | `400` at the edge; no query runs |
| Referenced record is soft-deleted | `404`, same as missing; the resolve filters `IsDeleted = false` |
| Referenced record is in the same tenant but outside the user's branch scope | `404`; scope is part of the resolve |
| `GET /exports/:Id/download` with another tenant's export id | `404`; no signed URL is generated |
| Old rows: children created before the composite key point to another tenant's parent | Found by a join on `child.TenantId <> parent.TenantId` before the migration; the key is added `NOT VALID`, rows fixed, then `VALIDATE CONSTRAINT` |
| Data at 100×: a request referencing 100 products in a 5M-row table | One `inArray` query on the unique `("TenantId", "Id")` index; never 100 lookups |
| Twice / parallel: the parent is deleted while a child insert that resolved it commits | Hard delete: the foreign key rejects the insert (`23503`) → `404 REFERENCE_NOT_FOUND`. Soft delete: the resolve holds `FOR SHARE`; the delete locks the parent `FOR UPDATE` before checking for children, so it waits for the insert's commit, then sees the child and refuses or cascades; no orphan either way |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Categories = pgTable("Categories", {
  Id: uuid("Id").primaryKey(),
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Name: text("Name").notNull(),
  IsDeleted: boolean("IsDeleted").notNull().default(false),
}, (T) => [unique("CategoriesTenantId").on(T.TenantId, T.Id)])

export const Products = pgTable("Products", {
  Id: uuid("Id").primaryKey(),
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  CategoryId: uuid("CategoryId"),
  Name: text("Name").notNull(),
}, (T) => [
  foreignKey({ name: "ProductsCategoryFk", columns: [T.TenantId, T.CategoryId], foreignColumns: [Categories.TenantId, Categories.Id] }),
])

export async function AssertOwned(Tx: TTx, Table: TTenantTable, TenantId: string, Ids: string[], Field: string) {
  const Unique = [...new Set(Ids)]
  if (Unique.length === 0) return
  const Found = await Tx.select({ Id: Table.Id }).from(Table)
    .where(and(eq(Table.TenantId, TenantId), inArray(Table.Id, Unique), eq(Table.IsDeleted, false))).for("share")
  if (Found.length !== Unique.length) throw new AppError("REFERENCE_NOT_FOUND", 404, { Field })
}

const CreateProductBody = z.object({
  Name: z.string().trim().min(1).max(200),
  CategoryId: z.uuid().nullable(),
  TagIds: z.array(z.uuid()).max(100).default([]),
})

ProductRoutes.post("/products", Require("Products.Create"), zValidator("json", CreateProductBody), async (C) => {
  const { TenantId } = C.get("User")
  const Body = C.req.valid("json")
  const Id = await db.transaction(async (Tx) => {
    if (Body.CategoryId) await AssertOwned(Tx, Categories, TenantId, [Body.CategoryId], "CategoryId")
    await AssertOwned(Tx, Tags, TenantId, Body.TagIds, "TagIds")
    const [Row] = await Tx.insert(Products).values({ Id: uuidv7(), TenantId, CategoryId: Body.CategoryId, Name: Body.Name }).returning({ Id: Products.Id })
    const TagIds = [...new Set(Body.TagIds)]
    if (TagIds.length) await Tx.insert(ProductTags).values(TagIds.map((TagId) => ({ TenantId, ProductId: Row.Id, TagId })))
    return Row.Id
  })
  return C.json({ Id }, 201)
})
```

`TTenantTable` is the project's type for a table with `Id`, `TenantId` and `IsDeleted`. `FOR SHARE` makes a concurrent soft delete wait for this transaction, provided the delete takes `FOR UPDATE` on the parent before it counts children; a hard delete that slips in makes the insert fail with `23503`, which the project's error mapper turns into `404 REFERENCE_NOT_FOUND`.

Other stacks: Prisma `connect` does not check the tenant: resolve first with `findFirst({ where: { id, tenantId } })`; Laravel `exists:categories,id` rules need `->where('tenant_id', $TenantId)`.

## Verify

- [ ] `[M]` For each endpoint taking an id in its body, sending tenant B's id from tenant A returns 404 and the row count of every table is unchanged.
- [ ] `[M]` `TagIds` with 101 entries returns 400; a malformed uuid returns 400, not 500.
- [ ] `[S]` Inserting a product whose `CategoryId` belongs to another tenant directly in SQL fails with a foreign key error.
- [ ] `[S]` Subscribing to another tenant's order channel is refused.
- [ ] `[A]` 60 reference misses in 5 minutes from one user raise a security event.

## Pitfalls

- **Checking only the URL id** → body ids link records across tenants → resolve every id.
- **`exists(Id)` without the tenant** → any tenant's record passes → tenant and scope in the resolve.
- **Plain `FOREIGN KEY ("CategoryId")`** → the database accepts a cross-tenant link → composite key.
- **Returning `403` or "category belongs to another account"** → confirms the id exists → `404`.

## Related

`backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `backend/auth/scoped-access.md` · `security/mass-assignment.md` · `backend/data/concurrency.md`
