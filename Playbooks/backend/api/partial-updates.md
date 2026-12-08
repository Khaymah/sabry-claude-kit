# Partial updates (PATCH): absent vs null

- **Situation:** an edit endpoint that changes only some fields, "saving the form cleared the phone number", "PATCH reset `IsActive` to its default", clearing an optional field, editing a nested address, a mobile app that sends only changed fields.
- **Skip when:** the request edits lines of an order or many rows at once (`backend/data/batch-edits.md`), or changes a status (an action route, `backend/workflows/state-machines.md`).
- **Decision:** a PATCH body is a flat object where an absent key means "leave unchanged" and `null` means "clear", allowed only on fields that are nullable in the database; the PATCH schema is built from field schemas without defaults, needs at least one key, and the service writes only present keys in one conditional `UPDATE` scoped by tenant. Nested objects and arrays are replaced whole. The body format (merge-patch style vs JSON Patch), codes and edit-conflict mechanism are defaults when the project has none; tenant scoping and edge validation are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any edit route: absent vs null, no defaults, at least one key |
| Standard | Forms edited by people: `Version` check, unique-conflict mapping, audit of changed fields only |
| Advanced | Partner API: `application/merge-patch+json`, `If-Match` (`backend/api/conditional-requests.md`), field-level permissions |

## Rules

### Minimum — always, never cut

- Build the PATCH schema from field schemas that carry no `.default()`: Zod 4 applies defaults inside `.optional()`, so `.partial()` of a create schema with `IsActive: z.boolean().default(true)` resets `IsActive` on every PATCH that omits it.
- `null` is accepted only where the column is nullable (`.nullable().optional()`); `null` on a `NOT NULL` field is `400`, never a `23502` turned into a `500`.
- An empty body, or a body whose only keys were stripped, is `400 EMPTY_PATCH`.
- Server-owned fields (`Id`, `TenantId`, `CreatedAt`, `CreatedBy`, `Status`, totals) are not in the schema; they are stripped, never written.
- One `UPDATE … WHERE "TenantId" = $t AND "Id" = $id … RETURNING`; no row → `404`. No read-modify-write of the whole row from JS.
- Drizzle `.set()` skips `undefined` keys and writes `NULL` for `null`: pass the parsed object as is, never `{ ...Existing, ...Body }`.

### Standard — adds

- Forms send `Version`; the `UPDATE` adds `"Version" = $v` and bumps it; no row with the record present → `409 EDIT_CONFLICT` with current data (`backend/data/concurrency.md`).
- Unique violations (`23505`) map by constraint name to a field: `409 EMAIL_TAKEN` with `Details.Field`.
- Derived values are recomputed in the same statement (`"TotalMinor" = $qty * "UnitPriceMinor"`), never sent by the client.
- Text fields: `""` is `400` where `min(1)`; clients clear with `null`. One rule, documented.
- The audit entry records only keys whose value changed (`backend/data/audit-log.md`); a PATCH that changes nothing returns `200` and writes no audit row.

### Advanced — adds

