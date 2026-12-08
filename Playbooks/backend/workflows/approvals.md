# Approval workflows

- **Situation:** purchase requests, expense claims, refunds or discounts above a limit, leave requests, payouts that need a manager, "محتاج موافقة المدير", two or three approval levels, an approver on leave who delegates.
- **Skip when:** one fixed approver, no amount thresholds and no history needed: a status field with a guarded transition is enough (`backend/workflows/state-machines.md`).
- **Decision:** at submit, the policy in force is turned into `ApprovalSteps` rows for that request; each decision is a guarded update of the current pending step by an eligible approver who is not the requester and who saw the current `SubjectVersion`; a material edit after submit voids every decision and starts a new round. Codes, statuses and table names below are defaults when the project has none, and the owner's or project's existing ones win; tenant filter, row locks and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One level, one approver role, no thresholds |
| Standard | Amount thresholds, several levels, delegation, reminders |
| Advanced | Tenant-edited policies, conditional steps (by category or branch), parallel "any of / all of" steps |

## Rules

### Minimum — always, never cut

- Steps are materialised at submit from the policy snapshot; a later policy change never alters a request already in flight.
- Eligibility is checked on the server at decision time: same tenant, holds the step's role or scope (`backend/auth/rbac.md`, `backend/auth/scoped-access.md`), is not the requester or in the request's `ExcludedUserIds`, and has not decided an earlier step of the same round.
- Tables: `ApprovalRequests(TenantId, Id, Type, SubjectId, RequesterId, ExcludedUserIds uuid[], AmountMinor, Currency, SubjectVersion, Round, Status, SplitSuspected, RelatedSubjectIds uuid[], PolicyVersionId)` and `ApprovalSteps(TenantId, Id, RequestId, Round, Level, ApproverRole, Status, DecidedBy, OnBehalfOf, DecidedAt, Reason)`, unique `(TenantId, RequestId, Round, Level)`. `ExcludedUserIds` always holds `RequesterId` plus anyone else barred (the buyer and requisitioners of a PO, `domains/procurement/approval-limits.md`); `SplitSuspected` and `RelatedSubjectIds` record a split-purchase check.
- A decision locks the request (`SELECT … FOR UPDATE` with the tenant filter) and updates the step `WHERE "Status" = 'Pending'`; no pending step → `409 ALREADY_DECIDED`.
- The approver sends the `SubjectVersion` they saw; a different current version → `409 SUBJECT_CHANGED` with the current data.
- The gated action (refund, payout, purchase order) runs only from `Approved`, through a guarded `Approved → Executed` update in the same transaction as the action, so an approval is consumed once.
- Thresholds are integer minor units with a stated boundary (`>=` by default): 10,000.00 EGP is `1000000` piasters and needs the higher level (`backend/data/money.md`).

### Standard — adds

- Policy rows per tenant: `ApprovalPolicies(TenantId, Type, MinAmountMinor, Level, ApproverRole)`; the levels for an amount are every row with `MinAmountMinor <= Amount`, ordered by `Level`.
- Material fields per type (default: amount, currency, lines, payee) are listed in code; editing one after submit increments the integer `SubjectVersion` and sets `Round = Round + 1`, rebuilds the steps for the new amount and notifies approvers. Notes and attachments do not reset.
- Reject is terminal for the round and needs a reason (validated at the edge); the requester may edit and resubmit, which opens a new round with the old rounds kept.
- Delegation: a `Delegations` row with `Scope = 'Approvals'` (`backend/workflows/out-of-office-delegation.md`, the only delegation table), resolved at decision time, one hop only (a delegate cannot re-delegate); the step stores `DecidedBy` and `OnBehalfOf`. A delegate who is the requester, or who is in `ExcludedUserIds`, still cannot approve.
- Every decision writes an audit entry (`backend/data/audit-log.md`) and an outbox row that notifies the next step's approvers (`domains/messaging/notifications.md`).
- A pending step older than the policy's SLA gets one reminder, then escalates to the role above, by a scheduled job (`backend/workflows/scheduled-jobs.md`).

### Advanced — adds

