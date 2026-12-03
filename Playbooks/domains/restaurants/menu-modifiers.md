# Menu, modifiers and branch prices

- **Situation:** restaurant menu setup: items with sizes, modifier groups (اضافات: extra cheese, no onion, choose a sauce), required choices with min/max, combos and meals (وجبة), different prices per branch, happy-hour or delivery prices, "السعر اتغير والاوردر اتحسب غلط".
- **Skip when:** a retail catalogue with variants but no modifiers or combos: the project's product model is enough.
- **Decision:** the server validates every selection against the item's modifier groups (membership, min, max, availability in the branch) and prices the line itself at add time from the branch price in force at that instant; the order line stores a snapshot of names, prices and modifiers, so later menu changes never touch it. Rounding, price precedence and combo rules the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, items with a few optional add-ons |
| Standard | Required choices, combos, several branches with different prices, scheduled prices |
| Advanced | Aggregator menus (Talabat, Elmenus), menu versions published to many terminals, nested modifiers |

## Rules

### Minimum — always, never cut

- `Items`, `ModifierGroups (MinSelect, MaxSelect)`, `Modifiers (GroupId, PriceDeltaMinor)`, `ItemModifierGroups (ItemId, GroupId, SortOrder)`; prices `bigint` piasters.
- The client sends `ItemId`, `Quantity` (integer 1–99), and `[{ ModifierId, Quantity }]` (at most 30 entries, each quantity 1–10). The server rejects (400) any modifier not in a group linked to the item, a group below `MinSelect` or above `MaxSelect` (counting modifier quantities), and any modifier unavailable in the branch.
- The line stores `NameSnapshot`, `UnitPriceMinor` (item + modifiers) and `OrderLineModifiers (LineId, ModifierId, NameSnapshot, PriceDeltaMinor, Quantity)`. Reports and receipts read the snapshot, never the live menu.
- A negative delta ("no cheese −5.00") is allowed; the line's unit price is floored at 0.

### Standard — adds

- Branch prices: `BranchItemPrices (BranchId, ItemId, PriceMinor, ValidFrom, ValidTo)` and the same for modifiers; resolution order: branch scheduled price → branch price → base price. The resolved source is stored on the line (`PriceSource`).
- Scheduled prices (happy hour, Ramadan iftar menu) are evaluated in `Africa/Cairo` local time at the moment the line is added.
- Channel prices (`DineIn`, `Takeaway`, `Delivery`) are a column on the price row; the order's channel picks it.
- Combo: an item of type `Combo` with component groups (`ComboSlots: Burger, Side, Drink`); each slot choice may carry an upcharge (large fries +10.00). Lines store components as child lines with price 0 (or their upcharge) so kitchen routing and recipes see each component (`domains/restaurants/kitchen-tickets.md`, `domains/restaurants/recipes-stock.md`).
- Out of stock (86) per branch: `BranchAvailability (BranchId, ItemId | ModifierId, Available)`; checked at add, not only hidden in the UI.
- Menu edits are versioned (`MenuVersion` increments on publish); terminals pull the version and the server accepts lines priced against the current version only, else `409 MENU_CHANGED` with the new version.

### Advanced — adds

