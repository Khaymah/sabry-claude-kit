# Split bills

- **Situation:** "قسم الحساب" at the table: equal split between 3 friends, each pays what they ate, by seat, one shisha shared by three, custom amounts ("انا هدفع 500 والباقي عليهم"), one pays by card and two in cash, an item added after two people already paid, a void after someone paid, two terminals taking payment for the same table.
- **Skip when:** each guest has their own check from the start (seat checks in `domains/restaurants/pos-orders.md`); moving whole lines to another check is the item split of `domains/restaurants/pos-orders.md` (`MoveLines`) and needs no shares.
- **Decision:** a split is a versioned `SplitSets` row with `SplitShares` computed on the server from the order's stored total minus what is already paid, in integer piasters, so the shares always sum to the bill exactly with the remainder assigned explicitly (default: last share); each share is paid by a guarded `Open → Paid` update, any change to the order supersedes the unpaid shares and re-splits only the remaining amount, and the order closes through the normal guarded close when the active set has no open share. Remainder placement, rounding, split modes and codes are the owner's or the project's when stated; server-side amounts, the exact sum and the guarded share payment are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Equal split or custom amounts, each share paid once |
| Standard | Split by items or seats with shared items, mixed tenders, re-split after changes, two terminals |
| Advanced | Pay-at-table from phones per share, per-share tips, per-share e-receipts if the accountant requires them |

## Rules

### Minimum — always, never cut

- `SplitSets (TenantId, OrderId, Version, Mode, Status)` with one `Active` set per order (partial unique `(TenantId, OrderId) WHERE "Status" = 'Active'`), `SplitShares (TenantId, SetId, OrderId, ShareNo, Label, AmountMinor, Status, PaymentId)`, statuses `Open`, `Paid`, `Superseded`.
- The split base is `Remaining = Order.TotalMinor − already paid`, read with the order row locked; service charge and VAT are already inside `TotalMinor` (`domains/restaurants/pos-orders.md`), so shares never recompute tax.
- Equal: `floor(Remaining ÷ N)` per share and the remainder on the last (owner may pick the first); custom amounts must be positive integers summing exactly to `Remaining`, else `400 SPLIT_SUM_MISMATCH`; 2–20 shares.
- The set is written only if `SUM(AmountMinor) = Remaining`, checked in the same transaction; a mismatch is a bug and aborts.
- Paying a share: `UPDATE "SplitShares" SET "Status" = 'Paid', "PaymentId" = $p WHERE "Id" = $s AND "TenantId" = $t AND "Status" = 'Open' RETURNING` in the payment's transaction; no row → `409 SHARE_ALREADY_PAID`. The payment amount equals the share's `AmountMinor` (cash may exceed it, change recorded per `domains/restaurants/cash-drawer-shifts.md`).
- Share and order ids come from the waiter's branch scope; another branch's or tenant's id is `404`.

### Standard — adds

- By items: each line's total is its net plus its per-line service and VAT as `RecalculateOrder` computed them, so per-line totals add up to the order total; a share is the sum of its lines. An order-level discount is allocated over lines in proportion to their net, remainder on the last line.
- Shared item ("shisha for 3"): the line's total is split into equal parts across the chosen shares, remainder on the last; the line itself stays one line for the kitchen and stock.
- By seat: lines carry `SeatNo`; lines without a seat are shared equally across seats.
- Any line added, voided or re-priced while a set is active: in the same transaction the set becomes `Superseded`, its `Open` shares too, paid shares keep their payments, and the UI asks for a new split of the new `Remaining`.
- If a void makes paid exceed the new total, the order shows a negative remaining; the difference goes back through a refund with approval (`domains/restaurants/voids-refunds.md`), never by editing a paid share.
- Tips and per-share service waivers are not part of a share's amount (`domains/restaurants/tips-service-charge.md`).
- When the active set has no `Open` share, the order closes through the guarded close of `domains/restaurants/pos-orders.md` (payments ≥ total), receipt number taken there.
- Whether each share needs its own tax receipt or e-receipt, or one receipt per order with payment slips per share, is a dated rule confirmed with the owner's accountant (`domains/restaurants/receipts.md`).

### Advanced — adds

