# Admin CRUD screens

- **Situation:** "make an admin for customers, products, branches", list + add + edit + delete screens for a table, a back-office for each entity, "generate CRUD pages", "can we build one generic table component that handles every entity", the twentieth resource that should look like the first, "delete broke the old invoices", "two admins edited the same product".
- **Skip when:** a hosted admin (Retool, Directus) or a framework admin (Filament, Django admin) is the agreed tool; the screen is a workflow, not a record editor (approvals, wizards: `frontend/wizards-multi-step.md`). Table mechanics: `frontend/tables-large-data.md`; forms: `frontend/forms.md`; server actions: `frontend/server-actions-rsc.md`.
- **Decision:** every resource gets the same four App Router routes, written out explicitly from one reference resource (copied or generated, never a runtime "schema-driven CRUD engine"): a server-rendered list with URL filters and server pagination, a detail page, one form component shared by create and edit, and mutations as permission-checked server actions on the contracts schema; edits carry `Version` (`409 EDIT_CONFLICT`), delete is archive with confirmation (`409 IN_USE` when referenced), and every read and write filters by the session's tenant. Route names, codes and the archive default are defaults when the project has none; tenant filter, server permission checks, validation and the version guard are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Internal admin for a few staff, small tables |
| Standard | Production back-office: roles per action, audit, archive and restore, conflict handling |
| Advanced | Dozens of resources, bulk actions, import and export, custom fields, field-level permissions |

## Rules

### Minimum — always, never cut

- Routes per resource: `/customers` (list), `/customers/new`, `/customers/[Id]` (detail), `/customers/[Id]/edit`. The `[Id]` segment is validated as a UUID before any query; a bad or foreign id is `notFound()`, never a crash or a `403` that confirms existence.
- Each page calls `RequireUser("<Resource>.<Action>")` and every query and `UPDATE` carries `TenantId` from the session (`backend/data/multi-tenancy.md`). Hidden buttons are cosmetic (`frontend/permission-aware-ui.md`).
- Mutations are server actions built with the project's `Action(Schema, Permission, Handler)` wrapper; the input schema lists only editable fields, so `TenantId`, `CreatedBy`, `Balance` or `Status` cannot be set from the form (`security/mass-assignment.md`).
- Lists are paginated on the server (page size 20/50/100, cap 100), sorted and filtered in SQL with allow-listed sort keys, selecting only the shown columns (`frontend/tables-large-data.md`).
- Delete is archive (`ArchivedAt`) unless the owner asks for hard delete; a record referenced by documents (invoices, orders) cannot be archived or deleted when the rule says so → `409 IN_USE` with the count, never a database foreign-key error shown raw (`backend/data/soft-delete.md`).

### Standard — adds

- Edit sends the `Version` it loaded; the update is one conditional `UPDATE … WHERE "Version" = $v RETURNING`; no row → re-check existence: missing → `404`, else `409 EDIT_CONFLICT` and the conflict dialog with the current values (`backend/data/concurrency.md`).
- Create and edit share one form component and one schema from contracts (create = schema without `Id`/`Version`); create sends an idempotency key made when the form opened; after create go to the detail page (`router.replace`), after edit back to where the user came from.
- Delete asks in a confirm dialog that names the record and focuses Cancel (`frontend/modals-dialogs.md`); success shows an Undo toast backed by restore (`backend/workflows/trash-undo-restore.md`).
- The list keeps filters, sort and page in the URL (`frontend/filters-url-state.md`); the four states per list and detail (`frontend/four-states.md`); an "Archived" filter shows archived rows with Restore.
- Every create, update, archive and restore writes an audit row in the same transaction with actor and changed fields (`backend/data/audit-log.md`).
- After a mutation: `revalidatePath` or the query-key invalidation for the list and the detail, and `AnnounceChanged` for other tabs (`frontend/multi-tab-sync.md`).
- Unique business fields (SKU, code, email) get a database unique index per tenant and the action maps the violation to a field error (`backend/data/unique-business-keys.md`).
- New resources start by copying the reference resource folder (or a `plop` template of it) and renaming; the review checks the tenant filter, permissions and schema of the copy line by line.

### Advanced — adds

