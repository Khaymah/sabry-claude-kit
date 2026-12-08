# JSONB columns

- **Situation:** "store it as JSON", custom fields per tenant, product attributes (color, size), settings blobs, form answers, raw provider payloads, "filtering by a JSON key is slow", "the JSON shape changed and old rows break the screen", two users saving settings and one change disappearing.
- **Skip when:** the data is filtered, joined, summed, uniquely constrained or referenced by id: it is a column or a table (`Stacks/Database.md`). Drafts of multi-step forms: `backend/workflows/drafts-autosave.md`.
- **Decision:** `jsonb` holds only data that is read and written as a document (settings, provider payloads, form answers, tenant-defined attributes); every value is validated on write by a versioned Zod schema and parsed on read; key changes are single SQL statements (`jsonb_set`, `||`, `-`), never a read-modify-write of the whole document; money, foreign keys, statuses and tenant ids never live inside it. Size caps and the attribute model are defaults when the project has none; validation at the edge, the tenant column outside the JSON and parameterised paths are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any `jsonb` column: schema on write, size cap, nothing relational inside |
| Standard | Shapes that evolve or are queried: `SchemaVersion`, atomic key updates, GIN or expression indexes |
| Advanced | Tenant-defined attributes at scale: attribute definitions, typed filters, promotion of hot keys to columns |

## Rules

### Minimum — always, never cut

- Validate every write with a Zod schema (bounded keys, string lengths, array sizes) and cap the serialised size at the edge (default 16 KB; Arabic is 2 bytes per letter, count bytes).
- Integers that may pass 2^53 and money go inside JSON as strings (`"15050"`); a JSON number is parsed into a JS `number` and loses precision.
- `TenantId`, owner ids and statuses are real columns; the tenant filter never reads a value inside the JSON.
- A list of related ids is a join table with foreign keys, not a JSON array: arrays cannot be referenced, cascaded or indexed for joins cheaply.
- JSON keys from users are allow-listed; reject `__proto__`, `constructor` and `prototype`, which pollute objects when merged in JS.
- Paths and values reach SQL as parameters: `ARRAY[${Key}]::text[]` for a path, `${JSON.stringify(Value)}::jsonb` for a value. A JS array inside Drizzle's `sql` expands to `($1, $2)`, not a Postgres array.

### Standard — adds

- Each document carries `SchemaVersion`; the reader upgrades old versions in one function and the next save writes the current version. A batch backfill runs only when the old shape must disappear.
- Changing one key is one `UPDATE … SET "Settings" = jsonb_set(...)` (or `||` to merge, `-` to remove), with `Version` when people edit the same document (`backend/data/concurrency.md`).
- SQL `NULL` (no document) and JSON `null` (a key set to null) are different; queries use `IS NULL` for the first and `-> 'Key' = 'null'::jsonb` for the second. The API maps a `null` value to removing the key.
- Containment filters (`"Attributes" @> '{"Color":"Red"}'`) use a GIN index with `jsonb_path_ops`; a single hot key used in sorts or range filters gets an expression index or becomes a column.
- Raw provider payloads are stored redacted: card data, tokens, national ids and secrets removed before insert (`security/personal-data.md`).

### Advanced — adds

- Tenant-defined attributes: `AttributeDefinitions(TenantId, Key, Type, Options, IsFilterable)`; values are validated against the tenant's definitions, and only `IsFilterable` keys can be filtered.
- A key queried in most list requests is promoted to a real column through a migration.
- Large documents updated often are split: Postgres rewrites the whole TOASTed value on every change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two admins change different settings keys at the same moment | Each `jsonb_set` changes only its key; both changes survive |
| Two admins change the same key with the same `Version` | First wins; second `409 EDIT_CONFLICT` |
| Rows with `SchemaVersion: 1` read after the v2 deploy | Upgraded by the reader; written as v2 on the next save; the screen never breaks |
| `{ "CreditLimit": 12345678901234567 }` as a JSON number | `400`; as a string it is stored and read exactly |
| Settings body of 2 MB | `413` before parsing (body limit) or `400 VALIDATION_FAILED` (`too_big`) over the 16 KB document cap |
| Attribute key `__proto__` or `constructor` | `400 VALIDATION_FAILED` |
| Attacker: filter key `Color') OR 1=1 --` | Not in the tenant's filterable definitions → `400`; values are parameters anyway |
| Attacker: filter on another tenant's attribute key | Definitions are loaded with the tenant filter; unknown key → `400` |
| `{ "Color": null }` in a PATCH of attributes | Key removed (`"Attributes" - 'Color'`); not stored as JSON `null` |
| Webhook payload with `card_number` and `token` fields | Redacted before insert; the stored payload keeps ids and amounts only |
| Data at 100×: 5M products, filter `Color=Red AND Size=XL` | `@>` with GIN `jsonb_path_ops` on `"Attributes"`, combined with the `TenantId` B-tree index; at most 10 filter keys of 100 characters, `LIMIT 100`; no `->>` comparison on unindexed rows |
| Twice / parallel: the same settings PATCH retried after a timeout | `jsonb_set` to the same value again; the result is identical |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ForbiddenKeys = new Set(["__proto__", "constructor", "prototype"])
export const SafeKey = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,39}$/).refine((K) => !ForbiddenKeys.has(K))