- Policies are versioned data edited by tenant admins; the request stores `PolicyVersionId`.
- Step `Mode`: `Any` (first eligible decision closes it) or `All` (each listed approver decides); conditional steps by category, branch or cost centre.
- Approvers who lose their role: a job reassigns their pending steps to current role holders; an admin override records a reason.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The requester is the only holder of the approver role | `403 SELF_APPROVAL_FORBIDDEN`; the step escalates to the next role per policy; never auto-approved |
| Amount exactly 10,000.00 EGP with the rule "10,000 and above needs level 2" | Level 2 is required; a test pins the boundary at `1000000` and `999999` piasters |
| Requester raises the amount from 9,000 to 15,000 after level 1 approved | Decisions of round 1 are void; round 2 has the steps for 15,000 (level 1 and 2); approvers notified |
| Requester edits only the notes after level 1 approved | `SubjectVersion` unchanged; the approval stands |
| Approver opened the request, requester then edited it, approver clicks Approve | `409 SUBJECT_CHANGED` with the current data; nothing is decided |
| Same person tries to approve level 1 and level 2 | Level 2 → `403 ALREADY_APPROVED_IN_ROUND` unless the policy explicitly allows it |
| Delegate clicks Approve one minute after `EndsAt` | `403 NOT_AN_APPROVER`; `EndsAt` is an instant, so "until Thursday" means Thursday 23:59:59 Cairo converted at input (`backend/data/time-zones.md`) |
| Threshold lowered while 40 requests are pending | The 40 keep their materialised steps; only new submissions use the new policy |
| Approver id of another tenant, or a request id of another tenant | `404`; nothing revealed |
| Approved refund executed twice (double click, retried job) | Guarded `Approved → Executed` matches once; the second gets `409` and no second refund (`backend/reliability/idempotency.md` for the provider call) |
| Data at 100×: 50k pending requests, "my approvals" inbox | Partial index on pending steps `(TenantId, ApproverRole) WHERE "Status" = 'Pending'`; eligibility resolved in SQL, keyset paged; no per-row permission loop in JS |
| Twice / parallel: two approvers of the same step click Approve together | The request row lock serialises them; the first decides, the second gets `409 ALREADY_DECIDED`; one history row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Decide(TenantId: string, ActorId: string, RequestId: string, SeenVersion: number, Approve: boolean, Reason?: string) {
  return Db.transaction(async (Tx) => {
    const [Request] = await Tx.select().from(ApprovalRequests)
      .where(and(eq(ApprovalRequests.Id, RequestId), eq(ApprovalRequests.TenantId, TenantId))).for("update")
    if (!Request) throw new AppError("APPROVAL_NOT_FOUND", 404)
    if (Request.RequesterId === ActorId || Request.ExcludedUserIds.includes(ActorId)) throw new AppError("SELF_APPROVAL_FORBIDDEN", 403)
    const Steps = await Tx.select().from(ApprovalSteps)
      .where(and(eq(ApprovalSteps.TenantId, TenantId), eq(ApprovalSteps.RequestId, RequestId), eq(ApprovalSteps.Round, Request.Round))).orderBy(ApprovalSteps.Level)
    const Step = Steps.find((S) => S.Status === "Pending")
    if (Request.Status !== "Pending" || !Step) throw new AppError("ALREADY_DECIDED", 409)
    if (Steps.some((S) => S.DecidedBy === ActorId)) throw new AppError("ALREADY_APPROVED_IN_ROUND", 403)
    const Eligible = await ResolveApprover(Tx, TenantId, ActorId, Step.ApproverRole, Request.Type)
    if (!Eligible || (Eligible.OnBehalfOf && Request.ExcludedUserIds.includes(Eligible.OnBehalfOf))) throw new AppError("NOT_AN_APPROVER", 403)
    if (Request.SubjectVersion !== SeenVersion) throw new AppError("SUBJECT_CHANGED", 409, { Current: await ApprovalView(Tx, Request) })
    await Tx.update(ApprovalSteps)
      .set({ Status: Approve ? "Approved" : "Rejected", DecidedBy: ActorId, OnBehalfOf: Eligible.OnBehalfOf, DecidedAt: sql`now()`, Reason })
      .where(and(eq(ApprovalSteps.TenantId, TenantId), eq(ApprovalSteps.Id, Step.Id), eq(ApprovalSteps.Status, "Pending")))
    const IsLast = Step.Level === Steps[Steps.length - 1].Level
    const Next = !Approve ? "Rejected" : IsLast ? "Approved" : "Pending"
    if (Next !== "Pending") await Tx.update(ApprovalRequests).set({ Status: Next }).where(and(eq(ApprovalRequests.Id, RequestId), eq(ApprovalRequests.TenantId, TenantId)))
    await WriteAudit(Tx, { TenantId, ActorId, Action: `Approval.${Approve ? "Approved" : "Rejected"}`, EntityType: "ApprovalRequest", EntityId: RequestId })
    await Tx.insert(Outbox).values({ TenantId, AggregateId: RequestId, Topic: "Approvals.Decided", DedupeKey: `${RequestId}:${Request.Round}:${Step.Level}`, Payload: { RequestId, Next } }).onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
    return { Status: Next }
  })
}
```

`ResolveApprover` returns `{ OnBehalfOf: null }` when the actor holds the role, `{ OnBehalfOf: FromUserId }` for an active `Delegations` row with `Scope = 'Approvals'` at `now()` (`ResolveActingFor` of `backend/workflows/out-of-office-delegation.md`), or `null`; it returns `null` for an actor in `ExcludedUserIds`. Eligibility is checked before the version, so `SUBJECT_CHANGED` returns the current data (shaped by `ApprovalView`, the same fields the approver screen shows) only to someone allowed to decide; `Reason` is validated at the edge (required on reject, at most 1,000 characters).

Other stacks: the same lock-then-guarded-update in any ORM; workflow engines (Camunda, Temporal) only when processes are long and many, not for two levels.

## Verify

- [ ] `[M]` The requester approving their own request gets 403, also through a delegation.
- [ ] `[M]` Two parallel approvals of one step: one 200, one 409, one decided step.
- [ ] `[M]` An approved refund executed twice creates one refund.
- [ ] `[S]` Raising the amount after level 1 approved starts round 2 with level 2 added.
- [ ] `[S]` Boundary test at 999,999 and 1,000,000 piasters picks the right levels.
- [ ] `[S]` An expired delegation cannot approve.
- [ ] `[A]` Editing a policy leaves in-flight requests' steps unchanged.

## Pitfalls

- **Computing required levels at decision time from today's policy** → requests change rules mid-flight → materialise steps at submit.
- **`Status = 'Approved'` checked in JS, then the action runs** → approval consumed twice → guarded `Approved → Executed`.
- **No version on the decision** → approver approves an amount they never saw → `SubjectVersion`.
- **Delegation copied into role membership** → delegate keeps powers after `EndsAt` → resolve at decision time.

## Related

`backend/workflows/state-machines.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `backend/data/audit-log.md` · `backend/data/money.md` · `domains/messaging/notifications.md`
