# Seats and licensing

- **Situation:** "the plan includes 5 seats", buying more seats, inviting a user when seats are full, removing a user to free a seat, seat-based billing, deactivated users, guest or read-only users that should not count.
- **Skip when:** pricing is not per user and there is no user cap. The invite flow itself (tokens, accept, revoke) is `backend/auth/invitations.md`; this file covers what counts as a seat and how the count changes.
- **Decision:** a tenant has `SeatLimit` (purchased) and `SeatsUsed` (counted by a defined rule: active billable members, plus pending invites only if the owner says so); every change that takes a seat is a conditional increment in the same transaction as the membership change, removing or deactivating a member frees it in the same transaction, and lowering `SeatLimit` below usage is allowed only with an over-limit state, never by removing people automatically. Names, roles and codes below are defaults when the project has none; the owner's billing rules win. Atomic seat accounting, tenant filter and idempotent seat purchases stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed seat cap per plan, no seat purchases |
| Standard | Buy and remove seats, prorated seat billing, free roles that do not count, deactivation |
| Advanced | SSO/SCIM provisioning, true-up billing at period end, seat pools across sub-organisations |

## Rules

### Minimum — always, never cut

- What counts is written in one place: default `Status = 'active' AND Billable = true` memberships. Owners count; disabled members, removed members and roles marked free (`viewer`, `guest`, if the owner allows) do not.
- Taking a seat: `UPDATE "Tenants" SET "SeatsUsed" = "SeatsUsed" + 1 WHERE "Id" = $1 AND "SeatsUsed" < "SeatLimit" RETURNING` in the same transaction as the membership insert or reactivation; no row → `409 NO_SEATS` (`backend/auth/invitations.md`, `backend/data/concurrency.md`).
- Removing, deactivating or changing a member to a free role decrements in the same transaction; changing from free to billable takes a seat by the same rule.
- The last owner cannot be removed or deactivated (`409 LAST_OWNER`).
- Role changes need `Members.Manage`; nobody grants a role above his own or changes his own role (`403`). `NewRole` is validated against the closed role list.
- Every query is scoped by tenant; a membership id from another tenant → `404`.

### Standard — adds

- Pending invites hold a seat only if the owner's rule says so; then the seat is taken at invite and released on revoke or expiry by the same job that expires invites.
- Inviting when no seat is free → `409 NO_SEATS` with `{ SeatLimit, SeatsUsed }`; admins with billing rights see "buy a seat" and the invite is created after purchase, not before.
- Buying seats: a seat purchase is a money-moving call with an idempotency key (`backend/reliability/idempotency.md`); `SeatLimit` increases only after payment confirmation, in the same transaction that records it. Mid-period purchases are prorated (`domains/billing/proration.md`).
- Reducing seats takes effect at the next period by default (`PendingSeatLimit`); immediate reduction is allowed only down to `SeatsUsed`.
- If `SeatsUsed > SeatLimit` (downgrade, failed renewal of extra seats), the tenant is over limit: everyone keeps access, new seats are blocked, admins see who to remove (`domains/saas/plans-limits.md`).
- Removing a user keeps their data and authorship; their open work is reassigned by an admin action (`domains/crm/leads-pipeline.md` for leads); their sessions and API keys are revoked in the same transaction (`backend/auth/sessions.md`).
- A nightly job recounts `SeatsUsed` from memberships and alerts on drift.
- Seat changes write audit rows (`backend/data/audit-log.md`).

### Advanced — adds

- SCIM/SSO-provisioned users take seats through the same function; provisioning beyond the limit is rejected with the SCIM error format.
- True-up: allow going over during the period and bill the peak at period end, if the owner prefers it to blocking.
- Seat pools: a parent organisation allocates seats to child workspaces with the same conditional counters at both levels.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 1 seat free, two invitees accept at the same moment | One joins; the other gets `409 NO_SEATS` and the invite stays pending |
| User removed and re-invited the same day | Removal freed the seat; re-adding takes one; no double count, history kept on the same user |
| Admin changes a member from `editor` to `viewer` (free) | Seat freed in the same transaction; changing back takes a seat or fails with `409 NO_SEATS` |
| Seat purchase payment succeeds, webhook arrives twice | `SeatLimit` increased once (provider event id unique) |
| Seat purchase payment fails | `SeatLimit` unchanged; the pending invite is not created |
| Reduce from 10 to 5 seats with 8 users | Takes effect next period as `PendingSeatLimit`; at renewal the tenant becomes over limit with 8 users, all keep access |
| Removing the only owner | `409 LAST_OWNER` |
| Admin of tenant B sends a membership id of tenant A, or an editor makes himself owner | `ForTenant` finds nothing: `404`; raising one's own role: `403` |
| Old tenants with memberships but no `SeatsUsed` value | Migration counts them by the rule; tenants already over become over limit, nobody locked out |
| Data at 100×: tenant with 20k members, SCIM sync adds 500 | One conditional increment of 500 (`"SeatsUsed" + 500 <= "SeatLimit"`) in the same transaction as the inserts; not enough seats → nothing added, response says how many would fit; partial adds only if the owner chose them |
| Twice / parallel: admin clicks "remove user" twice | `UPDATE … WHERE "Status" = 'active' RETURNING`; the second matches no row and does not decrement again |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SetMemberRole(Tx: TTx, MemberId: string, NewRole: TRole) {
  const [Member] = await Tx.select().from(Memberships)
    .where(and(eq(Memberships.Id, MemberId), ForTenant(Memberships), eq(Memberships.Status, "active"))).for("update")
  if (!Member) throw new AppError("NOT_FOUND", 404)
  const WasBillable = IsBillable(Member.Role)
  const WillBillable = IsBillable(NewRole)
  if (!WasBillable && WillBillable) {
    const Taken = await Tx.execute(sql`
      UPDATE "Tenants" SET "SeatsUsed" = "SeatsUsed" + 1
      WHERE "Id" = ${Member.TenantId} AND "SeatsUsed" < "SeatLimit" RETURNING "Id"`)
    if (!Taken.length) throw new AppError("NO_SEATS", 409)
  }
  if (WasBillable && !WillBillable) {
    await Tx.execute(sql`UPDATE "Tenants" SET "SeatsUsed" = "SeatsUsed" - 1 WHERE "Id" = ${Member.TenantId} AND "SeatsUsed" > 0`)
  }
  await Tx.update(Memberships).set({ Role: NewRole }).where(and(eq(Memberships.Id, MemberId), ForTenant(Memberships)))
}
```

`IsBillable` is the single definition of what counts; the nightly recount uses the same rule in SQL.

## Verify

- [ ] `[M]` 10 parallel accepts for 1 free seat produce one membership.
- [ ] `[M]` Removing a member frees exactly one seat, even when called twice.
- [ ] `[S]` Role change billable ↔ free adjusts the count; recount equals the counter.
- [ ] `[S]` Seat purchase webhook replayed: limit increases once.
- [ ] `[A]` SCIM provisioning past the limit is rejected with the SCIM error, no partial membership.

## Pitfalls

- **Counting members with `COUNT(*)` before insert** → over-limit under parallel accepts → conditional increment.
- **Removing users automatically on seat reduction** → locked-out staff and support tickets → over-limit state.
- **Raising `SeatLimit` before payment confirms** → free seats on failed payments → after confirmation.

## Related

`backend/auth/invitations.md` · `domains/saas/plans-limits.md` · `domains/billing/proration.md` · `domains/billing/subscriptions.md` · `backend/auth/rbac.md`