export const TenantSettingsV2 = z.object({
  SchemaVersion: z.literal(2),
  InvoiceFooter: z.string().max(500).optional(),
  LowStockThreshold: z.number().int().min(0).max(100000).optional(),
  CreditLimitMinor: z.string().regex(/^\d{1,18}$/).optional(),
})

export function ReadSettings(Raw: unknown) {
  const Doc = (Raw ?? { SchemaVersion: 2 }) as Record<string, unknown>
  const Upgraded = Doc.SchemaVersion === 1 ? { ...Doc, SchemaVersion: 2, CreditLimitMinor: Doc.CreditLimit === undefined ? undefined : String(Doc.CreditLimit), CreditLimit: undefined } : Doc
  return TenantSettingsV2.parse(Upgraded)
}

export async function SetSettingKey(TenantId: string, Key: Exclude<keyof z.infer<typeof TenantSettingsV2>, "SchemaVersion">, Value: unknown) {
  const Checked = Value === null ? undefined : TenantSettingsV2.shape[Key].parse(Value)
  const Next = Checked === undefined
    ? sql`(coalesce(${TenantSettings.Data}, '{}'::jsonb) - ${Key}::text) || '{"SchemaVersion":2}'::jsonb`
    : sql`jsonb_set(coalesce(${TenantSettings.Data}, '{}'::jsonb) || '{"SchemaVersion":2}'::jsonb, ARRAY[${Key}]::text[], ${JSON.stringify(Checked)}::jsonb)`
  const [Row] = await db.update(TenantSettings).set({ Data: Next }).where(eq(TenantSettings.TenantId, TenantId)).returning({ TenantId: TenantSettings.TenantId })
  if (!Row) throw new AppError("SETTINGS_NOT_FOUND", 404)
}

export const Products = pgTable("Products", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Attributes: jsonb("Attributes").$type<Record<string, string>>().notNull().default({}),
}, (T) => [index("ProductsAttributesGin").using("gin", T.Attributes.op("jsonb_path_ops"))])

export async function FilterByAttributes(TenantId: string, Filters: Record<string, string>, Allowed: Set<string>) {
  if (Object.keys(Filters).length > 10 || Object.values(Filters).some((V) => V.length > 100)) throw new AppError("VALIDATION_FAILED", 400, { Field: "Attributes" })
  for (const K of Object.keys(Filters)) if (!Allowed.has(K) || !SafeKey.safeParse(K).success) throw new AppError("VALIDATION_FAILED", 400, [{ Field: `Attributes.${K}`, Code: "invalid" }])
  return db.select({ Id: Products.Id, Name: Products.Name }).from(Products)
    .where(and(eq(Products.TenantId, TenantId), NotDeleted(Products), sql`${Products.Attributes} @> ${JSON.stringify(Filters)}::jsonb`))
    .orderBy(asc(Products.Id)).limit(100)
}
```

`Key` is typed to the schema's keys and validated by the route, so it is never free text. A test inserts a value and checks `jsonb_typeof("Data") = 'object'`, catching a driver that stores a JSON string instead of an object.

## Verify

- [ ] `[M]` Every `jsonb` write passes through a Zod schema; an oversized document returns 400.
- [ ] `[M]` No money, tenant id or foreign key stored only inside JSON.
- [ ] `[S]` Parallel updates of two different keys both persist (concurrency test).
- [ ] `[S]` A v1 document reads correctly after the v2 deploy.
- [ ] `[S]` `EXPLAIN` of an attribute filter shows a bitmap index scan on the GIN index.

## Pitfalls

- **Read the document, change a key in JS, write it back** → parallel edits lose keys → `jsonb_set` in one statement.
- **`"Attributes"->>'Color' = $1` on millions of rows** → sequential scan → `@>` with GIN, or an expression index.
- **`sql\`... ${["Footer"]}::text[]\``** → expands to `($1)::text[]` and fails → `ARRAY[${Key}]::text[]`.
- **Status or amount inside the JSON** → no constraints, no index, no reporting → real columns.

## Related

`Stacks/Database.md` · `backend/data/concurrency.md` · `backend/api/partial-updates.md` · `backend/api/request-validation.md` · `backend/workflows/drafts-autosave.md` · `security/personal-data.md`