- Pay at table from a phone: each share has an opaque token; the gateway amount is the share's stored amount (`domains/payments-egypt/gateway-checkout.md`), confirmed by callback through the same guarded share update.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bill 1,000.00 split equally in 3 | 333.33, 333.33, 333.34; sum 1,000.00 |
| Custom 500.00 + 300.00 on a 900.00 bill | `400 SPLIT_SUM_MISMATCH`; `Details` carries `RemainingMinor` 900.00 and `MissingMinor` 100.00 |
| Shisha 150.00 shared by 3 plus own items | Each of the 3 shares gets 50.00 of the shisha; a 100.00 shisha gives 33.33, 33.33, 33.34 |
| Two of three shares paid, waiter adds a dessert 60.00 | Set superseded; remaining = old third share + 60.00; new split among the unpaid guests |
| Two shares paid, a 90.00 item voided with approval | Remaining becomes −90.00 → refund flow for 90.00 to one paid share's tender; paid shares unchanged |
| Card share of 333.34 declined at the terminal | Share stays `Open`; no payment row; another tender can pay it |
| Order discount 10% with split by items | Discount allocated over lines by net, remainder on the last line; shares still sum to the total |
| Waiter of branch A pays a share id of branch B | `404 SHARE_NOT_FOUND`; nothing paid |
| Data at 100×: 400 split orders an hour per branch, 20 shares max each | One set and ≤ 20 share rows per split, read by `(TenantId, OrderId)`; no history scan; superseded sets kept for audit and archived with the order |
| Twice / parallel: two terminals take payment for share 2 at once | Guarded `Open → Paid`: one succeeds, the other gets `409 SHARE_ALREADY_PAID` and the second terminal voids its card charge or hands the cash back |
| Twice / parallel: a share is paid while another waiter re-splits | Both lock the order row first; whichever is second sees the other's result (new set or new paid amount) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SplitEqual(Total: bigint, N: number) {
  const Part = Total / BigInt(N)
  return Array.from({ length: N }, (_, I) => (I === N - 1 ? Total - Part * BigInt(N - 1) : Part))
}

export function SplitByWeights(Total: bigint, Weights: bigint[]) {
  const Sum = Weights.reduce((S, W) => S + W, 0n)
  if (Sum === 0n) return SplitEqual(Total, Weights.length)
  const Parts = Weights.map((W) => (Total * W) / Sum)
  Parts[Parts.length - 1] = Total - Parts.slice(0, -1).reduce((S, P) => S + P, 0n)
  return Parts
}

export async function CreateSplit(Ctx: TPosCtx, OrderId: string, Mode: "Equal" | "Amounts", Input: { N?: number; Amounts?: bigint[] }) {
  return db.transaction(async (Tx) => {
    const [O] = await Tx.select().from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), inArray(Orders.BranchId, Ctx.BranchIds), eq(Orders.Id, OrderId), eq(Orders.Status, "Open"))).for("update")
    if (!O) throw new AppError("ORDER_NOT_FOUND", 404)
    const Remaining = O.TotalMinor - (await PaidSoFar(Tx, Ctx.TenantId, OrderId))
    if (Remaining <= 0n) throw new AppError("NOTHING_TO_SPLIT", 409)
    const N = Mode === "Equal" ? Input.N ?? 0 : Input.Amounts?.length ?? 0
    if (!Number.isInteger(N) || N < 2 || N > 20) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Shares", Code: "out_of_range", Params: { Min: 2, Max: 20 } }])
    const Parts = Mode === "Equal" ? SplitEqual(Remaining, N) : Input.Amounts!
    const Sum = Parts.reduce((S, P) => S + P, 0n)
    if (Parts.some((P) => P <= 0n) || Sum !== Remaining) throw new AppError("SPLIT_SUM_MISMATCH", 400, [{ Field: "Amounts", Code: "sum_mismatch", Params: { RemainingMinor: Remaining.toString(), MissingMinor: (Remaining - Sum).toString() } }])
    const Old = await Tx.update(SplitSets).set({ Status: "Superseded" })
      .where(and(eq(SplitSets.TenantId, Ctx.TenantId), eq(SplitSets.OrderId, OrderId), eq(SplitSets.Status, "Active"))).returning({ Id: SplitSets.Id, Version: SplitSets.Version })
    if (Old.length) await Tx.update(SplitShares).set({ Status: "Superseded" })
      .where(and(eq(SplitShares.TenantId, Ctx.TenantId), eq(SplitShares.SetId, Old[0].Id), eq(SplitShares.Status, "Open")))
    const [Set] = await Tx.insert(SplitSets).values({ TenantId: Ctx.TenantId, OrderId, Version: (Old[0]?.Version ?? 0) + 1, Mode, Status: "Active" }).returning()
    await Tx.insert(SplitShares).values(Parts.map((AmountMinor, I) => ({ TenantId: Ctx.TenantId, SetId: Set.Id, OrderId, ShareNo: I + 1, AmountMinor, Status: "Open" })))
    return { SetId: Set.Id, Parts }
  })
}
```

`PaidSoFar` sums the order's payments net of change. The functions that add or void lines call the same "supersede" step inside their own transaction, under the same order lock. `SplitByWeights` serves item, seat and shared-item splits (weights are per-line totals), with the remainder on the last part.

## Verify

- [ ] `[M]` For 1,000 random totals and N from 2 to 20, every split sums exactly to the total.
- [ ] `[M]` Custom amounts that do not sum to the remaining amount are rejected with the remaining amount.
- [ ] `[S]` Adding a line after two shares are paid supersedes only the open shares and re-splits the new remainder.
- [ ] `[S]` Two parallel payments of one share produce one payment and one `409`.
- [ ] `[A]` A phone payment for a share confirms through the same guarded update as the POS.

## Pitfalls

- **Splitting with `Total / 3` in floats and rounding each** → 999.99 or 1,000.01 collected → integer split with an explicit remainder.
- **Recomputing VAT per share** → shares that do not add up to the tax receipt → split the stored total.
- **Editing a paid share after a void** → drawer and card totals no longer match payments → refund row.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/voids-refunds.md` · `domains/restaurants/tips-service-charge.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/receipts.md` · `backend/data/money.md`
