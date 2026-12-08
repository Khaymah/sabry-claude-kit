# Internal service requests (request catalogue)

- **Situation:** employees ask internal teams for things through forms (طلبات داخلية): a new laptop, system access, a facilities repair, a parking card, a business-card print, travel booking; each request type has its own fields, some need the manager's or the system owner's approval, then a team fulfils it with tasks and a target time; "I submitted it twice", "who approved my access to finance?", "the form changed while my request was open", a request on behalf of a new hire.
- **Skip when:** customer support tickets (`domains/support/helpdesk-tickets.md`), HR letters (`domains/hr/hr-letters-requests.md`), leave (`domains/hr/leave-balances.md`), expense claims (`domains/accounting/expense-claims.md`), purchases (`domains/procurement/purchase-requisitions.md`): route those catalogue entries to their own flows instead of rebuilding them here.
- **Decision:** each request type is catalogue data pointing to a published form version (`domains/content/surveys-forms.md`), an approval rule (none, line manager, resource owner, or both through `backend/workflows/approvals.md`), a fulfilment team and a task template; a request stores the frozen form version and answers validated on the server, is numbered, created once per client submission id, and moves `Submitted → PendingApproval → Approved → InFulfilment → Fulfilled → Closed` (plus `Rejected`, `Cancelled`) by guarded transitions, with its SLA clock started when it reaches the team. Types, rules, statuses and codes are defaults when the project has none and the owner's catalogue wins; server-side validation, no self-approval, visibility limited to requester, approvers and the team, and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few request types with forms, team queues, statuses, requester sees own requests |
| Standard | Approval rules, on-behalf requests, fulfilment task templates, SLA, sensitive types, access requests with the resource owner |
| Advanced | Tenant admins build the catalogue, conditional routing by answers, bundles (onboarding kit = several requests), satisfaction survey |

## Rules

### Minimum — always, never cut

- `RequestTypes(Id, TenantId, Name, FormId, ApprovalRule, TeamId, TaskTemplateId, SlaMinutes, Sensitive, IsActive)`; `ServiceRequests(Id, TenantId, Number, TypeId, FormVersionId, RequesterId, OnBehalfOfId, Answers jsonb, Status, TeamId, AssigneeId, SubmissionId, Version)` with unique `(TenantId, SubmissionId)`.
- Answers are validated on the server against the stored form version with the same evaluator the client uses → `400 VALIDATION_FAILED` with field paths; the request keeps its `FormVersionId` forever, so a form edit never breaks open requests.
- Visibility in the query: requester, the on-behalf person, current and past approvers, and members of the assigned team; `Sensitive` types (HR, security incidents) only the requester and that team; anyone else or another tenant → `404 REQUEST_NOT_FOUND`.
- Form fields never collect passwords, card numbers or secrets; a field type for them does not exist, and access is granted by the fulfilling team inside the target system.
- The `Number` comes from `NextNumber(Tx, TenantId, "ServiceRequest", Year)`, taken as the last statement of the transaction, with unique `(TenantId, Number)`; attachments follow `backend/data/attachments-model.md` with per-type limits.

### Standard — adds

- Approval rules resolve at submit into materialised steps: `LineManager` from the org chart (`domains/hr/org-chart-positions.md`) of the on-behalf person, `ResourceOwner` from the system's owner list; the requester and the on-behalf person are excluded (`403 SELF_APPROVAL_FORBIDDEN`), and a manager requesting for themself goes to their own manager.
- Requests with a cost (hardware, travel) carry an estimated amount and also go through the purchase limits (`domains/procurement/approval-limits.md`) or become a purchase requisition.
- Access requests record what was granted, by whom and until when; time-boxed access gets an expiry job that opens a revocation task, and a quarterly review lists every active grant per system.
- Reaching `Approved` (or submit, for types without approval) routes to the team, copies the task template into checklist items (`backend/workflows/checklists-tasks.md`) and starts the SLA clock (`backend/workflows/sla-timers.md`); `Fulfilled` requires all required items done.
- On-behalf requests (a manager for a new hire not yet active) notify both people; the on-behalf person may cancel while it is still `PendingApproval`.
- Every transition writes the history row and an outbox notification to the requester (`domains/messaging/notifications.md`).

### Advanced — adds