- Accept `application/merge-patch+json` (RFC 7396) with the same semantics; JSON Patch (RFC 6902) only when an integrator requires array operations.
- Field-level permissions: a key the caller may not edit (`CostMinor` for a cashier) → `403 FIELD_FORBIDDEN` with the field names, checked before the update.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `{ "Phone": null }` on a nullable column | Phone cleared; other fields unchanged |
| `{ "Name": null }` on a `NOT NULL` column | `400 VALIDATION_FAILED` on `Name`, nothing written |
| `{ "Name": "X" }` with a create schema that defaults `IsActive: true` | Only `Name` changes; an inactive product stays inactive |
| `{}` or `{ "Status": "Paid" }` (stripped) | `400 EMPTY_PATCH` |
| `{ "TenantId": "<other>", "Name": "X" }` | `TenantId` stripped; the update is scoped by the session's tenant |
| Attacker: PATCH another tenant's customer id | `404 CUSTOMER_NOT_FOUND`; the `UPDATE` matched no row, nothing changed |
| `{ "Address": { "City": "Giza" } }` where `Address` is a whole object | `400`: nested objects are replaced whole, so the full `Address` is required |
| `{ "Email": "used@x.com" }` already used in the tenant | `409 EMAIL_TAKEN` from the unique index, `Details.Field = "Email"` |
| Old rows with `Name = ''` that the new `min(1)` rule rejects | Untouched until edited; a PATCH that omits `Name` still succeeds; a migration fixes them separately |
| Data at 100×: PATCH on a 40-column table with 5M rows | One `UPDATE` by primary key setting only the sent columns, `RETURNING` the response columns; no prior `SELECT *` |
| Twice / parallel: two admins PATCH different fields with the same `Version` | First `200`; second `409 EDIT_CONFLICT` with current data, even though fields differ |
| Same PATCH retried after a timeout (first one did commit) | The retry's old `Version` → `409 EDIT_CONFLICT`; `Current` already holds the sent values, so the client treats it as saved |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CustomerFields = {
  Name: z.string().trim().min(1).max(200),
  Phone: z.string().regex(/^01[0125]\d{8}$/).nullable(),
  Email: z.string().email().max(254).toLowerCase().nullable(),
  Notes: z.string().trim().max(2000).nullable(),
  IsActive: z.boolean(),
}

export const UpdateCustomerBody = z.object({
  Name: CustomerFields.Name.optional(),
  Phone: CustomerFields.Phone.optional(),
  Email: CustomerFields.Email.optional(),
  Notes: CustomerFields.Notes.optional(),
  IsActive: CustomerFields.IsActive.optional(),
  Version: z.number().int().min(1),
})

export async function UpdateCustomer(Id: string, Body: z.infer<typeof UpdateCustomerBody>) {
  const { Version, ...Changes } = Body
  if (Object.keys(Changes).length === 0) throw new AppError("EMPTY_PATCH", 400)
  try {
    const [Row] = await db.update(Customers)
      .set({ ...Changes, Version: sql`${Customers.Version} + 1`, UpdatedAt: sql`now()` })
      .where(and(ForTenant(Customers), eq(Customers.Id, Id), eq(Customers.Version, Version), NotDeleted(Customers)))
      .returning({ Id: Customers.Id, Name: Customers.Name, Phone: Customers.Phone, Email: Customers.Email, IsActive: Customers.IsActive, Version: Customers.Version })
    if (Row) return Row
  } catch (E) {
    MapUniqueViolation(E)
  }
  const Current = await GetCustomer(Id)
  if (!Current) throw new AppError("CUSTOMER_NOT_FOUND", 404)
  throw new AppError("EDIT_CONFLICT", 409, { Current })
}
```

The create schema composes the same `CustomerFields` and adds its defaults there, so the PATCH schema never inherits one. `GetCustomer` reads through `ForTenant`. `MapUniqueViolation` (`backend/data/unique-business-keys.md`) turns `23505` on `CustomersTenantEmailUnique` into `409 EMAIL_TAKEN` with `Field: "Email"` and rethrows anything else.

Other stacks: Laravel `$request->only([...])` with `sometimes|nullable` rules and `array_key_exists` to tell absent from null; Prisma passes `undefined` to skip and `null` to clear, like Drizzle.

## Verify

- [ ] `[M]` PATCH `{ "Name": "X" }` on an inactive record leaves it inactive.
- [ ] `[M]` PATCH `{ "Phone": null }` clears it; `{ "Name": null }` returns 400.
- [ ] `[M]` `{}` returns 400; another tenant's id returns 404.
- [ ] `[S]` A stale `Version` returns 409 with the current record.
- [ ] `[S]` The audit entry lists only the changed fields.

## Pitfalls

- **`CreateSchema.partial()`** → defaults reset omitted fields on every edit → field schemas without defaults.
- **`{ ...Existing, ...Body }` then update all columns** → lost updates from a parallel edit → write only the sent keys, conditionally.
- **Treating `null` and absent alike** → users cannot clear a field, or every PATCH clears others → `.nullable().optional()` with both meanings kept.

## Related

`backend/api/rest-design.md` · `backend/api/request-validation.md` · `backend/data/concurrency.md` · `backend/api/conditional-requests.md` · `backend/data/audit-log.md` · `backend/data/unique-business-keys.md`
