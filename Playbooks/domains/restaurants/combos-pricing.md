# Combo and meal pricing

- **Situation:** meals and combos (وجبة: burger + fries + drink at one price), "خلي البطاطس لارج" upcharges, family boxes, "any 2 pizzas for 300", item sales reports that must show how many fries were sold and for how much, refunding only the drink from a meal, a component that is out of stock, a combo priced higher than its parts, VAT when a combo mixes items with different tax treatment.
- **Skip when:** the menu structure itself (combo slots, child lines for the kitchen and recipes) is all that is asked: `domains/restaurants/menu-modifiers.md`; retail bundles with stock BOMs: `domains/commerce/bundles-kits.md`.
- **Decision:** the combo line is priced on the server like any item (branch, channel and scheduled price plus slot upcharges) and its net amount is allocated to the child lines in proportion to each chosen component's standalone price snapshotted at that moment, in integer piasters with the remainder on the last child; service, VAT, item reports, voids and refunds read the children's allocations, never today's prices. Allocation basis, where upcharges land, how a broken combo re-prices and stacking with promotions are the owner's rules when stated; server-side pricing, exact allocation and snapshots are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed meals, children at price 0 for the kitchen, reports by combo only |
| Standard | Slot choices with upcharges, allocation to children, per-component refunds, 86 handling, item-level sales reports |
| Advanced | Mix-and-match deals across lines, components with different VAT treatment, aggregator combos mapped to ours |

## Rules

### Minimum — always, never cut

- The client sends the combo item id and one choice per slot (with its modifiers); the server validates each choice against the slot's allowed items and min/max, and prices the combo; any price in the body is ignored (`domains/restaurants/menu-modifiers.md`).
- Each chosen component is a child `OrderLines` row (`ParentLineId`) with `NameSnapshot`, `StandalonePriceMinor` (its own branch price at that instant) and `AllocatedMinor`; the parent carries `UnitPriceMinor` (combo price + upcharges).
- Allocation: `floor(Net × Standalone_i ÷ ΣStandalone)` for every child but the last, which takes the remainder, so `SUM(AllocatedMinor) = parent net` exactly (`backend/data/money.md`); all standalone prices 0 → split by count.
- Totals, service and VAT come from the parent's net as for any line (`domains/restaurants/pos-orders.md`); children never add to the bill.
- A combo is offered only if every required slot has at least one available choice in the branch; otherwise the combo itself is unavailable (86), never sold with a silently missing part.

### Standard — adds

- Upcharges (large fries +10.00) are part of the parent net and allocated with the rest by default; the owner may assign each upcharge to the child that caused it, then allocate the base over all children. One rule, stated in code.
- Substitution: when a choice is 86'd, the waiter picks another item of the same slot; its own upcharge or downcharge applies and the allocation is recomputed for that line before sending; after sending, a change is void + re-add (`domains/restaurants/kitchen-tickets.md`).
- Partial void or refund of one component (the drink was spilled): refund = that child's `AllocatedMinor` plus its share of service and VAT from the stored per-line allocation (`domains/restaurants/voids-refunds.md`); the rest of the meal is untouched. Removing a required component before sending re-prices by the owner's rule (default: void the whole combo and re-add the items alone).
- Reports: item sales count children with their allocations; combo sales count parents; neither double-counts revenue (report one level per view).
- Order discounts and promotions are allocated to the parent first, then flow to children with the same remainder rule; combos are excluded from item-level promotions unless the promotion says so (`domains/commerce/promotions-pricing-rules.md`).
- Saving a combo whose price exceeds the sum of its cheapest choices' standalone prices raises a warning to the menu admin.

### Advanced — adds