- Catalogue editing by tenant admins with versioned types; routing rules by answers ("Location = Alexandria" → the Alexandria facilities team).
- Bundles create several linked requests from one submission (onboarding kit), each with its own approvals and team.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Submit pressed twice | Same `SubmissionId` → `200` with the first request; one number used |
| Form edited (new required field) while 40 requests are open | Open requests keep their version and answers; new ones use the new version |
| Manager requests finance-system access for himself | Steps: his own manager, then the finance system's owner; never himself |
| Requester tries to approve the access request he raised on behalf of a new hire | `403 SELF_APPROVAL_FORBIDDEN` |
| A colleague opens a sensitive HR request id, or a request of another tenant | `404 REQUEST_NOT_FOUND` |
| Laptop request with estimated 45,000 EGP | Routed through the purchase limits as a requisition; the service request waits on it |
| Temporary access granted until 31 Dec | On 1 Jan (Cairo) the expiry job opens a revocation task for the team; the grant shows as expired |
| Answer of 50,000 characters in a text field, or an option id that is not in the form | `400 VALIDATION_FAILED` with the field path |
| Data at 100×: 3,000 employees, 200k requests a year, team queues | Index `("TenantId", "TeamId", "Status", "CreatedAt")` for queues, `("TenantId", "RequesterId", "CreatedAt")` for "my requests"; answers never scanned for lists, searchable fields copied to columns |
| Twice / parallel: two agents claim the same request | Guarded update `WHERE "AssigneeId" IS NULL`: one assignee; the other `409 ALREADY_ASSIGNED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitServiceRequest(Ctx: TCtx, Body: { TypeId: string; SubmissionId: string; OnBehalfOfId?: string; Answers: unknown }) {
  const Type = await LoadActiveType(Ctx.TenantId, Body.TypeId)
  if (!Type) throw new AppError("REQUEST_TYPE_NOT_FOUND", 404)
  const Form = await LoadPublishedVersion(Ctx.TenantId, Type.FormId)
  const Checked = ValidateAnswers(Form.Questions, Body.Answers)
  if (!Checked.Ok) throw new AppError("VALIDATION_FAILED", 400, Checked.Errors)
  const Subject = Body.OnBehalfOfId ?? Ctx.UserId
  return db.transaction(async (Tx) => {
    const [Existing] = await Tx.select({ Id: ServiceRequests.Id, Number: ServiceRequests.Number }).from(ServiceRequests)
      .where(and(eq(ServiceRequests.TenantId, Ctx.TenantId), eq(ServiceRequests.SubmissionId, Body.SubmissionId)))
    if (Existing) return { ...Existing, Created: false }
    if (Body.OnBehalfOfId && !(await CanRequestFor(Tx, Ctx, Body.OnBehalfOfId))) throw new AppError("EMPLOYEE_NOT_FOUND", 404)
    const Steps = await ResolveApprovalSteps(Tx, Ctx.TenantId, Type.ApprovalRule, Subject, Type.Id)
    const [Row] = await Tx.insert(ServiceRequests).values({
      TenantId: Ctx.TenantId, TypeId: Type.Id, FormVersionId: Form.Id, RequesterId: Ctx.UserId, OnBehalfOfId: Body.OnBehalfOfId ?? null,
      Answers: Checked.Value, Status: Steps.length ? "PendingApproval" : "Approved", TeamId: Type.TeamId, SubmissionId: Body.SubmissionId,
    }).onConflictDoNothing({ target: [ServiceRequests.TenantId, ServiceRequests.SubmissionId] }).returning({ Id: ServiceRequests.Id })
    if (!Row) {
      const [Winner] = await Tx.select({ Id: ServiceRequests.Id, Number: ServiceRequests.Number }).from(ServiceRequests)
        .where(and(eq(ServiceRequests.TenantId, Ctx.TenantId), eq(ServiceRequests.SubmissionId, Body.SubmissionId)))
      return { ...Winner, Created: false }
    }
    if (Steps.length) await CreateApproval(Tx, Ctx.TenantId, { Type: "ServiceRequest", SubjectId: Row.Id, RequesterId: Ctx.UserId, ExcludedUserIds: [Ctx.UserId, Subject], Steps })
    else await StartFulfilment(Tx, Ctx.TenantId, Row.Id, Type)
    const Year = Number(new Intl.DateTimeFormat("en-CA", { timeZone: Ctx.Zone, year: "numeric" }).format(new Date()))
    const RequestNo = `SR-${Year}-${String(await NextNumber(Tx, Ctx.TenantId, "ServiceRequest", Year)).padStart(6, "0")}`
    await Tx.update(ServiceRequests).set({ Number: RequestNo }).where(and(eq(ServiceRequests.TenantId, Ctx.TenantId), eq(ServiceRequests.Id, Row.Id)))
    return { Id: Row.Id, Number: RequestNo, Created: true }
  })
}
```

Validation runs before the transaction, so no lock is held while answers are checked. The number is taken as the last statement (the column is null only inside this transaction), so the counter row is locked only until commit. A parallel double submit that passes the `Existing` check together is caught by the unique `(TenantId, SubmissionId)`: the loser's insert waits for the winner's commit, does nothing, and re-reads the winner's row (a new statement sees it under read committed), so both calls answer `200` with the same request and no number is spent. `StartFulfilment` routes to the team, copies the task template and starts the SLA clock; the approval's guarded `Approved → Executed` step calls it later for approved types.

## Verify

- [ ] `[M]` Two parallel submits with one submission id create one request.
- [ ] `[M]` A sensitive request is invisible (404) to everyone except the requester and its team.
- [ ] `[S]` The requester and the on-behalf person can never approve the request.
- [ ] `[S]` Editing a form leaves open requests renderable with their original version.
- [ ] `[S]` Temporary access opens a revocation task on its expiry date.
- [ ] `[A]` A routing rule by answer sends Alexandria requests to the Alexandria team.

## Pitfalls

- **Answers stored without the form version** → old requests break or change meaning when the form is edited → frozen version id.
- **Access requests approved only by the requester's manager** → the system owner never knows who has access → resource-owner step and periodic review.
- **Password fields in request forms** → secrets in the database and emails → no secret field types.

## Related

`domains/content/surveys-forms.md` · `backend/workflows/approvals.md` · `backend/workflows/checklists-tasks.md` · `backend/workflows/sla-timers.md` · `domains/support/helpdesk-tickets.md` · `domains/procurement/approval-limits.md`
