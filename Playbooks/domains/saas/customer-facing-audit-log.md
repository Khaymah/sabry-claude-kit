# Audit log for the customer's admins

- **Situation:** "the client's admin wants to see who changed what in their company", an audit log screen in tenant settings, "did your support team touch our data?", enterprise security questionnaires asking for audit history, exporting audit events to the client's SIEM, "how long do you keep the audit log".
- **Skip when:** only our staff read audit history (`domains/saas/admin-console.md`). Writing audit rows, the table and its grants: `backend/data/audit-log.md`; proof against database admins: `security/tamper-evident-audit.md`.
- **Decision:** tenant admins read their own tenant's `AuditLogs` through a read-only projection: only actions on a closed customer-visible catalog, only inside the tenant's plan retention window, values of fields the viewer may not see masked by the viewer's current permissions, and our staff shown as "Support" with the reason they gave, never by name; the page is keyset-paginated over a required date range of at most 366 days and the log has no write, edit or delete API at all. Catalog, retention and codes are defaults when the project has none; the owner's rules win. Tenant filter, permission check on every read and masking stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Tenant admins see member, role, plan and settings changes for the last 90 days |
| Standard | Full catalog, filters by actor, entity and action, field masking, staff access visible, CSV export |
| Advanced | Retention per plan up to years, streaming to the client's SIEM, sealed log proof |

## Rules

### Minimum — always, never cut

- Reading requires `Audit.Read` (tenant admins and owners by default, `backend/auth/rbac.md`); scoped roles such as a branch manager do not get it unless rows carry their scope.
- The tenant filter is `AuditLogs.TenantId = <session tenant>`; no tenant, actor or entity id from the request widens it, and an actor or entity id from another tenant simply returns no rows.
- The catalog of customer-visible actions is a closed list in code; platform-internal rows (risk flags, fraud reviews, billing disputes notes, staff-only notes) are never in it.
- A date range is required, `From < To`, at most 366 days → otherwise `400 VALIDATION_FAILED`; pages are keyset on `(CreatedAt, Id)`, 50 per page, no total count (`backend/api/pagination.md`).
- Staff actions show `Actor: "Support"`, the reason and "via sign-in as <member>" for impersonation; staff names, staff ids and staff IPs never leave the platform unless the owner chooses to show names.
- No endpoint edits or deletes audit rows; the projection reads columns explicitly, never `SELECT *`.

### Standard — adds

- Field masking: the catalog names the permission each sensitive field needs (`Employee.Updated` → `Salary` needs `Payroll.Read`); without it the value is `"[hidden]"` while the row itself still shows that a change happened.
- Actor display: members by current name, removed members still by name, users erased by a deletion request as "Deleted user" (`security/data-subject-requests.md`), `ApiKey` and `Service` actors as the key or integration name, `System` as "System".
- Visible retention is the entitlement `AuditRetentionDays` (default 90; `domains/saas/plans-limits.md`); an earlier `From` is clamped and the response says `RetentionDays`, while the platform keeps rows for its own legal period (`backend/data/data-retention.md`).
- Index `(TenantId, CreatedAt DESC, Id DESC)` for the feed, plus the actor and entity indexes of `audit-log.md`.
- Export: an async job producing CSV with formula-injection protection (`security/csv-formula-injection.md`, `backend/reporting/large-exports.md`), delivered by a private short-lived link; the export itself is audited as `Export.Requested`.
- Every staff read of tenant data shows here too (impersonation start and end, console reveals), so "did support touch our data" has an answer.

### Advanced — adds

- Retention up to the plan's years with monthly partitions; the projection prunes partitions by the range.
- SIEM streaming: an `audit.recorded` event per visible row through the tenant's webhooks (`backend/reliability/webhooks-outgoing.md`), same masking for the endpoint's scopes.
- Sealed rows with a verifiable chain (`security/tamper-evident-audit.md`); the tenant can download its head hash.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Support impersonated a member and changed a setting | Row shows "Support, via sign-in as Mona", the reason and the change; no staff name or IP |
| Platform marks the tenant for a fraud review | `Risk.Flagged` is not in the catalog; never returned |
| Admin without `Payroll.Read` opens a salary change | Row shown; `Salary` before and after are `"[hidden]"` |
| `From` and `To` 3 years apart | `400 VALIDATION_FAILED` with `Field: "To"` |
| Plan with 90 days visibility asks for last year | `From` clamped to 90 days ago; response carries `RetentionDays: 90` |
| Filter `ActorId` = a user of another tenant, or a forged cursor with another tenant's row id | Tenant filter applies first: empty page; nothing about the other tenant leaks |
| Actor erased by a data deletion request | Actor "Deleted user"; the action and time remain |
| Admin tries `DELETE /audit/<Id>` | No such route: `404` |
| Data at 100×: 300M rows, one tenant with 20M | Keyset page is one range scan on `(TenantId, CreatedAt DESC, Id DESC)` within the date range; no `COUNT(*)`; actor names joined per page of 50, not per row |
| Twice / parallel: "Export" clicked twice | One job per tenant and filter hash (outbox `DedupeKey`); the second click returns the same export |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CUSTOMER_ACTIONS: Record<string, { FieldPermissions?: Record<string, string> }> = {
  "Member.Invited": {}, "Member.RoleChanged": {}, "Member.Removed": {}, "Plan.Changed": {}, "ApiKey.Created": {},
  "ApiKey.Revoked": {}, "Sso.EnforcementChanged": {}, "Impersonation.Started": {}, "Export.Requested": {},
  "Employee.Updated": { FieldPermissions: { Salary: "Payroll.Read", BankAccount: "Payroll.Read" } },
}
const VISIBLE = Object.keys(CUSTOMER_ACTIONS)
const STAFF = new Set(["Admin", "Staff"])
const DAY = 86_400_000

