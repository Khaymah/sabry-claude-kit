# Mass assignment and over-posting

- **Situation:** create and update endpoints, "edit profile", PATCH forms, admin vs user editing the same record, a user made themselves admin, a customer changed an order's price or status, `drizzle-zod` schemas, responses that return the whole row.
- **Skip when:** never for an endpoint that writes. Referenced ids in the body: `security/idor-object-access.md`.
- **Decision:** every write has its own explicit input schema per action and per role, listing the only fields that action may set; server-owned fields (tenant, owner, role, status, prices, balances, verification flags, timestamps) are set by the server, and responses go through an explicit output shape, never the raw row. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any endpoint that writes: per-action schema, server-owned fields, explicit response shape |
| Standard | Several roles edit the same record: one schema per role, status only through actions, a test per sensitive field |
| Advanced | Public API or many integrations: field-level permissions, contract tests on every write schema |

## Rules

### Minimum — always, never cut

- Never pass `await C.req.json()`, a spread of it, or `Object.assign(Row, Body)` to `insert`, `update().set()` or an ORM create.
- Each write route declares a schema with only its writable fields, each bounded (string `max`, number range, enum); unknown keys are stripped (or rejected with `400` when the project already does that). The stripped body is the only input to the write.
- Never build write schemas from the whole table (`createInsertSchema(Users)`, `createUpdateSchema(Users).partial()`) without `.pick()`: that exposes every column, including `Role` and `TenantId`.
- Server-owned fields never appear in a client schema: `Id`, `TenantId`, `OwnerId`, `CreatedBy`, `Role`, `PermissionsVersion`, `Status`, `IsVerified`, `EmailVerifiedAt`, `BalanceMinor`, `UnitPriceMinor`, `TotalMinor`, `CreatedAt`, `Version` (sent separately as the concurrency token, `backend/data/concurrency.md`).
- Prices, totals and discounts are computed from the catalog and coupon rules on the server; the client sends product ids and quantities only (`backend/data/money.md`).
- Email, phone and password change only through their verification flows, never through the profile PATCH.
- Responses select named columns or map through an output type; `PasswordHash`, token hashes, internal notes and other tenants' fields never leave the server.
- The `UPDATE` carries the tenant and owner filter; zero rows → `404`.

### Standard — adds

- One schema per role for the same record: `UpdateProductByVendor` and `UpdateProductByAdmin` are different objects and different routes (`backend/auth/rbac.md`).
- Status changes go through named action endpoints (`POST /orders/:Id/cancel`) guarded by the state machine (`backend/workflows/state-machines.md`), never a writable `Status` field.
- A test per sensitive field: sending `Role`, `TenantId`, `Status`, `IsVerified` or a price to every write route leaves the stored value unchanged.
- Changes to privilege fields (role, plan, credit) by admins are audit-logged (`backend/data/audit-log.md`).

### Advanced — adds

