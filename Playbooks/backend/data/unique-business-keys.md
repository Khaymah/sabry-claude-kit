# Unique business keys

- **Situation:** "no two customers with the same phone", unique email per tenant, unique product SKU or slug, "one active subscription per customer", duplicates that slipped in anyway, `Ahmed@x.com` and `ahmed@x.com` both registered, a unique rule that blocks re-creating something deleted, mapping a duplicate to a friendly error.
- **Skip when:** the duplicate question is fuzzy (same person with different spellings): `domains/crm/contacts-dedup.md`. Overlapping time ranges: an exclusion constraint (`domains/booking/double-booking.md`).
- **Decision:** every "only one" rule is a unique index in Postgres, tenant first, over a normalised value stored in its own column, with a partial predicate that matches exactly the soft-delete and status rules, and `NULLS NOT DISTINCT` where a null must collide; writes rely on the index (`ON CONFLICT` or the `23505` error mapped by constraint name to `409` with the field), never on a check before insert. Existing duplicates are found and resolved before the index is added. Error codes and normalisation details are defaults when the project has none; the database-level guard and tenant scoping are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any uniqueness rule: index, tenant first, `409` mapping |
| Standard | Normalised columns, partial indexes with soft delete and status, migration of old duplicates |
| Advanced | Global keys across tenants (sign-up email), merge tools for duplicates, uniqueness on Arabic names |

## Rules

### Minimum — always, never cut

- The rule is a unique index or constraint; an `if (await exists(...))` before the insert is a UX hint at most, because two requests pass it together.
- Tenant-owned keys start with `TenantId` (`UNIQUE ("TenantId", "Sku")`); a global `UNIQUE ("Sku")` lets one tenant block or detect another's values.
- `23505` is mapped by constraint name to a specific `409` (`SKU_TAKEN`, `Details.Field = "Sku"`); never a `500`, never the raw constraint name or the other row's data.
- Every UPDATE that changes a unique field goes through the same mapping; uniqueness is not only an insert concern.

### Standard — adds

- Compare normalised values through a stored column: `EmailNormalized` (`lower(trim(Email))`), `PhoneE164` (`domains/egypt/phone-numbers.md`), `SlugNormalized`; the index and the lookups use that column, so `Ahmed@x.com` and `ahmed@x.com ` collide.
- Arabic names that must be unique (category, branch) use the project's one fold, `NameKeyV2` (SQL and TS twins in `domains/egypt/arabic-text-search.md`: alef forms, ya/alef maqsura, ta marbuta, diacritics, tatweel); no second normalisation function.
- With soft delete the index is partial: `WHERE "IsDeleted" = false`. Restoring a row whose key was taken meanwhile → `409` on restore, not a silent duplicate.
- Status rules ("one active subscription") use `WHERE "Status" IN (…)` listing exactly the statuses the state machine treats as active; a new status added to the machine is a reviewed change to this index.
- A nullable column in the key (`ParentId` null for root categories) needs `NULLS NOT DISTINCT` (Postgres 15+) or a sentinel; by default two roots named "Drinks" are both allowed.
- `ON CONFLICT` against a partial index must repeat its predicate (Drizzle: `where` in `onConflictDoNothing`, `targetWhere` in `onConflictDoUpdate`), otherwise Postgres reports that no matching constraint exists.
- One `INSERT … ON CONFLICT DO UPDATE` with the same key twice in its rows fails ("cannot affect row a second time"): deduplicate the batch first.
- Adding a unique index to a live table: a query lists duplicates (`GROUP BY … HAVING count(*) > 1`), the owner decides merge or rename, then `CREATE UNIQUE INDEX CONCURRENTLY` in the post-migrate script; a failed concurrent build leaves an `INVALID` index to drop before retrying (`backend/data/migrations.md`).

### Advanced — adds