const ActorLabel = (Type: string, Name: string | null) =>
  STAFF.has(Type) ? "Support" : Type === "System" ? "System" : Type === "ApiKey" || Type === "Service" ? "Integration" : (Name ?? "Deleted user")

export async function ListTenantAudit(Ctx: { TenantId: string; Permissions: Set<string>; RetentionDays: number },
  Q: { From: Date; To: Date; ActorId?: string; Cursor?: TAuditCursor }) {
  if (!(Q.To > Q.From) || Q.To.getTime() - Q.From.getTime() > 366 * DAY) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "To", Code: "range" }])
  const Floor = new Date(Date.now() - Ctx.RetentionDays * DAY)
  const Rows = await db.select({
    Id: AuditLogs.Id, Action: AuditLogs.Action, ActorType: AuditLogs.ActorType, OnBehalfOf: AuditLogs.OnBehalfOf,
    EntityType: AuditLogs.EntityType, EntityId: AuditLogs.EntityId, Changes: AuditLogs.Changes, Reason: AuditLogs.Reason,
    Ip: AuditLogs.Ip, CreatedAt: AuditLogs.CreatedAt, ActorName: Users.Name,
  }).from(AuditLogs).leftJoin(Users, eq(Users.Id, AuditLogs.ActorId))
    .where(and(eq(AuditLogs.TenantId, Ctx.TenantId), inArray(AuditLogs.Action, VISIBLE),
      gte(AuditLogs.CreatedAt, Q.From < Floor ? Floor : Q.From), lt(AuditLogs.CreatedAt, Q.To),
      Q.ActorId ? eq(AuditLogs.ActorId, Q.ActorId) : undefined,
      Q.Cursor ? or(lt(AuditLogs.CreatedAt, Q.Cursor.CreatedAt), and(eq(AuditLogs.CreatedAt, Q.Cursor.CreatedAt), lt(AuditLogs.Id, Q.Cursor.Id))) : undefined))
    .orderBy(desc(AuditLogs.CreatedAt), desc(AuditLogs.Id)).limit(51)
  const Items = Rows.slice(0, 50).map((R) => {
    const IsStaff = STAFF.has(R.ActorType)
    const Need = CUSTOMER_ACTIONS[R.Action]?.FieldPermissions ?? {}
    const Changes = Object.fromEntries(Object.entries((R.Changes ?? {}) as Record<string, unknown>)
      .map(([Field, Value]) => [Field, Need[Field] && !Ctx.Permissions.has(Need[Field]) ? "[hidden]" : Value]))
    return {
      Id: R.Id, Action: R.Action, EntityType: R.EntityType, EntityId: R.EntityId, CreatedAt: R.CreatedAt, Changes,
      Actor: ActorLabel(R.ActorType, R.ActorName), ViaSupport: IsStaff && R.OnBehalfOf !== null,
      Reason: IsStaff ? R.Reason : null, Ip: IsStaff ? null : R.Ip,
    }
  })
  const Last = Items.at(-1)
  return { Items, Next: Rows.length > 50 && Last ? { CreatedAt: Last.CreatedAt, Id: Last.Id } : null, RetentionDays: Ctx.RetentionDays }
}
```

`Ctx` is built by middleware from the session (tenant, current permissions, `AuditRetentionDays` from `Entitlements`), never from the query. The cursor arrives as an opaque base64 string, parsed with Zod (ISO time, uuid); a bad cursor is `400 VALIDATION_FAILED`. The join is safe because `ActorId` values in a tenant's rows are its members, keys or system ids; staff live in `StaffUsers` and never match `Users`.

## Verify

- [ ] `[M]` Tenant A's admin, with every filter and cursor combination, never receives a row of tenant B.
- [ ] `[M]` A member without `Audit.Read` gets `403`; no route edits or deletes audit rows.
- [ ] `[S]` A salary change viewed without `Payroll.Read` shows `[hidden]` values.
- [ ] `[S]` An impersonation session appears as "Support" with its reason, without the staff member's name.
- [ ] `[A]` A SIEM endpoint receives each visible row once, masked for its scopes.

## Pitfalls

- **Showing the raw `AuditLogs` table** → internal risk notes and staff identities leak to customers → catalog projection.
- **Masking by the actor's permissions instead of the viewer's** → admins without payroll rights read salaries in history → mask per viewer.
- **Offset pagination with a total count** → slow pages on big tenants → keyset over a bounded range.

## Related

`backend/data/audit-log.md` · `security/tamper-evident-audit.md` · `domains/saas/admin-console.md` · `backend/auth/impersonation.md` · `domains/saas/support-access-consent.md` · `domains/saas/plans-limits.md`
