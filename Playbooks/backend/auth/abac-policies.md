# Attribute-based access rules (ABAC policies)

- **Situation:** rules that roles alone cannot express: "a cashier can refund up to 500 EGP", "doctors see only their own patients' records", "editors can publish only in their department", "no changes after the invoice is posted", "approve only during working hours", one rule checked in five different places with five different bugs.
- **Skip when:** fixed roles plus ownership answer every question (`backend/auth/rbac.md`); the rule is only a branch or store filter (`backend/auth/scoped-access.md`); a state rule that applies to everyone (`backend/workflows/state-machines.md`).
- **Decision:** each policy lives once in a `Policies` module as a pair built from the same definition: `Check(Actor, Resource)` for one record, returning `{ Allowed, Reason }`, and `Filter(Actor)` that returns a Drizzle condition for lists, so screens and endpoints never disagree; the RBAC permission is still required first, attributes come only from the server (session, database), anything missing denies, and a write re-checks the policy on the row locked inside its transaction. The project's existing convention (policy layout, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two attribute rules: single policy function per action, deny by default, a test per rule |
| Standard | Several rules: `Check` + `Filter` pairs, reason codes, cumulative limits atomic, policy matrix tests, audit of denials on money |
| Advanced | Tenant-configurable limits and conditions as data, several services sharing rules (a policy engine such as OPA or Cedar) |

## Rules

### Minimum — always, never cut

- A policy runs after the permission check (`Require("Orders.Refund")`), never instead of it: permission says "may refund at all", the policy says "this order, this amount, now".
- Attributes come from the session and the database: the actor's role, limits, department and branch from their membership; the resource's fields from its row loaded with the tenant filter. Never from the request body, a header or the token beyond `Sub` and `Tid`.
- A missing attribute denies (`Department` null, limit not configured): the function's last line is `return Deny("…")`.
- Every policy lives in `Policies/<Area>.Policies.ts`; handlers, jobs, exports and the UI's "can" list call it; no `if (User.Role === …)` scattered in handlers.
- A write decides on fresh data: inside the transaction, lock the row (`FOR UPDATE`) or put the condition in the `UPDATE … WHERE`, then call `Check`; a check made before the transaction is only for the UI.
- A denial for a record the actor may see answers `403 POLICY_DENIED` with `Reason` (`AMOUNT_OVER_LIMIT`, `OUTSIDE_DEPARTMENT`); a record the actor may not see at all is `404` (`backend/auth/rbac.md`).
- Money limits are integers in minor units (`backend/data/money.md`) and compared with `<=` as written by the owner; the boundary value has a test.

### Standard — adds

- `Filter(Actor)` is used by every list, count, export and search of that resource, so "refundable orders" never shows an order the button then refuses.
- Cumulative limits (daily refund total per cashier) are an atomic counter row per `(TenantId, ActorId, Day)` with a conditional increment (`backend/data/concurrency.md`), where `Day` is the tenant-zone date (`backend/data/time-zones.md`), never a `SUM` read then compared.
- A policy matrix test per area: actors × resources × expected `Allowed` and `Reason`, including the boundary rows.
- Denials on money actions write `Access.Denied` with the reason (`security/security-events.md`); limit changes are audit-logged.
- Limits that tenants change (refund ceilings, approval amounts) are dated rows per tenant and role, read through a versioned cache.

### Advanced — adds

- Conditions become data only when tenants must define their own: a small typed rule format validated on save, never free-text code or SQL.
- A policy engine (OPA, Cedar) only when several services must share the same rules; keep `Filter` support in mind, since engines decide one record at a time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cashier limit 500.00 EGP, refund of exactly `50000` piasters | Allowed (`<=`); `50001` → `403 POLICY_DENIED` `AMOUNT_OVER_LIMIT` |
| Body includes `"Department": "Finance"` to pass a department rule | Ignored: department read from the actor's membership row |
| Order moved out of `Delivered` (returned, cancelled) by another user between the screen check and the refund | The refund transaction locks the order and re-checks: `403 POLICY_DENIED` `NOT_REFUNDABLE_STATUS` |
| Actor's `RefundLimitMinor` is null (not configured) | Denied with `LIMIT_NOT_SET`; never treated as unlimited |
| Two refunds of 300 EGP in parallel against a 500 EGP daily limit | Conditional increment `WHERE "UsedMinor" + $Amount <= $Limit`: one succeeds, the other `403 POLICY_DENIED` `DAILY_LIMIT_REACHED` |
| Rule "approve only 09:00–17:00 Cairo" at 08:59 after a DST change | Evaluated with the tenant zone (`Africa/Cairo`, DST-aware), never a fixed offset: denied |
| Order id from another tenant | `404 ORDER_NOT_FOUND` before any policy runs |
| Data at 100×: list of refundable orders over 5M orders | `Filter` is SQL on indexed columns (`TenantId`, `Status`, `CreatedAt`, `BranchId`), paginated; no loading rows to call `Check` in a loop |
| Twice / parallel: the same refund submitted twice | Idempotency key returns the first result (`backend/reliability/idempotency.md`); the counter is incremented once |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TDecision = { Allowed: true } | { Allowed: false; Reason: string }
const Allow = (): TDecision => ({ Allowed: true })
const Deny = (Reason: string): TDecision => ({ Allowed: false, Reason })