- Nested modifiers (a modifier opening its own group) limited to 2 levels; validation is recursive with the same rules.
- Aggregator menus are generated from the same data with a channel price; external ids are mapped per aggregator, never reused as our ids.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Group "Sauce" min 1 max 2, none selected | `400 MODIFIER_REQUIRED` with the group id |
| Extra cheese chosen with quantity 3 in a group max 2 | `400 MODIFIER_MAX_EXCEEDED`; quantities count toward max |
| Modifier id from another item's group, or another tenant's modifier (tampered request) | `400 MODIFIER_NOT_ALLOWED`; groups are loaded through the tenant filter, so a foreign id is simply absent |
| 10,000 modifier entries or quantity 1e9 in one request | `400 VALIDATION_FAILED` (`too_big` on `Modifiers` or `Modifiers.N.Quantity`) before any lookup |
| Item price changed while a table's order is open | Existing lines keep the old snapshot; new lines get the new price |
| Happy hour 17:00–19:00 Cairo, line added 18:59:59, sent to kitchen 19:02 | Happy-hour price, decided at add time |
| Branch has no override for an item | Base price, `PriceSource = 'Base'` |
| Combo with large-fries upcharge | Combo price + 10.00; fries child line routed to the fryer station |
| "No onion" (−0.00) and "Extra sauce" (+5.00) on one burger | One line with two modifier snapshot rows; unit price item + 5.00 |
| Terminal with menu version 41, server at 42 | `409 MENU_CHANGED`; terminal refreshes and re-adds |
| Data at 100×: 2,000 items × 50 branches price rows | Index `(BranchId, ItemId, ValidFrom)`; terminals download a per-branch resolved menu snapshot, not rows per request |
| Twice / parallel: two admins publish menu changes at once | `MenuVersion` guarded increment: second gets `409 EDIT_CONFLICT` and re-applies on the latest |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function ValidateSelections(Groups: TGroupWithModifiers[], Picked: { ModifierId: string; Quantity: number }[]) {
  const ById = new Map(Groups.flatMap((G) => G.Modifiers.map((M) => [M.Id, { G, M }] as const)))
  const PerGroup = new Map<string, number>()
  if (Picked.length > 30) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Modifiers", Code: "too_big", Params: { Max: 30 } }])
  for (const [I, P] of Picked.entries()) {
    if (!Number.isInteger(P.Quantity) || P.Quantity < 1 || P.Quantity > 10) throw new AppError("VALIDATION_FAILED", 400, [{ Field: `Modifiers.${I}.Quantity`, Code: "invalid_value", Params: { Min: 1, Max: 10 } }])
    const Hit = ById.get(P.ModifierId)
    if (!Hit || !Hit.M.Available) throw new AppError("MODIFIER_NOT_ALLOWED", 400, { ModifierId: P.ModifierId })
    PerGroup.set(Hit.G.Id, (PerGroup.get(Hit.G.Id) ?? 0) + P.Quantity)
  }
  for (const G of Groups) {
    const N = PerGroup.get(G.Id) ?? 0
    if (N < G.MinSelect) throw new AppError("MODIFIER_REQUIRED", 400, { GroupId: G.Id })
    if (N > G.MaxSelect) throw new AppError("MODIFIER_MAX_EXCEEDED", 400, { GroupId: G.Id })
  }
  return Picked.map((P) => ({ ...ById.get(P.ModifierId)!.M, Quantity: P.Quantity }))
}

export function PriceLine(ItemPrice: bigint, Mods: { PriceDeltaMinor: bigint; Quantity: number }[]) {
  const Unit = Mods.reduce((S, M) => S + M.PriceDeltaMinor * BigInt(M.Quantity), ItemPrice)
  return Unit < 0n ? 0n : Unit
}
```

`Groups` is loaded for the item and branch through the tenant filter, with branch prices already resolved for the current Cairo time.

## Verify

- [ ] `[M]` Tampered modifier ids and over-max quantities return 400.
- [ ] `[M]` Changing an item's price leaves past and open lines unchanged.
- [ ] `[S]` Branch override, scheduled price and base price resolve in that order at the boundary minute.
- [ ] `[S]` A combo's components appear as child lines on kitchen tickets.
- [ ] `[A]` Publishing a menu bumps the version once; stale terminals get 409.

## Pitfalls

- **Trusting the client's line price** → anyone can sell at 1 piaster → price on the server.
- **Receipts joining the live menu** → old receipts show new names and prices → snapshots.
- **Combo as one line** → kitchen and stock never see the fries → child lines.
- **Happy hour checked in UTC** → wrong prices for 2–3 hours → Cairo local time.

## Related

`domains/restaurants/pos-orders.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/recipes-stock.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `domains/commerce/cart-checkout.md`
