# Tags and labels

- **Situation:** tags or labels on customers, orders, tickets, products or tasks; "add a VIP tag", colored labels, filter by tag, "show customers with both tags", rename or merge two tags, `vip` and `VIP` and `ڤي اي بي` created as three tags, counts per tag in a sidebar.
- **Skip when:** the value is one choice from a fixed list (a status or a category with one value per record): a column or lookup (`backend/data/lookup-tables-enums.md`). Tenant-defined typed fields: `backend/data/custom-fields.md`. Product attributes such as color and size: `domains/commerce/product-variants-skus.md`.
- **Decision:** tags are rows in a per-tenant `Tags` table scoped to one entity type, unique on `(TenantId, Scope, NameKey)`; each taggable entity has its own link table (`CustomerTags(TenantId, TagId, CustomerId)`) with composite foreign keys that include `TenantId`, so a cross-tenant link cannot exist; tags are added and removed with relative operations, never by overwriting the whole set; filters are SQL `EXISTS` or grouped counts. Caps, codes and names are defaults when the project has none; the tenant filter, validation at the edge and text-only rendering are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One entity has tags; add, remove, filter by one tag |
| Standard | Filters on several tags (any, all, none), rename, merge, colors, counts per tag |
| Advanced | Millions of tagged rows, tags driving automations or segments, tag permissions |

## Rules

### Minimum — always, never cut

- No tags as a `text[]` or comma-separated column on the entity: they cannot be renamed in one place, constrained or counted cheaply.
- `Tags`: `Id`, `TenantId`, `Scope` (`Customer`, `Order`, … from a `CHECK` list), `Name` as typed, `NameKey` = `NameKeyV2(Name)` (`domains/egypt/arabic-text-search.md`), `Color`, and for AI tagging (`ai/classification-tagging.md`) nullable `Description` and `AutoApplyAt` (confidence 0–100; NULL = suggestions only). Unique `(TenantId, Scope, NameKey)`; unique `(TenantId, Id)` as the target of the composite foreign keys.
- Link table per entity: primary key `(TagId, CustomerId)`, foreign keys `(TenantId, TagId) → Tags(TenantId, Id)` and `(TenantId, CustomerId) → Customers(TenantId, Id)`, both `ON DELETE CASCADE`; index `(TenantId, CustomerId)`; `AppliedBy` (`User` default, or `AI`) records who added the link.
- Validation at the edge: name 1–50 characters with a non-empty key, color `^#[0-9A-Fa-f]{6}$`, at most 20 tag ids or names per request and 50 tags per entity, 500 tags per scope per tenant; violations → `400 VALIDATION_FAILED` (`409 TAG_LIMIT` for the count caps).
- Every tag id in a request is loaded with `TenantId` and `Scope`; one that does not resolve → `404 TAG_NOT_FOUND`, never a silent skip.
- Tag names render as text, never HTML.

### Standard — adds

- Create-on-type: `INSERT … ON CONFLICT ("TenantId", "Scope", "NameKey") DO NOTHING`, then select by key; two users typing `VIP` at once get the same tag.
- Add and remove are separate operations (`POST /customers/:Id/tags`, `DELETE /customers/:Id/tags/:TagId`), inserting with `ON CONFLICT DO NOTHING` and deleting by key; a full replace of the set requires the entity's `Version` (`backend/data/concurrency.md`).
- Filters: any of → `EXISTS (… "TagId" IN …)`; all of → `GROUP BY "CustomerId" HAVING count(*) = N` over the link table; none of → `NOT EXISTS`; at most 10 tags per filter.
- Rename changes one row; merge moves links from source to target with `INSERT … SELECT … ON CONFLICT DO NOTHING`, then deletes the source tag, in one transaction, audited (`backend/data/audit-log.md`).
- Deleting a tag hard-deletes the tag and, by cascade, its links (link rows have no life of their own); an audit row keeps the name and the number of links removed.
- Counts per tag come from one grouped query on `(TenantId, TagId)`; when a sidebar shows them on every page load at scale, keep a counter (`backend/data/denormalised-counters.md`).

### Advanced — adds

- Tags that trigger automations (segments, routing rules) emit an outbox event on add and remove (`architecture/events-side-effects.md`) only for the links the statement actually inserted or deleted (`RETURNING`), so a repeated add emits nothing; `DedupeKey` stays NULL (an add after a remove is a new fact).
- Restricted tags (`IsSystem`, or a permission per tag) are checked in the add and remove service, not hidden in the UI only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User creates `VIP`, tag `vip` exists | Same `NameKey`; the existing tag is returned and linked, no duplicate |
| `عميل مميز` and `عميل مُميّز` | Same key after the fold; one tag |
| Name of 300 characters, `#red` as color, 80 tag ids in one request | `400 VALIDATION_FAILED` with `Details` per field (`too_big`, `invalid`) |
| 51st tag on one customer | `409 TAG_LIMIT`, nothing added |
| Attacker: tenant B posts tenant A's `TagId` onto its own customer | Tag lookup with `TenantId` finds nothing → `404 TAG_NOT_FOUND`; the composite foreign key would reject it anyway |
| An `Order`-scoped tag id sent to a customer | Lookup includes `Scope` → `404 TAG_NOT_FOUND` |
| Tag name `<img src=x onerror=alert(1)>` | Stored as typed, rendered as text everywhere, including exports |
| Merge `VIP` into `Gold` where 300 customers have both | Those 300 keep one `Gold` link (`ON CONFLICT DO NOTHING`); `VIP` removed; audit row with counts |
| Filter "has VIP and Wholesale and not Blocked" | One query: grouped `HAVING count(*) = 2` plus `NOT EXISTS`, paginated |
| Data at 100×: 2M customers, 10M links, "has all of 3 tags" filter | Link primary key `(TagId, CustomerId)` reads only the three tags' links; group, join `Customers` by key, `LIMIT 50`; no per-customer query |
| Twice / parallel: two agents add `VIP` to the same customer at once | Primary key conflict → `DO NOTHING`; one link, both get `200` |
| Twice / parallel: tag deleted while another user adds it | The add reads its tags `FOR KEY SHARE`: a delete already committed → the tag is not found → `404 TAG_NOT_FOUND`; a delete in flight waits for the add, then its cascade removes the new link; never an orphan link |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Tags = pgTable("Tags", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Scope: text("Scope", { enum: ["Customer", "Order", "Ticket"] }).notNull(),
  Name: text("Name").notNull(),
  NameKey: text("NameKey").notNull(),
  Color: text("Color").notNull().default("#64748B"),
  Description: text("Description"),
  AutoApplyAt: integer("AutoApplyAt"),
}, (T) => [unique("TagsKey").on(T.TenantId, T.Scope, T.NameKey), unique("TagsTenantId").on(T.TenantId, T.Id)])