- Keys unique across all tenants (login email) never reveal existence: sign-up answers the same message whether the email exists, and the existing owner gets an email (`backend/auth/password-reset.md`).
- A merge tool moves references from the duplicate to the survivor in one transaction and audit-logs it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two parallel creates with SKU `A-100` in one tenant | One `201`; the other `409 SKU_TAKEN` from the index, never two rows |
| SKU `A-100` created in tenant B while tenant A has it | Allowed; keys are per tenant |
| Attacker: probes emails at sign-up to learn who has an account | Same neutral response either way; rate-limited (`backend/reliability/rate-limit.md`) |
| Email `Ahmed@X.com ` when `ahmed@x.com` exists | `409 EMAIL_TAKEN`: normalised column collides |
| Product deleted, then a new one with the same slug | Allowed (partial index skips deleted); restoring the old one → `409 SLUG_TAKEN` |
| Two root categories named `مشروبات` and `مشروبات ` (trailing space) or `مشروبٱت` with a different alef | `409 CATEGORY_NAME_TAKEN`: the normalised name collides and a null `ParentId` counts as equal (sentinel or `NULLS NOT DISTINCT`) |
| New status `Paused` added to subscriptions | Index predicate reviewed in the same change; `Paused` counts as active or not by explicit decision |
| Adding `UNIQUE (TenantId, Phone)` with 312 existing duplicates | Migration blocked until duplicates are resolved; report of pairs for the owner |
| PATCH changes a customer's phone to one already used | `409 PHONE_TAKEN`, nothing written |
| Data at 100×: 10M customers, lookup by phone on every POS sale | The unique index on `("TenantId", "PhoneE164")` also serves the lookup; a lookup that applies `lower()` or normalisation in `WHERE` instead of using the stored column falls back to a sequential scan |
| Twice / parallel: the same import row inserted by two workers | `ON CONFLICT DO NOTHING RETURNING` → the second gets no row and reports `DUPLICATE`, never an exception for the whole batch |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Customers = pgTable("Customers", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  Name: text("Name").notNull(),
  Email: text("Email"),
  EmailNormalized: text("EmailNormalized").generatedAlwaysAs(sql`lower(btrim("Email"))`),
  PhoneE164: text("PhoneE164").notNull(),
}, (T) => [
  uniqueIndex("CustomersTenantPhoneUnique").on(T.TenantId, T.PhoneE164).where(sql`"IsDeleted" = false`),
  uniqueIndex("CustomersTenantEmailUnique").on(T.TenantId, T.EmailNormalized).where(sql`"IsDeleted" = false AND "EmailNormalized" IS NOT NULL`),
])

export const Categories = pgTable("Categories", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull().references(() => Tenants.Id),
  ParentId: uuid("ParentId"),
  NameNormalized: text("NameNormalized").notNull(),
}, (T) => [
  uniqueIndex("CategoriesTenantParentName")
    .on(T.TenantId, sql`coalesce(${T.ParentId}, '00000000-0000-0000-0000-000000000000'::uuid)`, T.NameNormalized)
    .where(sql`"IsDeleted" = false`),
])

const UniqueFieldByConstraint: Record<string, { Code: string; Field: string }> = {
  CustomersTenantPhoneUnique: { Code: "PHONE_TAKEN", Field: "Phone" },
  CustomersTenantEmailUnique: { Code: "EMAIL_TAKEN", Field: "Email" },
  CategoriesTenantParentName: { Code: "CATEGORY_NAME_TAKEN", Field: "Name" },
}

export function MapUniqueViolation(E: unknown): never {
  const Pg = (E as { cause?: unknown })?.cause ?? E
  const Info = Pg as { constraint?: string; constraint_name?: string }
  const Name = Info.constraint_name ?? Info.constraint
  const Known = PgCode(E) === "23505" && Name ? UniqueFieldByConstraint[Name] : undefined
  if (Known) throw new AppError(Known.Code, 409, { Field: Known.Field })
  throw E
}

export async function InsertCustomerIfNew(TenantId: string, Input: TNewCustomer) {
  const [Row] = await db.insert(Customers)
    .values({ ...Input, TenantId })
    .onConflictDoNothing({ target: [Customers.TenantId, Customers.PhoneE164], where: sql`"IsDeleted" = false` })
    .returning({ Id: Customers.Id })
  return Row ?? null
}
```

`PgCode` is the SQLSTATE reader of `backend/data/advisory-locks.md`. `MapUniqueViolation` runs in the service's `catch` for inserts and updates; Drizzle wraps driver errors, so the code reads `cause` first; `postgres` names the field `constraint_name`, `pg` names it `constraint`. The category key maps a null `ParentId` to a sentinel so roots collide while the soft-delete predicate stays; in raw SQL the same is `CREATE UNIQUE INDEX … NULLS NOT DISTINCT WHERE "IsDeleted" = false` (Postgres 15+), which needs a hand-written migration if your Drizzle version has no flag for it. `NameNormalized` is written by the service with `NameKeyV2(Name)`.

## Verify

- [ ] `[M]` 20 parallel creates with one SKU: one row, 19 responses `409 SKU_TAKEN`.
- [ ] `[M]` No `23505` reaches the client as a 500 (test each unique index).
- [ ] `[S]` `Ahmed@X.com ` collides with `ahmed@x.com`; a deleted product's slug can be reused.
- [ ] `[S]` Two root categories with the same normalised name are rejected.
- [ ] `[S]` The duplicates query returns zero rows before each new unique index migration.

## Pitfalls

- **`SELECT` then `INSERT`** → duplicates under load → the index decides.
- **Unique on the raw `Email`** → case and spaces create twins → normalised column.
- **Full unique index with soft delete** → deleted rows block re-creation forever → partial index.
- **Nullable column in a unique key** → nulls never collide → `NULLS NOT DISTINCT`.

## Related

`backend/data/concurrency.md` · `backend/data/soft-delete.md` · `backend/data/migrations.md` · `domains/egypt/phone-numbers.md` · `domains/egypt/arabic-text-search.md` · `domains/crm/contacts-dedup.md` · `backend/api/error-format.md`