export const RefundPolicy = {
  Check(Actor: TActor, Order: { Status: string; BranchId: string; DeliveredAt: Date | null }, AmountMinor: bigint): TDecision {
    if (Actor.RefundLimitMinor === null) return Deny("LIMIT_NOT_SET")
    if (!Actor.AllBranches && !Actor.BranchIds.includes(Order.BranchId)) return Deny("OUTSIDE_BRANCH")
    if (Order.Status !== "Delivered" || !Order.DeliveredAt) return Deny("NOT_REFUNDABLE_STATUS")
    if (Actor.Now.getTime() - Order.DeliveredAt.getTime() > 14 * 86_400_000) return Deny("REFUND_WINDOW_CLOSED")
    if (AmountMinor > Actor.RefundLimitMinor) return Deny("AMOUNT_OVER_LIMIT")
    return Allow()
  },
  Filter(Actor: TActor) {
    if (Actor.RefundLimitMinor === null) return sql`false`
    return and(eq(Orders.TenantId, Actor.TenantId), eq(Orders.Status, "Delivered"), gt(Orders.DeliveredAt, sql`now() - interval '14 days'`),
      Actor.AllBranches ? undefined : inArray(Orders.BranchId, Actor.BranchIds))
  },
}

export async function Refund(Actor: TActor, OrderId: string, AmountMinor: bigint) {
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select({ Id: Orders.Id, Status: Orders.Status, BranchId: Orders.BranchId, DeliveredAt: Orders.DeliveredAt })
      .from(Orders).where(and(eq(Orders.TenantId, Actor.TenantId), eq(Orders.Id, OrderId))).for("update")
    if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
    const Decision = RefundPolicy.Check(Actor, Order, AmountMinor)
    if (!Decision.Allowed) throw new AppError("POLICY_DENIED", 403, { Reason: Decision.Reason })
    const Limit = Actor.DailyRefundLimitMinor
    if (Limit === null || AmountMinor > Limit) throw new AppError("POLICY_DENIED", 403, { Reason: "DAILY_LIMIT_REACHED" })
    const Used = await Tx.execute(sql`
      INSERT INTO "RefundUsage" ("TenantId", "ActorId", "Day", "UsedMinor") VALUES (${Actor.TenantId}, ${Actor.Id}, ${Actor.TodayInZone}, ${AmountMinor})
      ON CONFLICT ("TenantId", "ActorId", "Day") DO UPDATE SET "UsedMinor" = "RefundUsage"."UsedMinor" + EXCLUDED."UsedMinor"
      WHERE "RefundUsage"."UsedMinor" + EXCLUDED."UsedMinor" <= ${Limit}
      RETURNING "UsedMinor"`)
    if (Used.length === 0) throw new AppError("POLICY_DENIED", 403, { Reason: "DAILY_LIMIT_REACHED" })
    return CreateRefund(Tx, Actor, Order.Id, AmountMinor)
  })
}
```

`TActor` is built once per request from the membership row (limits as `bigint`, branches, `TodayInZone` as the tenant-zone date string, `Now` from the database clock so `Check` and `Filter` agree) through a cache keyed by the permissions version. The order row is locked before the decision, and the daily counter is one conditional statement, so parallel refunds cannot pass the limit together; the refundable-amount rule itself stays in `backend/data/money.md`.

Other stacks: CASL (`@casl/ability`) when the same rules must also run in the browser (its query adapters target Prisma and Mongo, not Drizzle); Laravel Policies with `Gate::inspect` for reasons; Pundit scopes in Rails mirror `Filter`.

## Verify

- [ ] `[M]` The limit boundary: exactly the limit is allowed, one piaster more is denied with the reason.
- [ ] `[M]` Sending attribute fields in the body changes no decision.
- [ ] `[M]` A null limit denies.
- [ ] `[S]` Every order in the "refundable" list passes `Check`; a matrix test covers actors × statuses × amounts.
- [ ] `[S]` Ten parallel refunds against a daily limit never exceed it.
- [ ] `[A]` A tenant-defined rule with an unknown field is rejected on save.

## Pitfalls

- **Policy in the handler for the button, a different `WHERE` for the list** → users see records the action refuses → `Check` and `Filter` from one definition.
- **Checking before the transaction, writing inside it** → the record changed in between → lock, then check.
- **`SUM` today's refunds then compare** → parallel requests both pass → atomic counter.

## Related

`backend/auth/rbac.md` · `backend/auth/scoped-access.md` · `backend/data/concurrency.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/workflows/approvals.md`