- Bulk actions with a selection bar and server-side batch endpoints (`frontend/bulk-selection-actions.md`); import and export as jobs (`frontend/import-export-ui.md`).
- Field-level permissions (cost price, salary) enforced in the DTO the server returns, not only hidden in the form.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `/customers/abc` or `/customers/<500-char string>` | UUID parse fails → `notFound()` without a query |
| `/customers/<other tenant's id>/edit` | Query with the session tenant finds nothing → `404`; nothing of the record in the HTML |
| Two admins edit the same customer; the second saves | `409 EDIT_CONFLICT`; dialog shows the other admin's values; nothing overwritten |
| Archive a customer with 40 invoices when the rule forbids it | `409 IN_USE` with "40 invoices use this customer"; nothing changes |
| Staff user without `Customers.Delete` calls the archive action with `curl` | `FORBIDDEN` from the `Action` wrapper; no write; the hidden button was cosmetic |
| Form posted with extra `TenantId` or `Balance` fields | Stripped by the input schema; the row keeps its tenant and balance |
| List URL `?Size=100000&Sort=PasswordHash:asc` | `Size` falls back to the allowed default, unknown sort falls back to the default sort; no error, no data beyond the cap |
| Record archived in another tab while this tab edits it | Save gets `404` (archived rows are not editable) with a link to the archived view |
| Data at 100×: 2 million customers in one tenant | List uses the `(TenantId, Name, Id) WHERE "ArchivedAt" IS NULL` index with keyset or capped offset pages (page size at most 100); search uses the folded name key (`domains/egypt/arabic-text-search.md`); no `COUNT(*)` on every page |
| Twice / parallel: Create clicked twice | `isSubmitting` guard plus the idempotency key; one row; both clicks land on the same detail page |

## Example — Standard, Next.js + Drizzle

```tsx
export const UpdateCustomerInput = z.object({
  Id: z.uuid(),
  Version: z.number().int().min(0),
  Name: z.string().trim().min(2).max(100),
  Phone: z.string().trim().max(30),
})

export const UpdateCustomer = Action(UpdateCustomerInput, "Customers.Update", async (Input, Session) => {
  const Updated = await Db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Customers)
      .set({ Name: Input.Name, Phone: Input.Phone, Version: sql`${Customers.Version} + 1` })
      .where(and(eq(Customers.TenantId, Session.TenantId), eq(Customers.Id, Input.Id), eq(Customers.Version, Input.Version), isNull(Customers.ArchivedAt)))
      .returning({ Id: Customers.Id, Version: Customers.Version })
    if (!Row) return null
    await WriteAudit(Tx, { TenantId: Session.TenantId, ActorId: Session.UserId, Action: "Customers.Update", EntityId: Row.Id })
    return Row
  })
  if (!Updated) {
    const [Current] = await Db.select({ Name: Customers.Name, Phone: Customers.Phone, Version: Customers.Version }).from(Customers)
      .where(and(eq(Customers.TenantId, Session.TenantId), eq(Customers.Id, Input.Id), isNull(Customers.ArchivedAt))).limit(1)
    throw Current ? new AppError("EDIT_CONFLICT", 409, { Current }) : new AppError("CUSTOMER_NOT_FOUND", 404)
  }
  revalidatePath("/customers")
  return Updated
})

export default async function EditCustomerPage({ params }: { params: Promise<{ Id: string }> }) {
  const Id = z.uuid().safeParse((await params).Id)
  if (!Id.success) notFound()
  const Session = await RequireUser("Customers.Update")
  const [Customer] = await Db.select({ Id: Customers.Id, Name: Customers.Name, Phone: Customers.Phone, Version: Customers.Version })
    .from(Customers)
    .where(and(eq(Customers.TenantId, Session.TenantId), eq(Customers.Id, Id.data), isNull(Customers.ArchivedAt)))
    .limit(1)
  if (!Customer) notFound()
  return <CustomerForm Initial={Customer} Save={UpdateCustomer} />
}
```

`Action`, `RequireUser` and `AppError` are the project's (`frontend/server-actions-rsc.md`, `frontend/auth-ui.md`); the `"use server"` actions file and the page are separate files in a real project. The wrapper maps `AppError` to `{ Ok: false, Code, Details }` (`Details.Current` fills the conflict dialog with the other admin's values), and the form shows the conflict dialog or the not-found state; phone normalisation runs in the contracts schema (`domains/egypt/phone-numbers.md`). Typechecked with Drizzle ORM, Next 15.5 and Zod 4. Other stacks: a Hono API with a Vite admin follows the same four screens and the same conditional update in the route.

## Verify

- [ ] `[M]` Open another tenant's record id in each of the four routes: `404` and no data in the HTML or RSC payload.
- [ ] `[M]` Call every action with `curl` without the permission: `FORBIDDEN`, no row changed.
- [ ] `[S]` Edit the same record in two browsers: the second save shows the conflict dialog.
- [ ] `[S]` Archive a referenced record: `409 IN_USE` with the count; Undo restores an archived one.
- [ ] `[S]` Each mutation leaves one audit row with the actor.
- [ ] `[A]` A field hidden by field-level permission is absent from the server response, not only from the form.

## Pitfalls

- **One generic CRUD engine driven by a config object** → every special case becomes a flag, permissions and tenant filters get skipped in the generic path → explicit screens from a reference resource.
- **`UPDATE … WHERE "Id" = $1` without tenant and version** → cross-tenant writes and silent overwrites → tenant plus version in the `WHERE`.
- **Hard delete by default** → old invoices lose their customer → archive and `IN_USE`.
- **Form schema with every column** → users set fields they should not → input schema of editable fields only.

## Related

`frontend/tables-large-data.md` · `frontend/forms.md` · `frontend/server-actions-rsc.md` · `frontend/permission-aware-ui.md` · `backend/data/soft-delete.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `security/mass-assignment.md`
