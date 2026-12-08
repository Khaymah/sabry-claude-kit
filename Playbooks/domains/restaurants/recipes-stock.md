# Recipes and ingredient stock

- **Situation:** restaurant stock by ingredient per branch: recipes (ريسبي / مكونات الصنف) consumed when dishes are sold, modifiers that add or remove ingredients, prepared items (sauces, dough), waste (هالك), purchase units vs usage units, food cost %, theoretical vs actual usage, "المخزن بيقول عندنا لحمة والمطبخ خلصان".
- **Skip when:** the restaurant only tracks finished goods (bottled drinks): `domains/inventory/stock-ledger.md` alone covers it. This file builds on the stock ledger (movements, guarded updates, counts) and adds only recipe consumption.
- **Decision:** a menu item points to a versioned recipe of ingredient quantities in integer base units (grams, millilitres, pieces); at the deduction point (default: when lines are sent to the kitchen; overridable per project), one `Consumption` movement per ingredient is written to the branch's stock ledger from the recipe version in force, plus modifier deltas, and sales never fail because an ingredient would go negative; waste, re-fires and voids after preparation are their own movement reasons, and the gap between theoretical and counted stock is a report, not an automatic correction. The deduction point, negative-stock rule and units the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, finished goods and a few key ingredients |
| Standard | Recipes for the menu, modifiers with deltas, waste, per-branch stock, food-cost report |
| Advanced | Central kitchen producing for branches, sub-recipes, yields, average cost per branch |

## Rules

### Minimum — always, never cut

- Ingredient quantities are integers in a base unit (`g`, `ml`, `pc`); a purchase unit (`Box 12 kg`) is a conversion row `(IngredientId, Unit, FactorToBase)` with an integer factor. Never floats.
- Stock changes are movements in `StockMovements` with a reason and reference, applied by relative updates in the same transaction (`domains/inventory/stock-ledger.md`). This file adds the reasons `Consumption`, `Reversal`, `Waste` and `Production` to the ledger's `Reason` enum; the ledger's uniqueness, idempotency and lock-order rules apply unchanged.
- Every stock query, update and movement filters `TenantId` and `BranchId`; the branch comes from the user's or device's scope, never from the body. A manual waste or adjustment quantity is a positive integer of base units under a per-ingredient ceiling.
- Consumption is idempotent through the ledger's unique `(TenantId, ReferenceType, ReferenceId, ProductId, BranchId, Reason)` with the order line as reference: re-sending or re-syncing a line never consumes twice. Re-fire and waste movements reference the re-fire ticket or waste entry, so two re-fires of one line are two movements.

### Standard — adds

- `Recipes (ItemId, Version, EffectiveFrom)` and `RecipeLines (RecipeId, IngredientId, QtyBase)`; editing a recipe creates a new version. Consumption stores the `RecipeId` it used.
- Deduction point is an opinionated default the owner can override: when the line is sent to the kitchen (`domains/restaurants/kitchen-tickets.md`); counter-service without a kitchen deducts at close; some owners prefer deducting at close everywhere so unpaid walk-outs show as variance instead. One point per project, stated in code.
- Modifiers carry `ModifierRecipeDeltas (ModifierId, IngredientId, QtyBase)` (extra cheese +30 g, no onion −20 g); a delta never takes a line's ingredient below zero. Combo child lines consume their own recipes (`domains/restaurants/menu-modifiers.md`).
- Restaurants sell first and count later: sales consumption skips the `>= 0` guard and flags the stock row `IsNegative`; transfers out and manual decrements keep the guard. The ledger's `CHECK ("Quantity" >= 0)` becomes `CHECK ("Quantity" >= 0 OR "AllowNegative")` on ingredient rows (owner decision per tenant, `domains/inventory/stock-ledger.md`).
- Void before preparation → a `Reversal` movement; void after preparation or re-fire → a `Waste` movement with reason; manual waste (spoiled, dropped, staff meal) is entered with a reason code.
- Food cost: each ingredient has a per-branch moving average cost in piasters per base unit (×1000 for precision, stated), updated on receive; a line's theoretical cost is snapshotted at consumption.
- Theoretical vs actual: after a stock count (`domains/inventory/stock-counts.md`), variance per ingredient = counted − (opening + received − consumed − wasted); shown as quantity and cost, never auto-adjusted.

### Advanced — adds