export const CustomerTags = pgTable("CustomerTags", {
  TenantId: uuid("TenantId").notNull(),
  TagId: uuid("TagId").notNull(),
  CustomerId: uuid("CustomerId").notNull(),
  AppliedBy: text("AppliedBy", { enum: ["User", "AI"] }).notNull().default("User"),
}, (T) => [
  primaryKey({ columns: [T.TagId, T.CustomerId] }),
  index("CustomerTagsCustomer").on(T.TenantId, T.CustomerId),
  foreignKey({ columns: [T.TenantId, T.TagId], foreignColumns: [Tags.TenantId, Tags.Id] }).onDelete("cascade"),
  foreignKey({ columns: [T.TenantId, T.CustomerId], foreignColumns: [Customers.TenantId, Customers.Id] }).onDelete("cascade"),
])

export async function AddCustomerTags(TenantId: string, CustomerId: string, TagIds: string[]) {
  const Ids = [...new Set(TagIds)]
  return db.transaction(async (Tx) => {
    const [Customer] = await Tx.select({ Id: Customers.Id }).from(Customers)
      .where(and(eq(Customers.TenantId, TenantId), eq(Customers.Id, CustomerId), NotDeleted(Customers))).for("update")
    if (!Customer) throw new AppError("CUSTOMER_NOT_FOUND", 404)
    const Found = await Tx.select({ Id: Tags.Id }).from(Tags)
      .where(and(eq(Tags.TenantId, TenantId), eq(Tags.Scope, "Customer"), inArray(Tags.Id, Ids))).for("key share")
    if (Found.length !== Ids.length) throw new AppError("TAG_NOT_FOUND", 404)
    await Tx.insert(CustomerTags).values(Ids.map((TagId) => ({ TenantId, TagId, CustomerId }))).onConflictDoNothing()
    const [{ Count }] = await Tx.select({ Count: count() }).from(CustomerTags)
      .where(and(eq(CustomerTags.TenantId, TenantId), eq(CustomerTags.CustomerId, CustomerId)))
    if (Count > 50) throw new AppError("TAG_LIMIT", 409, { Max: 50 })
  })
}

export const CustomersWithAllTags = (TenantId: string, TagIds: string[], Limit: number) =>
  db.select({ CustomerId: CustomerTags.CustomerId }).from(CustomerTags)
    .where(and(eq(CustomerTags.TenantId, TenantId), inArray(CustomerTags.TagId, TagIds)))
    .groupBy(CustomerTags.CustomerId)
    .having(sql`count(*) = ${TagIds.length}`)
    .orderBy(CustomerTags.CustomerId).limit(Math.min(Limit, 100))
```

`TagIds` arrive validated by the route (`z.array(z.string().uuid()).min(1).max(20)`, deduped before `CustomersWithAllTags`, so the `HAVING` count is right). Locking the customer row serialises adds on one customer and `FOR KEY SHARE` on the tags makes a parallel tag delete wait, so the 50-tag cap cannot be passed by two parallel requests; the cap check after the insert rolls back the whole add. `BaseColumns` supplies `Id`; `Customers` needs the same `unique(TenantId, Id)`.

Other stacks: Prisma explicit many-to-many model with `@@id([TagId, CustomerId])` and `skipDuplicates`; Laravel `syncWithoutDetaching` on a pivot that carries `tenant_id`.

## Verify

- [ ] `[M]` Inserting a link with another tenant's tag id fails at the database (composite foreign key).
- [ ] `[M]` `VIP` and `vip` in one tenant resolve to one tag.
- [ ] `[S]` 20 parallel adds of the same tag to one customer leave one link.
- [ ] `[S]` "All of" filter for 3 tags returns only customers with all three, in one query (query-count test).
- [ ] `[A]` Adding a tag emits one outbox event; removing it emits one more.

## Pitfalls

- **`Tags text[]` on the entity** → rename means rewriting every row, no counts → tag and link tables.
- **Replace-the-whole-set PUT without a version** → two agents' tags overwrite each other → add/remove operations.
- **Filter "all of" with one join per tag** → query grows with the filter, planner chokes at 10 → grouped `HAVING`.
- **Link table without `TenantId`** → a cross-tenant link is possible and the tenant filter needs a join → composite keys.

## Related

`domains/egypt/arabic-text-search.md` · `backend/data/unique-business-keys.md` · `backend/api/filters-sorting.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `domains/crm/customer-segments.md`