- Mix-and-match deals ("any 2 pizzas for 300.00") are deal rules applied to qualifying lines at add time; the deal price is allocated over the participating lines by standalone price and the participating line ids are stored, so removing one line re-evaluates the deal in the same transaction.
- Components with different tax treatment: VAT is computed per child on its allocation at the child's dated rate (`domains/billing/vat-egypt.md`), rates confirmed by the owner's accountant.
- Aggregator combos arrive as one item with sub-items; they are mapped to our combo, totals kept as charged, and allocated with our standalone prices (`integrations/delivery-aggregators-talabat.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Meal 150.00: burger (standalone 110.00), fries (40.00), cola (25.00) | Allocations 94.28, 34.28, 21.44; sum exactly 150.00, remainder on the cola |
| Large fries upcharge +10.00 | Parent net 160.00; fries standalone is the large price; allocation recomputed over the new weights |
| Customer returns only the cola | Refund = cola's allocation plus its service and VAT shares; burger and fries untouched |
| Cola 86'd in the branch, slot has juice at +5.00 | Waiter substitutes juice; parent net 155.00; allocation recomputed |
| Every drink 86'd | Combo shown as unavailable; adding it → `409 COMBO_UNAVAILABLE` |
| Tampered request picks a dessert in the drink slot or another tenant's item id | `400 MODIFIER_NOT_ALLOWED` / slot choice rejected; foreign ids are simply not found in the tenant's slot rows |
| Menu price of fries changes after the order | Stored `StandalonePriceMinor` and `AllocatedMinor` unchanged; reports stay as sold |
| "2 pizzas for 300.00", one pizza voided before send | Deal removed in the same transaction; the remaining pizza re-priced at its own price |
| Data at 100×: 5,000 combo lines an hour across branches, item report for a month | Children indexed `(OrderId)` and reported from daily item rollups by `BusinessDate`; allocation is pure CPU at add time, never at report time |
| Twice / parallel: two waiters substitute the same combo's drink at once | Line edits are guarded by `SentAt IS NULL` and the order row lock; the second sees the first substitution and applies on top, or gets `409 LINE_ALREADY_SENT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AllocateCombo(NetMinor: bigint, Children: { ItemId: string; StandalonePriceMinor: bigint }[]) {
  if (Children.length === 0) throw new AppError("COMBO_EMPTY", 400)
  const Weights = Children.map((C) => C.StandalonePriceMinor)
  const Sum = Weights.reduce((S, W) => S + W, 0n)
  const Parts = Sum === 0n
    ? Children.map(() => NetMinor / BigInt(Children.length))
    : Weights.map((W) => (NetMinor * W) / Sum)
  Parts[Parts.length - 1] = NetMinor - Parts.slice(0, -1).reduce((S, P) => S + P, 0n)
  return Children.map((C, I) => ({ ...C, AllocatedMinor: Parts[I] }))
}

export async function AddComboLine(Tx: TTx, TenantId: string, OrderId: string, Combo: TPricedCombo) {
  const [Parent] = await Tx.insert(OrderLines).values({
    TenantId, OrderId, ItemId: Combo.ItemId, NameSnapshot: Combo.Name, UnitPriceMinor: Combo.PriceMinor, Quantity: 1, Status: "Active",
  }).returning({ Id: OrderLines.Id })
  const Children = AllocateCombo(Combo.PriceMinor, Combo.Choices)
  await Tx.insert(OrderLines).values(Children.map((C, I) => ({
    TenantId, OrderId, ParentLineId: Parent.Id, ItemId: C.ItemId, NameSnapshot: Combo.Choices[I].Name,
    UnitPriceMinor: 0n, StandalonePriceMinor: C.StandalonePriceMinor, AllocatedMinor: C.AllocatedMinor, Quantity: 1, Status: "Active",
  })))
  return Parent.Id
}
```

`TPricedCombo` is built by the server from the tenant's combo slots and branch prices after `ValidateSelections` (`domains/restaurants/menu-modifiers.md`); `PriceMinor` includes upcharges. A quantity of 3 meals is three parent lines or one parent with quantity 3 and allocations per unit; pick one in the project and keep it. `RecalculateOrder` sums parents only, since children carry `UnitPriceMinor = 0`.

## Verify

- [ ] `[M]` Allocations always sum exactly to the parent net for random prices and 2–8 children.
- [ ] `[M]` Children never change the order total; tampered slot choices are rejected.
- [ ] `[S]` Refunding one component refunds its allocation and tax share only.
- [ ] `[S]` A combo with an all-86'd required slot cannot be added.
- [ ] `[A]` Voiding one line of a mix-and-match deal re-prices the rest in the same transaction.

## Pitfalls

- **Children at price 0 in item reports** → fries "sold" for nothing, burgers over-valued → allocations.
- **Allocating by today's menu prices at report time** → history changes every price edit → snapshot at add time.
- **Refunding a component at its standalone price** → refund larger than what the customer paid for it → allocation.

## Related

`domains/restaurants/menu-modifiers.md` · `domains/restaurants/pos-orders.md` · `domains/restaurants/voids-refunds.md` · `domains/commerce/bundles-kits.md` · `domains/commerce/promotions-pricing-rules.md` · `backend/data/money.md`
