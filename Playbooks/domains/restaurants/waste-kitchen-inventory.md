# Kitchen waste (هالك المطبخ)

- **Situation:** recording kitchen waste: spoiled vegetables, expired sauce, a dropped tray, the night's leftover rice and bread (overproduction), a returned plate, staff meals, "الهالك بيتكتب في كشكول ومحدش بيراجعه", food cost that does not match the counts, waste by shift or cook, a big waste entry that needs the manager.
- **Skip when:** waste generated automatically by voids after preparation and re-fires (`domains/restaurants/kitchen-tickets.md` and `domains/restaurants/recipes-stock.md` already post those); warehouse damage and write-offs with destruction committees (`domains/inventory/scrap-write-offs.md`).
- **Decision:** manual waste is a `WasteEntries` document per branch and business date with lines by ingredient, prepared item or menu item and a reason code; posting expands menu items through their current recipe version into ingredient `Waste` movements on the branch stock ledger at the moment of entry (the food is already gone), each referencing the entry line so a retry posts once, with the cost snapshotted at the moving average; entries above a value threshold are flagged for manager review, and a rejected entry is reversed only by a compensating adjustment. Reasons, thresholds, review rules and the staff-meal treatment are the owner's when stated; movements instead of edits, the ledger's guard on manual decrements, the branch scope and cost snapshots are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, waste typed per ingredient with a reason |
| Standard | Menu-item and prepared-item waste through recipes, end-of-day waste sheet, value review, waste reports |
| Advanced | Prep labels with use-by times, waste targets per branch, photos for high-value lines |

## Rules

### Minimum — always, never cut

- `WasteEntries (TenantId, BranchId, BusinessDate, EnteredBy, Status, ReviewStatus, SheetKey)` and `WasteLines (EntryId, Kind, RefId, Quantity, Reason, RecipeId, CostMinor)`, `Kind` in `Ingredient`, `Prepared`, `MenuItem`; reasons `Spoiled`, `Expired`, `Dropped`, `Overproduction`, `Returned`, `StaffMeal`, `Training`, `Other` (with a note).
- Quantities are positive integers in base units for ingredients and prepared items, whole portions for menu items, under a per-line ceiling; 1–100 lines per entry; note ≤ 200 characters plain text.
- Posting writes one `StockMovements` row per ingredient with `Reason = 'Waste'`, `ReferenceType = 'WasteLine'`, `ReferenceId` = the line id, in the same transaction as the entry (`domains/inventory/stock-ledger.md`); the ledger's unique key makes a replayed line a no-op, and an ad-hoc entry takes an `Idempotency-Key` so a double tap does not create a second entry (`backend/reliability/idempotency.md`).
- Manual waste keeps the stock guard: wasting more than on hand → `409 OUT_OF_STOCK` with the ingredient; a negative row (sales-first) means a count is due first (`domains/inventory/stock-counts.md`), never a silent negative from waste.
- The branch comes from the user's scope; another branch's or tenant's ingredient or entry id → `404`.
- Posted entries are never edited or deleted; corrections are a reversing `Adjustment` movement referencing the line, with actor and reason (`backend/data/audit-log.md`).

### Standard — adds

- Menu-item waste ("3 burgers made and not sold") expands through the item's current recipe version plus no modifiers; the `RecipeId` used is stored on the line (`domains/restaurants/recipes-stock.md`).
- Prepared items (sauces, dough, cooked rice) are ingredients produced by `Production` movements; wasting them removes the prepared item, not its raw inputs.
- Cost: `CostMinor` = quantity × the branch moving average at posting, rounded half-up once per line and snapshotted; reports never revalue past waste. With stock valuation on, waste issues through `IssueAtAverage` of `domains/inventory/inventory-valuation.md` instead of `MoveStock`.
- Review: an entry whose total cost exceeds the branch threshold (default 500.00 EGP) gets `ReviewStatus = 'Pending'`; a manager (not the person who entered it) approves or rejects with a note; rejection posts a reversing adjustment only if the manager confirms the goods still exist, otherwise it records the loss as disputed.
- End-of-day sheet: one entry per branch and business date with `SheetKey = 'EOD'`, unique `(TenantId, BranchId, BusinessDate, SheetKey)`, so closing the day twice does not double the overproduction waste.
- `StaffMeal` lines post as their own reason so food-cost reports show staff meals apart from waste.
- Reports by reason, item, shift and user, as quantity, cost and % of the day's food cost; the variance report of `domains/restaurants/recipes-stock.md` includes these movements.

### Advanced — adds

