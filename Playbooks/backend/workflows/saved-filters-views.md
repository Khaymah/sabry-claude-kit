# Saved filters and views

- **Situation:** "save this filter as 'My overdue invoices'", views shared with the team, a default view per user, tabs with counts ("Open 120 · Mine 14"), "Last 7 days" that should still mean the last 7 days next month, a shared view that shows cost to a cashier, a view that breaks after a column was renamed.
- **Skip when:** filters live only in the URL and nobody saves them (`frontend/tables-large-data.md`); the filter grammar and allow-list themselves are `backend/api/filters-sorting.md`, which this file reuses.
- **Decision:** a saved view stores the list endpoint's own validated query object (`Query jsonb`, `SchemaVersion`) plus columns and sort, never SQL or column names; on every load it is upgraded, re-validated against today's schema and the viewer's permissions, and run with the viewer's tenant and scope, so sharing a view shares a question, never data. Relative dates and "me" are stored as tokens resolved at run time. Names, caps and codes are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, permission re-check and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Private saved views per user and list |
| Standard | Shared views (team, tenant), one default per user, relative-date and "me" tokens, counts on tabs |
| Advanced | Admin-pinned views for roles, view-based alerts or scheduled exports, usage stats |

## Rules

### Minimum — always, never cut

- `Query` is parsed with the list's query schema before saving; invalid → `400 VALIDATION_FAILED` with `Details`; size cap 8 KB, name 1–100 characters, at most 50 views per user and list.
- Loading a view re-parses `Query` with the schema for the viewer's permissions: a filter or sort the viewer may not use (`CostMinor` for a cashier) is dropped and listed in `Dropped`, never applied, never an error page.
- The tenant and scope filters are added by the server at run time as for any list request; nothing in `Query` can name a tenant, branch scope or user other than through allow-listed filters.
- A private view of another user, or any view of another tenant → `404 VIEW_NOT_FOUND`.

### Standard — adds

- `SavedViews(TenantId, OwnerId, ListKey, Name, Visibility, TeamId, Query jsonb, Columns jsonb, SchemaVersion, CreatedAt, UpdatedAt)` with `Visibility` `Private | Team | Tenant`; unique `(TenantId, OwnerId, ListKey, Name)`.
- Sharing to a team or the tenant needs `Views.Share`; only the owner or an admin edits a shared view; others "save as copy".
- Default view per user and list: `UserDefaultViews(TenantId, UserId, ListKey, ViewId)` with a primary key on the first three, so "set default" is one upsert and a user can have only one.
- Relative tokens: `{ "CreatedAt": { "Relative": "Last7Days" } }`, `"Today"`, `"ThisMonth"`, `"Me"` for assignee or owner; resolved per request in the tenant zone with `DayBounds` (`backend/data/time-zones.md`), never saved as absolute dates.
- `SchemaVersion` with ordered upgrade functions when list filters are renamed or removed; a view that fails to upgrade loads with the failing parts in `Dropped`.
- Tab counts run with the same query and a cap: `SELECT count(*) FROM (… LIMIT 1001)`; above 1,000 the tab shows "1,000+"; counts are cached 30 s per tenant, view and permission set (`backend/reliability/caching.md`).
- Ids inside filters (tags, users, branches) that no longer exist match nothing; the UI shows them as "removed" from the load response.

### Advanced — adds