- Field-level permissions for partner APIs (a scope that can set `Notes` but not `Discount`), checked from a registry.
- Contract tests compare each write schema with the documented one so a new column is never writable by accident.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `PATCH /me` with `{ "Role": "Admin", "DisplayName": "Ali" }` | `Role` stripped; `DisplayName` saved; role unchanged; `200` with the profile shape |
| Sign-up with `"TenantId"` of an existing company | Ignored; a new tenant (or the invite's tenant) comes from the server flow |
| `{ "__proto__": { "IsAdmin": true } }` or `"constructor"` keys | Stripped by the schema; never merged with `Object.assign` or a deep-merge helper |
| Cart line `{ "ProductId": "…", "Quantity": 2, "UnitPriceMinor": 1 }` | Price ignored; the line uses the catalog price at checkout |
| Order PATCH with `"Status": "Paid"` | Stripped; payment status changes only from a verified provider callback |
| `PATCH /me` with `{}` after stripping | `400 VALIDATION_FAILED` ("nothing to update"), when the project has no convention |
| `DisplayName` of 5,000 characters, or `null` for a required field | `400` at the edge with the field name; nothing written |
| Cross-tenant: `PATCH /products/:Id` with another tenant's product id | `404`; the `UPDATE` filters by tenant and affects no row |
| Old rows: users who became admins through the hole before the fix | Query users whose role is admin with no matching role-grant row in the audit log; the owner reviews them |
| Data at 100×: bulk edit of 1,000 products in one request | The same per-item schema, max 1,000 items, one set-based `UPDATE` per batch (`backend/workflows/bulk-operations.md`) |
| Twice / parallel: two PATCHes change different fields of one record | Each sets only its own fields, so neither erases the other; when the form sends `Version`, the second gets `409 EDIT_CONFLICT` |
| Member calls the admin role route with `Role: "Admin"` while holding only `Users.ChangeRole`, or demotes a user whose current role is above theirs | `403 FORBIDDEN`: the new or the current role has permissions the actor lacks; no row changes |

## Example — Standard, Bun + Hono + Drizzle

```ts
const UpdateProfileBody = z.object({
  DisplayName: z.string().trim().min(1).max(80).optional(),
  Locale: z.enum(["ar", "en"]).optional(),
  TimeZone: z.string().max(64).refine((Tz) => { try { new Intl.DateTimeFormat("en", { timeZone: Tz }); return true } catch { return false } }).optional(),
}).refine((B) => Object.values(B).some((V) => V !== undefined), { message: "NOTHING_TO_UPDATE" })

const ProfileColumns = { Id: Users.Id, DisplayName: Users.DisplayName, Locale: Users.Locale, TimeZone: Users.TimeZone }

MeRoutes.patch("/me", zValidator("json", UpdateProfileBody), async (C) => {
  const User = C.get("User")
  const Body = C.req.valid("json")
  const [Row] = await db.update(Users)
    .set({ DisplayName: Body.DisplayName, Locale: Body.Locale, TimeZone: Body.TimeZone, UpdatedAt: new Date() })
    .where(and(eq(Users.Id, User.Id), eq(Users.TenantId, User.TenantId), eq(Users.IsDeleted, false)))
    .returning(ProfileColumns)
  if (!Row) throw new AppError("NOT_FOUND", 404)
  return C.json(Row)
})

const AdminUpdateUserBody = z.object({
  Role: z.enum(["Member", "Manager", "Admin"]),
  Reason: z.string().trim().min(3).max(500),
})

AdminRoutes.patch("/users/:Id/role", Require("Users.ChangeRole"), zValidator("json", AdminUpdateUserBody), async (C) => {
  const Actor = C.get("User")
  const Id = z.uuid().parse(C.req.param("Id"))
  const Body = C.req.valid("json")
  if (!(await CanGrantRole(Actor, Body.Role))) throw new AppError("FORBIDDEN", 403)
  const Row = await db.transaction(async (Tx) => {
    const [Before] = await Tx.select({ Role: Users.Role }).from(Users)
      .where(and(eq(Users.Id, Id), eq(Users.TenantId, Actor.TenantId))).for("update")
    if (!Before) throw new AppError("NOT_FOUND", 404)
    if (!(await CanGrantRole(Actor, Before.Role))) throw new AppError("FORBIDDEN", 403)
    const [After] = await Tx.update(Users)
      .set({ Role: Body.Role, PermissionsVersion: sql`${Users.PermissionsVersion} + 1` })
      .where(and(eq(Users.Id, Id), eq(Users.TenantId, Actor.TenantId)))
      .returning(ProfileColumns)
    await WriteAudit(Tx, { ActorId: Actor.Id, TenantId: Actor.TenantId, Action: "User.RoleChanged", EntityId: Id, Before, After: { Role: Body.Role }, Reason: Body.Reason })
    return After
  })
  return C.json(Row)
})
```

Undefined keys in `.set()` are skipped by Drizzle, so only the fields the client sent change. A `z.uuid().parse` failure maps to `400` through the project's error handler. `Require` only checks that the actor may change roles; `CanGrantRole` checks that every permission of a role is in the actor's own set; it runs on the new role and on the target's current role (read under the row lock), so nobody grants more than they hold or demotes someone above them (`backend/auth/rbac.md`).

Other stacks: Prisma nested writes (`lines: { create: Body.Lines }`) are mass assignment one level down: map each nested item through its own schema; Laravel uses `$fillable` per model plus `$request->validated()`, never `$request->all()`.

## Verify

- [ ] `[M]` `grep -rnE "set\(\s*(await )?c\.req\.json|values\(\s*(await )?c\.req\.json|\.\.\.Body\b" src/` finds no write fed by the raw body.
- [ ] `[M]` `PATCH /me` with `Role`, `TenantId` and `IsVerified` leaves all three unchanged in the database.
- [ ] `[M]` No response body contains `PasswordHash` or a token hash (`grep` the API test snapshots).
- [ ] `[S]` Every write route has a test that posts every server-owned field and asserts no change.
- [ ] `[S]` A role change writes an audit row with before and after.
- [ ] `[A]` A new column added to `Users` is not accepted by any write schema until someone adds it.

## Pitfalls

- **`createUpdateSchema(Table).partial()`** → every column writable → `.pick()` the editable fields.
- **One schema shared by user and admin routes** → users set admin-only fields → a schema per role.
- **Returning the updated row as is** → leaks hashes and internal fields → output columns.
- **Deep-merging the body into a settings object** → prototype pollution → schema-parsed object, shallow, known keys.

## Related

`backend/api/rest-design.md` · `security/idor-object-access.md` · `backend/auth/rbac.md` · `backend/workflows/state-machines.md` · `backend/data/money.md`