- Sub-recipes: producing a batch of sauce is a `Production` movement that consumes raw ingredients and adds the prepared ingredient, with a stated yield (1 kg raw chicken → 700 g cleaned = 700 g output for 1,000 g input).
- Central kitchen transfers prepared items to branches through `domains/inventory/transfers.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Burger sent to kitchen, recipe 150 g beef, 1 bun, 20 g onion | Three `Consumption` movements on the branch, referencing the line and recipe version |
| Burger with "no onion" and "extra cheese" | Onion 0 g (never −), cheese +30 g; one movement per ingredient with the net quantity |
| Recipe changed at 15:00 | Lines sent before 15:00 used the old version; reports show both versions |
| Beef at 100 g, burger needs 150 g | Sale succeeds; beef −50 g, row flagged `Negative`, alert to the branch manager |
| Line voided before the kitchen started | `Reversal` movements return the ingredients |
| Plate dropped and re-fired | Second consumption as `Waste` with reason `Dropped`; the bill unchanged |
| Order sent twice or synced twice from an offline terminal | Ledger unique key on the order line reference: consumed once |
| Same plate re-fired twice | Two `Waste` movements, each referencing its own re-fire ticket |
| Received 2 boxes of 12 kg cheese | `+24,000 g` via the conversion factor; average cost updated |
| Data at 100×: 300 lines/hour × 8 ingredients × 50 branches | Movements inserted in one statement per send; `StockLevels` updated with one `UPDATE … FROM (VALUES …)`; movements stay one table (the ledger's unique key has no date, and a partitioned table's unique key must hold the partition column) |
| Branch A manager posts waste against branch B's ingredient row | Branch scope finds no row: `404`, no movement |
| Twice / parallel: two terminals send lines using the same ingredient at once | `StockLevels` rows locked with `SELECT … ORDER BY "ProductId" FOR UPDATE` before the relative update; both consumptions apply, totals exact, no deadlock |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConsumeForLines(Tx: TTx, TenantId: string, BranchId: string, Lines: TSentLine[]) {
  const Rows = await ExpandRecipes(Tx, Lines)
  if (!Rows.length) return
  const Inserted = await Tx.insert(StockMovements).values(Rows.map((R) => ({
    TenantId, BranchId, ProductId: R.IngredientId, Delta: -R.QtyBase, Reason: "Consumption",
    ReferenceType: "OrderLine", ReferenceId: R.OrderLineId, RecipeId: R.RecipeId,
  }))).onConflictDoNothing().returning({ ProductId: StockMovements.ProductId, Delta: StockMovements.Delta })
  const Totals = new Map<string, bigint>()
  for (const M of Inserted) Totals.set(M.ProductId, (Totals.get(M.ProductId) ?? 0n) + M.Delta)
  if (!Totals.size) return
  const Ids = [...Totals.keys()].sort()
  await Tx.select({ Id: StockLevels.ProductId }).from(StockLevels)
    .where(and(eq(StockLevels.TenantId, TenantId), eq(StockLevels.BranchId, BranchId), inArray(StockLevels.ProductId, Ids)))
    .orderBy(StockLevels.ProductId).for("update")
  const Values = sql.join([...Totals].map(([Id, D]) => sql`(${Id}::uuid, ${D}::bigint)`), sql`, `)
  await Tx.execute(sql`
    UPDATE "StockLevels" AS S SET "Quantity" = S."Quantity" + V."Delta", "IsNegative" = S."Quantity" + V."Delta" < 0
    FROM (VALUES ${Values}) AS V("ProductId", "Delta")
    WHERE S."TenantId" = ${TenantId} AND S."BranchId" = ${BranchId} AND S."ProductId" = V."ProductId"`)
}
```

`ExpandRecipes` merges recipe lines and modifier deltas per `(OrderLineId, IngredientId)`, clamps at zero and drops zero rows. Only movements actually inserted move stock, so a replay changes nothing; the rows are locked in `ProductId` order first, because `UPDATE … FROM (VALUES …)` locks in join order.

## Verify

- [ ] `[M]` Sending the same line twice consumes once.
- [ ] `[S]` A recipe edit leaves earlier consumption rows pointing to the old version.
- [ ] `[S]` A sale with insufficient ingredient succeeds and flags the row; a manual adjustment below zero is rejected.
- [ ] `[S]` Variance report after a count equals counted − theoretical per ingredient.
- [ ] `[A]` A production batch consumes raw ingredients and adds the yield exactly once.

## Pitfalls

- **Ingredient quantities as decimals in kg** → rounding drift per sale → integer grams.
- **Blocking sales on negative ingredient stock** → kitchen stops while food exists → flag and alert.
- **Recipe edited in place** → past food cost changes → versions.
- **Consuming on order creation** → unsent and voided lines drain stock → deduct at the chosen point (send by default).

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/stock-counts.md` · `domains/inventory/transfers.md` · `domains/inventory/batches-expiry.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/menu-modifiers.md`