- Admin-pinned views per role appear for every member and cannot be deleted by them.
- Scheduled exports or alerts from a view run as the view's subscriber, re-checked against their permissions at each run (`backend/reporting/scheduled-reports.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Manager shares "High-margin products" sorted by `CostMinor`; a cashier opens it | The cost sort and filter fail the cashier's schema and are dropped (`Dropped: ["Sort", "CostMinorFrom"]`); the list shows without them |
| Shared view "Assigned to me" opened by Mona | Shows Mona's items: `"Me"` resolves to the viewer |
| View "Last 7 days" saved in March, opened in May | Covers the 7 days before today in Cairo, computed at request time |
| List filter `Customer` renamed to `CustomerId` in a release | Upgrade function maps `SchemaVersion` 1 → 2; the view works unchanged |
| `Query` holds `{ "Sort": "Password", "Where": "1=1" }` | `400 VALIDATION_FAILED`: unknown keys rejected by the strict schema |
| Load a view id of another tenant, or a colleague's private view | `404 VIEW_NOT_FOUND` |
| Two "set default" requests from two tabs at once | Primary key `(TenantId, UserId, ListKey)`: one row, the last write wins |
| View filters by a tag that was deleted | Matches nothing for that value; the response marks the tag as removed |
| Data at 100×: 12 tabs with counts on a 5M-row list | Each count is capped at 1,001 rows using the list's index, cached 30 s; the page itself is keyset-paged |
| Twice / parallel: the same view saved twice by a double click | Unique `(TenantId, OwnerId, ListKey, Name)`: the second gets `409 VIEW_NAME_EXISTS` (or returns the first when the request carries the same idempotency key) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Upgrades: Record<string, Array<(Q: Record<string, unknown>) => Record<string, unknown>>> = {
  Invoices: [(Q) => { const { Customer, ...Rest } = Q; return Customer === undefined ? Rest : { ...Rest, CustomerId: Customer } }],
}

export async function LoadView(Ctx: TCtx, ViewId: string) {
  const [View] = await Db.select().from(SavedViews).where(and(
    eq(SavedViews.TenantId, Ctx.TenantId), eq(SavedViews.Id, ViewId),
    or(eq(SavedViews.OwnerId, Ctx.UserId), eq(SavedViews.Visibility, "Tenant"),
      and(eq(SavedViews.Visibility, "Team"), inArray(SavedViews.TeamId, Ctx.TeamIds.length ? Ctx.TeamIds : [ZeroUuid])))))
  if (!View) throw new AppError("VIEW_NOT_FOUND", 404)
  let Query = View.Query as Record<string, unknown>
  for (const Up of (Upgrades[View.ListKey] ?? []).slice(View.SchemaVersion - 1)) Query = Up(Query)
  const Schema = ListQuerySchemaFor(View.ListKey, Ctx.Permissions)
  const Dropped: string[] = []
  const Kept: Record<string, unknown> = {}
  const Shape = Schema.shape as Record<string, z.ZodTypeAny>
  for (const [Key, Value] of Object.entries(Query)) {
    const Parsed = Object.hasOwn(Shape, Key) ? Shape[Key].safeParse(Value) : undefined
    if (Parsed?.success) Kept[Key] = Parsed.data
    else Dropped.push(Key.slice(0, 100))
  }
  return { View: { Id: View.Id, Name: View.Name, Columns: View.Columns }, Query: Schema.parse(Kept), Dropped }
}
```

`ListQuerySchemaFor` returns the strict Zod object of `backend/api/filters-sorting.md` built for the viewer's permissions, so a key the role may not use is absent from `shape` and dropped. The returned `Query` goes through the same list handler as a URL request, which resolves `"Me"` and relative dates and adds the tenant and scope filters. `ZeroUuid` keeps `inArray` from matching anything when the user is in no team. Saving parses with the saver's schema and stores the current `SchemaVersion`.

Other stacks: the same stored-query-object approach; never store a SQL `WHERE` fragment or an ORM filter object built from the client.

## Verify

- [ ] `[M]` A saved query with an unknown key is rejected; one with a forbidden key for the viewer loads with it in `Dropped`.
- [ ] `[M]` A colleague's private view and another tenant's view return 404.
- [ ] `[S]` "Last 7 days" resolves relative to the request date in the tenant zone.
- [ ] `[S]` A view saved before a filter rename still returns the same rows after the upgrade.
- [ ] `[S]` Tab counts above 1,000 show "1,000+" and stay under the latency budget on the large fixture.
- [ ] `[A]` A scheduled export from a shared view uses the subscriber's permissions.

## Pitfalls

- **Storing absolute dates for "this month"** → stale views → relative tokens.
- **Trusting the stored query because it was valid when saved** → permission changes and renames leak or crash → re-validate on every load.
- **Shared view carrying the creator's scope** → a cashier sees all branches → the viewer's scope at run time.
- **Exact `COUNT(*)` for every tab** → slow pages on large lists → capped counts with a short cache.

## Related

`backend/api/filters-sorting.md` · `frontend/tables-large-data.md` · `backend/api/pagination.md` · `backend/auth/scoped-access.md` · `backend/reporting/report-permissions.md`