- Prep labels: prepared batches get `PreparedAt` and `UseBy` (from a shelf-life row); a list of batches past `UseBy` is the waste checklist, and use-by is compared in `Africa/Cairo`.
- Waste targets per branch (% of food cost) with alerts when a week exceeds them.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 3 unsold burgers wasted at closing | Expanded through the current recipe: beef, buns, onion `Waste` movements referencing each line; cost snapshotted |
| Recipe changed this afternoon | The current version at posting is used and stored on the line |
| Waste 2,000 g tomatoes with 1,500 g on hand | `409 OUT_OF_STOCK`; the cook counts tomatoes first, then posts |
| End-of-day sheet submitted twice (double tap or two tablets) | Unique `(TenantId, BranchId, BusinessDate, SheetKey)`: one entry, one set of movements |
| Waste entry of 1,200.00 EGP by a cook | Posted at once; flagged `Pending`; the manager reviews; the cook cannot approve his own entry (`403 SELF_APPROVAL_NOT_ALLOWED`) |
| Manager rejects a "spoiled" 8 kg of beef and finds it in the fridge | Reversing adjustment of 8,000 g, audited; the original entry stays |
| Business at 01:30 with the shift still open | `BusinessDate` from the open shift, not the calendar |
| Cook of branch A posts waste of a branch B ingredient id | `404`; nothing posted |
| Data at 100×: 300 branches, 40 waste lines a day each | One entry per sheet, movements inserted in one statement per entry, stock rows locked in `ProductId` order; reports aggregate from movements by `(BranchId, BusinessDate, Reason)` |
| Twice / parallel: two cooks waste the last 500 g of cream at once | Guarded decrements: one succeeds, the other gets `409 OUT_OF_STOCK` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostWasteEntry(Ctx: TPosCtx, BusinessDate: string, SheetKey: string | null, Lines: TWasteInput[]) {
  if (Lines.length < 1 || Lines.length > 100 || Lines.some((L) => !Number.isSafeInteger(L.Quantity) || L.Quantity < 1 || L.Quantity > 1_000_000)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Entry] = await Tx.insert(WasteEntries).values({ TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, BusinessDate, SheetKey, EnteredBy: Ctx.UserId, Status: "Posted", ReviewStatus: "None" })
      .onConflictDoNothing().returning()
    if (!Entry) return null
    const Expanded = (await ExpandWaste(Tx, Ctx.TenantId, Ctx.BranchId, Lines)).map((L) => ({ ...L, Id: crypto.randomUUID() }))
    await Tx.insert(WasteLines).values(Expanded.map((L) => ({ Id: L.Id, TenantId: Ctx.TenantId, EntryId: Entry.Id, Kind: L.Kind, RefId: L.RefId, Quantity: L.Quantity, Reason: L.Reason, RecipeId: L.RecipeId, CostMinor: L.CostMinor })))
    const Moves = Expanded.flatMap((L) => L.Ingredients.map((G) => ({ LineId: L.Id, IngredientId: G.IngredientId, QtyBase: G.QtyBase })))
    for (const M of Moves.sort((A, B) => A.IngredientId.localeCompare(B.IngredientId))) {
      await MoveStock(Tx, { TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, ProductId: M.IngredientId, Delta: -M.QtyBase, Reason: "Waste", ReferenceType: "WasteLine", ReferenceId: M.LineId, UserId: Ctx.UserId })
    }
    const Total = Expanded.reduce((S, L) => S + L.CostMinor, 0n)
    if (Total > (await ReviewThreshold(Tx, Ctx.TenantId, Ctx.BranchId))) {
      await Tx.update(WasteEntries).set({ ReviewStatus: "Pending" }).where(and(eq(WasteEntries.TenantId, Ctx.TenantId), eq(WasteEntries.Id, Entry.Id)))
      await Enqueue(Tx, Ctx.TenantId, "Waste.ReviewNeeded", { EntryId: Entry.Id })
    }
    return Entry
  })
}
```

`ExpandWaste` loads ingredients, prepared items and current recipes through the tenant filter (`404` for a foreign id), merges per line and ingredient, and computes `CostMinor` from the branch average cost. `MoveStock` applies the guarded decrement and throws `409 OUT_OF_STOCK`, rolling back the entry. An entry with `SheetKey = null` is a normal ad-hoc entry; the unique index only applies when `SheetKey` is set. Moves are applied in ingredient order so parallel entries never deadlock.

## Verify

- [ ] `[M]` Wasting more than on hand is refused and leaves no entry.
- [ ] `[M]` Posting the same end-of-day sheet twice creates one entry and one set of movements.
- [ ] `[S]` A menu-item waste line produces movements matching its recipe version.
- [ ] `[S]` An entry above the threshold is flagged and cannot be approved by its author.
- [ ] `[A]` Batches past `UseBy` appear on the next morning's waste checklist.

## Pitfalls

- **Waste kept in a notebook or a free-text field** → food-cost variance with no explanation → posted movements with reasons.
- **Waiting for approval before posting physically gone food** → stock shows food that does not exist → post at entry, review afterwards.
- **Editing a waste line to fix a typo** → the ledger and the entry disagree → reversing adjustment.

## Related

`domains/restaurants/recipes-stock.md` · `domains/restaurants/kitchen-tickets.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/scrap-write-offs.md` · `domains/inventory/stock-counts.md` · `domains/restaurants/central-kitchen-transfers.md`
