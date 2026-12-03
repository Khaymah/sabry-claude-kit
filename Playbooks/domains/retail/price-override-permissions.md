# Price overrides and manual discounts at the POS

- **Situation:** a cashier changes an item's price or gives a manual discount (تعديل سعر, خصم يدوي): the shelf label shows a lower price, a damaged box, matching a competitor, an open-price item, "the cashier gives his friends discounts", the manager's PIN for anything above a limit, selling below cost, override reports per cashier.
- **Skip when:** discounts come only from automatic promotions or coupons (`domains/retail/pos-promotions.md`, `domains/billing/coupons.md`); voids and refunds of closed sales (`domains/restaurants/voids-refunds.md`).
- **Decision:** an override is a `PriceOverrides` row written in the same transaction as the line change, with the list price, the new price, a reason code, the requester and, above the requester's own limit, an approver verified on the server by credential and permission who is not the requester; limits are per role (percent, amount per line, total per shift), the line keeps its `ListPriceMinor` and points at the override, and every override is audited. Limits, reason codes and who may approve are the owner's; server-side approval, the audit row and the no-self-approval rule are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Owner at the till, overrides logged with a reason |
| Standard | Staff cashiers, role limits, manager PIN, below-cost guard, per-shift caps, reports |
| Advanced | Many branches, anomaly alerts, approval by a remote manager on a phone |

## Rules

### Minimum — always, never cut

- `PriceOverrides (Id, TenantId, BranchId, OrderId, OrderLineId, FromUnitMinor, ToUnitMinor, ReasonCode, Note, RequestedBy, ApprovedBy, ShiftId, CreatedAt)`; the line sets `UnitPriceMinor`, `PriceSource = 'Override'`, `PriceOverrideId`, keeps `ListPriceMinor`, and the order is re-summed (`domains/retail/pos-sale-flow.md`).
- Only lines of an `Open` order of the user's branch can be overridden; a closed sale changes only through a refund. Another branch's or tenant's line → `404 LINE_NOT_FOUND`.
- The request carries `OrderLineId`, `ToUnitMinor`, `ExpectedUnitMinor`, `ReasonCode` and optionally an approver id and PIN. A client flag such as `Approved: true` or an `ApprovedBy` id is ignored.
- Requires `Pos.PriceOverride` (`backend/auth/rbac.md`). Within the requester's limit it applies with `ApprovedBy = NULL`; above it without approval → `403 APPROVAL_REQUIRED` with the needed limit; the approver's PIN is checked by `VerifyApprover` (slow hash, 5 wrong PINs lock that approver for 15 minutes everywhere), must hold the permission with a limit that covers the change, and must not be the requester → `403 SELF_APPROVAL_NOT_ALLOWED`.
- A new price below the product's last cost needs `Pos.SellBelowCost` from the requester or the approver → else `403 BELOW_COST_NOT_ALLOWED`.
- Bounds at the edge: `ToUnitMinor` integer piasters 0–15 digits, `ReasonCode` from the tenant's list, `Note` ≤ 200 characters → else `400 VALIDATION_FAILED`.
- One `AuditLogs` row per override with before and after (`backend/data/audit-log.md`), in the same transaction.

### Standard — adds

- `OverrideLimits (TenantId, RoleId, MaxDiscountBps, MaxLineAmountMinor, MaxShiftAmountMinor)`; a user's limit is the largest of his roles. Price increases on open-price items stay within the item's `MinPriceMinor`–`MaxPriceMinor`.
- Per-shift cap: `UPDATE "Shifts" SET "OverrideTotalMinor" = "OverrideTotalMinor" + $d WHERE "Id" = $s AND "Status" = 'Open' AND "OverrideTotalMinor" + $d <= $cap RETURNING`; no row → approval required.
- A manual basket discount is allocated to lines by gross with the remainder on the last line, each line gets `DiscountMinor` and the same override row per line, so returns refund the real share (`domains/commerce/returns.md`).
- Overridden lines are excluded from automatic promotions unless the owner says otherwise, so a manual price never stacks with an offer.
- `ShelfPriceMismatch` overrides also enqueue a label-fix task for the branch (`domains/retail/branch-pricing.md`), keyed `(BranchId, ProductId, BusinessDate)`.
- Reports: overrides by cashier, approver, reason and amount per business date; the same approver approving one cashier above N times a day is flagged.

