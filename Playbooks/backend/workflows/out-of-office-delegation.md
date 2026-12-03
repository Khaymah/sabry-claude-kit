# Out of office and delegation

- **Situation:** "I'm on leave next week, Mona handles my approvals and tickets", an employee off sick and the admin sets a delegate, new work routed to the delegate while someone is away, "the delegate still approves after I came back", two people delegating to each other, "مين يوافق مكاني وانا في اجازة".
- **Skip when:** the only delegated thing is an approval step and `backend/workflows/approvals.md` already covers it (it uses this table's rules for resolution); permanent reassignment of a leaver's work (`backend/workflows/bulk-operations.md`).
- **Decision:** an absence is a `Delegations` row (`FromUserId`, `ToUserId`, `Scope`, `StartsAt`, `EndsAt` instants, `RevokedAt`) with an exclusion constraint against overlapping periods per user and scope; it is resolved at the moment of each action or assignment, never copied into roles or ownership; the delegate acts as themself with `OnBehalfOf` recorded, inside the delegator's authority for that scope and never on their own requests. Scopes, names and codes are defaults when the project has none, and the owner's or project's existing ones win; the tenant filter, server-side resolution and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Delegation of approvals only, set by the user |
| Standard | Several scopes (approvals, tickets, tasks), routing of new work, admin-set delegations, audit |
| Advanced | Fallback chains to the manager, partial scopes (one branch or category), auto-reply on messages |

## Rules

### Minimum — always, never cut

- The delegate is resolved per action at `now()`: a delegation outside `[StartsAt, EndsAt)` or revoked grants nothing, with no job needed to "end" it.
- One hop only: a delegate cannot re-delegate what they received, and resolution never follows `ToUserId`'s own delegation.
- The delegate's authority is the intersection: the delegator's limits for that scope (approval amount, branch) and the delegate being an active member of the tenant; a delegate never approves their own request, also through delegation.
- Every action records `ActorId` = the delegate and `OnBehalfOf` = the delegator (`backend/data/audit-log.md`).
- Input validated at the edge: `ToUserId` loaded with the tenant filter and active (unknown or other tenant → `404 USER_NOT_FOUND`), `ToUserId ≠ FromUserId` (`400`), `StartsAt < EndsAt`, at most 90 days, `Scope` from the enum.

### Standard — adds

- `EXCLUDE USING gist ("TenantId" WITH =, "FromUserId" WITH =, "Scope" WITH =, tstzrange("StartsAt", "EndsAt") WITH &&) WHERE ("RevokedAt" IS NULL)`, which needs `CREATE EXTENSION btree_gist`; a violation → `409 DELEGATION_OVERLAP`.
- Mutual delegation in overlapping periods (A → B while B → A for the same scope) → `409 DELEGATION_CYCLE`, checked under an advisory lock on the pair.
- "Until Thursday" in the UI means the end of Thursday in the user's zone: `EndsAt` = start of Friday local (`backend/data/time-zones.md`).
- Routing: when new work is assigned to an away user (ticket, task, approval step), the router sends it to the active delegate and stores `RoutedFrom`; existing open items stay with the owner unless they choose "move my open items", a bulk job with audit rows.
- Returning early: revoke sets `RevokedAt`, and `EndsAt = now()` only when the period has started (a future one keeps its `EndsAt`, so the `StartsAt < EndsAt` check holds); the next action by the delegate is refused.
- An admin with `Delegations.Manage` may create one for a user who cannot (sick leave); the delegator is notified.
- The delegator and delegate both see an "away / acting for" banner; inbox queries include items the user may act on as delegate.

### Advanced — adds

- Fallback when the delegate is also away or deactivated: the delegator's manager, then the escalation path of `backend/workflows/reminders-escalations.md`.
- Partial scopes (`ScopeFilter`: branch or category ids validated with the tenant filter).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Delegate approves one minute after `EndsAt` | `403 NOT_AN_APPROVER`; nothing decided |
| User sets "until Thursday" from Cairo | `EndsAt` = Friday 00:00 Cairo as an instant; Thursday 23:59 local still works |
| Second delegation for approvals overlapping the first | `409 DELEGATION_OVERLAP`; a non-overlapping next week is accepted |
| A → B for tickets, then B → A for tickets the same week | `409 DELEGATION_CYCLE` |
| Delegate submits a purchase request, then tries to approve it on behalf of their manager | `403 SELF_APPROVAL_FORBIDDEN` |
| Delegator's approval limit is 50,000 EGP, delegate's own is 10,000 | The delegate approves up to 50,000 on behalf of the delegator for that scope only; their own requests still need someone else |
| Delegate deactivated mid-period | Resolution skips them; new work routes to the delegator's manager (Advanced) or stays with the delegator, flagged |
| `ToUserId` from another tenant | `404 USER_NOT_FOUND`; nothing saved |
| Data at 100×: 5,000 assignments/min checked for away users | Partial index `("TenantId", "FromUserId", "Scope", "StartsAt") WHERE "RevokedAt" IS NULL`; the router resolves a batch of assignees in one `inArray` query, not one per item |
| Twice / parallel: two overlapping delegations created at the same moment | The exclusion constraint lets one commit; the other gets `409 DELEGATION_OVERLAP` |

## Example — Standard, Bun + Drizzle

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "Delegations" ADD CONSTRAINT "DelegationsNoOverlap"
  EXCLUDE USING gist ("TenantId" WITH =, "FromUserId" WITH =, "Scope" WITH =, tstzrange("StartsAt", "EndsAt") WITH &&)
  WHERE ("RevokedAt" IS NULL);
ALTER TABLE "Delegations" ADD CONSTRAINT "DelegationsPeriod" CHECK ("StartsAt" < "EndsAt" AND "FromUserId" <> "ToUserId");
```

```ts
export async function ResolveActingFor(Tx: TTx, TenantId: string, ActorId: string, Scope: TScope, OwnerIds: string[]) {
  if (OwnerIds.length === 0) return new Set<string>()
  const Rows = await Tx.select({ FromUserId: Delegations.FromUserId }).from(Delegations)
    .innerJoin(Users, and(eq(Users.TenantId, Delegations.TenantId), eq(Users.Id, Delegations.ToUserId), eq(Users.IsActive, true)))
    .where(and(eq(Delegations.TenantId, TenantId), eq(Delegations.ToUserId, ActorId), eq(Delegations.Scope, Scope),
      inArray(Delegations.FromUserId, OwnerIds), isNull(Delegations.RevokedAt),
      lte(Delegations.StartsAt, sql`now()`), gt(Delegations.EndsAt, sql`now()`)))
  return new Set(Rows.map((R) => R.FromUserId))
}

export async function RouteAssignees(Tx: TTx, TenantId: string, Scope: TScope, AssigneeIds: string[]) {
  const Unique = [...new Set(AssigneeIds)]
  if (Unique.length === 0) return new Map<string, string>()
  const Rows = await Tx.select({ From: Delegations.FromUserId, To: Delegations.ToUserId }).from(Delegations)
    .innerJoin(Users, and(eq(Users.TenantId, Delegations.TenantId), eq(Users.Id, Delegations.ToUserId), eq(Users.IsActive, true)))
    .where(and(eq(Delegations.TenantId, TenantId), eq(Delegations.Scope, Scope), inArray(Delegations.FromUserId, Unique),
      isNull(Delegations.RevokedAt), lte(Delegations.StartsAt, sql`now()`), gt(Delegations.EndsAt, sql`now()`)))
  return new Map(Rows.map((R) => [R.From, R.To]))
}
```

An action on an item owned by `OwnerId` is allowed when the actor is the owner or `ResolveActingFor` returns the owner; the item's own checks (requester ≠ actor, amount within the delegator's limit) still run, and the audit row stores `OnBehalfOf`. A `23P01` exclusion violation on insert (read with `PgCode`, `backend/data/advisory-locks.md`: drizzle-orm 0.44+ wraps driver errors) maps to `409 DELEGATION_OVERLAP`; the raw error is not returned, since its detail lists both periods. This is the only delegation table: approvals resolve through it with `Scope = 'Approvals'` (`backend/workflows/approvals.md`); a project that already has an `ApprovalDelegations` table keeps it as that scope's data, with the same resolution rules. The overlap constraint makes at most one active row per user and scope, so `RouteAssignees` gets one delegate per assignee.

Other stacks: the same table and exclusion constraint; on databases without range exclusion, lock the user's delegation rows (`FOR UPDATE`) and check overlap in the same transaction.

## Verify

- [ ] `[M]` A delegation outside its period grants nothing; no job is needed to end it.
- [ ] `[M]` A delegate cannot approve their own request on behalf of anyone.
- [ ] `[S]` Two parallel overlapping inserts: one succeeds, one returns 409.
- [ ] `[S]` A new ticket for an away user lands with the delegate and `RoutedFrom` set.
- [ ] `[S]` Revoking early refuses the delegate's next action.
- [ ] `[A]` With the delegate deactivated, new work goes to the delegator's manager.

## Pitfalls

- **Adding the delegate to the approver role** → powers stay after the leave → resolve per action.
- **Moving every open item to the delegate automatically** → ownership and reports wrong after return → route new work only; moving is an explicit choice.
- **Delegation chains followed** → loops and unbounded authority → one hop.
- **`EndsAt` stored as a date at 00:00 UTC** → leave ends two or three hours early in Cairo → local end of day converted to an instant.

## Related

`backend/workflows/approvals.md` · `backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `backend/data/audit-log.md` · `domains/hr/leave-balances.md`