### Advanced — adds

- Remote approval: the till creates a pending request, the manager approves in his app (`backend/workflows/approvals.md`); the request expires in 2 minutes.
- Anomaly alerts on a cashier's override share of sales against the branch median.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cashier limit 10%, override 8% on a 50.00 item | Applied, `ApprovedBy` NULL, audit row written |
| Override 25% without approver | `403 APPROVAL_REQUIRED` with `Details: { RequiredBps: 2500 }`, line unchanged |
| Same request with a manager PIN that covers 30% | Applied, `ApprovedBy` = manager |
| Cashier types his own PIN as approver | `403 SELF_APPROVAL_NOT_ALLOWED` |
| Wrong PIN five times | Approver locked 15 minutes on every till; `401` meanwhile |
| New price 30.00, last cost 34.00, nobody holds `Pos.SellBelowCost` | `403 BELOW_COST_NOT_ALLOWED` |
| Shelf label 45.00, system 49.00 | Override with `ShelfPriceMismatch`, label-fix task created once per day per product |
| Price set to 0 (free item) | Needs an approver whose `MaxDiscountBps` is 10000; reason required |
| Override on a closed sale's line | `409 ORDER_NOT_OPEN`; refund flow instead |
| Body carries `Approved: true`, or a line id of another branch | Flag ignored (limit still enforced); foreign line → `404 LINE_NOT_FOUND` |
| Data at 100×: 300 branches, 40,000 overrides a month | Index `(TenantId, BranchId, CreatedAt)`; the report aggregates per business date; no scan of order lines |
| Twice / parallel: two tills override one line of a shared basket | Order row locked; the second sees `UnitPriceMinor` ≠ its `ExpectedUnitMinor` → `409 EDIT_CONFLICT` with the current price |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function OverrideLinePrice(Ctx: TPosCtx, Req: { OrderId: string; OrderLineId: string; ToUnitMinor: bigint; ExpectedUnitMinor: bigint; ReasonCode: string; Approver?: { UserId: string; Pin: string } }, Limits: { Of: (UserId: string) => Promise<{ MaxBps: bigint; BelowCost: boolean }>; Cost: (ProductId: string) => Promise<bigint | null> }) {
  if (!Ctx.Permissions.has("Pos.PriceOverride")) throw new AppError("FORBIDDEN", 403)
  if (Req.ToUnitMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ToUnitMinor", Code: "too_small" }])
  const Approver = Req.Approver ? await VerifyApprover(Ctx.TenantId, Req.Approver.UserId, Req.Approver.Pin, "Pos.PriceOverride") : null
  if (Approver && Approver.Id === Ctx.UserId) throw new AppError("SELF_APPROVAL_NOT_ALLOWED", 403)
  const Own = await Limits.Of(Ctx.UserId)
  const ByApprover = Approver ? await Limits.Of(Approver.Id) : null
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select({ Status: Orders.Status, ShiftId: Orders.ShiftId }).from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.BranchId, Ctx.BranchId), eq(Orders.Id, Req.OrderId))).for("update")
    if (!Order) throw new AppError("LINE_NOT_FOUND", 404)
    if (Order.Status !== "Open") throw new AppError("ORDER_NOT_OPEN", 409)
    const [Line] = await Tx.select().from(OrderLines)
      .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.OrderId, Req.OrderId), eq(OrderLines.Id, Req.OrderLineId), eq(OrderLines.Status, "Active")))
    if (!Line) throw new AppError("LINE_NOT_FOUND", 404)
    if (Line.UnitPriceMinor !== Req.ExpectedUnitMinor) throw new AppError("EDIT_CONFLICT", 409, { UnitPriceMinor: String(Line.UnitPriceMinor) })
    const CutBps = Req.ToUnitMinor >= Line.ListPriceMinor ? 0n : ((Line.ListPriceMinor - Req.ToUnitMinor) * 10_000n + Line.ListPriceMinor - 1n) / Line.ListPriceMinor
    if (CutBps > Own.MaxBps && !(ByApprover && CutBps <= ByApprover.MaxBps)) throw new AppError("APPROVAL_REQUIRED", 403, { RequiredBps: Number(CutBps) })
    const Cost = await Limits.Cost(Line.ProductId)
    if (Cost !== null && Req.ToUnitMinor < Cost && !Own.BelowCost && !ByApprover?.BelowCost) throw new AppError("BELOW_COST_NOT_ALLOWED", 403)
    const [Ov] = await Tx.insert(PriceOverrides).values({ TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, OrderId: Req.OrderId, OrderLineId: Line.Id, FromUnitMinor: Line.UnitPriceMinor, ToUnitMinor: Req.ToUnitMinor, ReasonCode: Req.ReasonCode, RequestedBy: Ctx.UserId, ApprovedBy: Approver?.Id ?? null, ShiftId: Order.ShiftId }).returning({ Id: PriceOverrides.Id })
    const Amounts = LineAmounts(Req.ToUnitMinor, Line.Quantity, Line.UnitFactor, Line.DiscountMinor, Line.VatBps)
    await Tx.update(OrderLines).set({ UnitPriceMinor: Req.ToUnitMinor, PriceSource: "Override", PriceOverrideId: Ov.Id, ...Amounts })
      .where(and(eq(OrderLines.TenantId, Ctx.TenantId), eq(OrderLines.Id, Line.Id)))
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "Pos.PriceOverride", EntityType: "OrderLine", EntityId: Line.Id, Changes: { UnitPriceMinor: [String(Line.UnitPriceMinor), String(Req.ToUnitMinor)], ApprovedBy: Approver?.Id ?? null } })
    await RecalculateRetailOrder(Tx, Ctx.TenantId, Req.OrderId)
  })
}
```

`Cost` returns the last cost per sale unit (piece or kg), the unit `UnitPriceMinor` is in; `Limits.Of` returns the largest `MaxDiscountBps` of the user's roles and whether one grants `Pos.SellBelowCost`. The per-shift cap `UPDATE` from the rules runs before the insert; it is left out for space. `VerifyApprover` is the one from `domains/restaurants/voids-refunds.md`, called with the override permission.

Other stacks: any ORM; the approval and limit checks must live in the same server call that changes the line.

## Verify

- [ ] `[M]` An override above the cashier's limit without a PIN returns 403 and leaves the line unchanged.
- [ ] `[M]` Self-approval and a forged `Approved` flag both fail.
- [ ] `[M]` Every override has one `PriceOverrides` row and one audit row in the same transaction.
- [ ] `[S]` The per-shift cap stops the override that would pass it; two parallel overrides cannot both slip under it.
- [ ] `[S]` A returned overridden item refunds the overridden price, not the list price.
- [ ] `[A]` A remote approval older than 2 minutes cannot be used.

## Pitfalls

- **Overwriting `UnitPriceMinor` without keeping the list price** → no override report, theft invisible → keep both plus the override row.
- **PIN checked on the till only** → a modified client approves itself → server check.
- **Manual discount as one order-level number** → wrong refunds on partial returns → allocate per line.
- **Percent limit computed with floats** → 9.999% passes a 10% limit inconsistently → integer basis points rounded up.

## Related

`domains/retail/pos-sale-flow.md` · `domains/restaurants/voids-refunds.md` · `backend/auth/rbac.md` · `backend/workflows/approvals.md` · `backend/data/audit-log.md` · `domains/retail/pos-promotions.md`
