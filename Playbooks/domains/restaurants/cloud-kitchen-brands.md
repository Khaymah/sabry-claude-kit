# Cloud kitchens and virtual brands

- **Situation:** one kitchen (cloud kitchen / dark kitchen, مطبخ سحابي) runs several delivery-only brands on talabat and other apps: a burger brand, a chicken brand and a bowls brand share one fridge and one fryer; chicken runs out and every brand must stop selling chicken dishes at once; each brand has its own menu, prices, packaging and aggregator store; "البراند التاني لسه بيبيع وجبة الفراخ والفراخ خلصت"; profit per brand when costs are shared.
- **Skip when:** one brand per kitchen (`domains/restaurants/multi-branch-menus.md` and `domains/restaurants/recipes-stock.md` cover it); separate kitchens per brand with their own stock (they are branches).
- **Decision:** a brand is a menu and storefront, never a stock location: items carry `BrandId`, orders carry `BrandId`, while recipes consume from the kitchen branch's one ingredient stock ledger; ingredient availability is set per kitchen and drives item availability for every brand through the recipes in one set-based statement under a per-kitchen advisory lock, kept as its own availability reason so a manual 86 is never undone by a restock; kitchen load (busy mode, prep time, order caps) is per kitchen across all brands. Brand setup, cost allocation keys and codes are the owner's or the project's when stated; one shared ledger, recipe-driven availability and the tenant and kitchen scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two brands in one kitchen, separate menus, shared stock, brand on tickets |
| Standard | Ingredient 86 driving all brands, availability pushed to every aggregator store, kitchen-wide busy mode, sales per brand |
| Advanced | Several kitchens per brand, order caps per kitchen, cost allocation per brand, brand launches and pauses |

## Rules

### Minimum — always, never cut

- `Brands (TenantId, Name, Status)`; `BrandKitchens (BrandId, BranchId, Active)`; `Items.BrandId`; `Orders.BrandId` set from the item's brand or the aggregator store's mapping, never from free text.
- Stock, recipes and consumption are per kitchen branch with no brand column: an order of any brand consumes the same `StockLevels` rows (`domains/restaurants/recipes-stock.md`). The same physical dish under two brands is two items sharing a recipe or sub-recipe.
- Aggregator stores map to `(BranchId, BrandId)` through `AggregatorVendors` (`integrations/delivery-aggregators-talabat.md`); an order whose items belong to another brand than its store is flagged as an anomaly, never re-branded.
- Kitchen tickets and bag labels show the brand (and its packaging code) so the expo packs the right bag; prices, names and receipts show the brand, while the legal seller, tax registration number and e-receipt issuer are the tenant's company, as the owner's accountant confirms.
- Kitchen staff act only on their kitchen's branch (`backend/auth/scoped-access.md`); another kitchen's ids are `404`.

### Standard — adds

- `IngredientAvailability (BranchId, IngredientId, Available)`; switching an ingredient off or on recomputes `BranchAvailability (BranchId, ItemId, Reason = 'Ingredients', Available)` for every current-recipe item that uses it, across all brands, in one statement; an item is sellable only when all its availability reasons are available, so a manual 86 (`Reason = 'Manual'`) survives a restock.
- Recompute runs under `pg_advisory_xact_lock` keyed on the kitchen, so two ingredient switches in the same kitchen cannot interleave and leave an item on that should be off.
- Changed items are pushed to every aggregator store of every brand in that kitchen from one outbox job per store (`backend/reliability/background-jobs.md`); a failed push shows on the kitchen screen.
- Busy mode and prep time are kitchen settings applied to all brands' stores at once; pausing one brand (packaging ran out) is a brand-store setting.
- Sales and food cost per brand come from `Orders.BrandId` and consumption movements referencing those orders' lines; shared costs (rent, staff, utilities) are allocated in reports only, by the owner's key (sales share by default), never posted to the stock ledger.

### Advanced — adds

- Kitchen order cap: `KitchenSlots (BranchId, SlotStart, Capacity, Taken)` taken with a conditional increment when an order of any brand is accepted; full → stores go busy automatically, so one viral brand cannot starve the others' promises.
- A brand served by several kitchens is mapped per kitchen; customers are routed by the aggregator, our side only maps the store.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Chicken switched off in kitchen K | Every current-recipe item using chicken in all brands of K becomes unavailable; pushes queued to each brand's aggregator stores |
| Chicken back on, but "Crispy box" was manually 86'd for a fryer problem | Ingredient reason flips back; the manual reason keeps the box off |
| Chicken and garlic switched by two staff at the same moment | Advisory lock on K serialises the recomputes; the final availability reflects both |
| Recipe of an item changed to drop the ingredient that is off | The item is recomputed when its recipe version is published, using current ingredient states |
| Order from the burger store contains a bowls-brand item id | Order kept and flagged as a brand mismatch; the kitchen still gets it; no re-branding |
| Burger and chicken brand orders for the same street | Separate orders and bags with brand labels; dispatch may batch them per `domains/logistics/food-delivery-dispatch.md` |
| Kitchen staff of K1 switches an ingredient of K2 | `404`; kitchen scope in the `WHERE` |
| Data at 100×: 40 kitchens, 6 brands each, 3,000 items, chicken in 400 of them | One set-based upsert per switch returns only changed rows; one push job per store with the changed item list; no loop of queries per item |
| Twice / parallel: the same "chicken off" pressed on two tablets | Upsert is idempotent; the recompute changes rows only where the value differs, so the second run returns no changes and pushes nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SetIngredientAvailability(Ctx: TPosCtx, BranchId: string, IngredientId: string, Available: boolean) {
  if (!Ctx.BranchIds.includes(BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ingredients:${BranchId}`}, 0))`)
    await Tx.execute(sql`
      INSERT INTO "IngredientAvailability" ("TenantId", "BranchId", "IngredientId", "Available", "ChangedBy")
      SELECT ${Ctx.TenantId}, ${BranchId}, G."Id", ${Available}, ${Ctx.UserId} FROM "Ingredients" G
      WHERE G."TenantId" = ${Ctx.TenantId} AND G."Id" = ${IngredientId}
      ON CONFLICT ("TenantId", "BranchId", "IngredientId") DO UPDATE SET "Available" = EXCLUDED."Available", "ChangedBy" = EXCLUDED."ChangedBy"`)
    const Changed = await Tx.execute<{ ItemId: string }>(sql`
      INSERT INTO "BranchAvailability" ("TenantId", "BranchId", "ItemId", "Reason", "Available")
      SELECT DISTINCT ${Ctx.TenantId}::uuid, ${BranchId}::uuid, R."ItemId", 'Ingredients',
        NOT EXISTS (
          SELECT 1 FROM "RecipeLines" L2
          JOIN "IngredientAvailability" A ON A."TenantId" = ${Ctx.TenantId} AND A."BranchId" = ${BranchId} AND A."IngredientId" = L2."IngredientId" AND NOT A."Available"
          WHERE L2."RecipeId" = R."Id")
      FROM "CurrentRecipes" R JOIN "RecipeLines" L ON L."RecipeId" = R."Id"
      WHERE R."TenantId" = ${Ctx.TenantId} AND L."IngredientId" = ${IngredientId}
      ON CONFLICT ("TenantId", "BranchId", "ItemId", "Reason") DO UPDATE SET "Available" = EXCLUDED."Available"
        WHERE "BranchAvailability"."Available" IS DISTINCT FROM EXCLUDED."Available"
      RETURNING "ItemId"`)
    if (Changed.length) await Enqueue(Tx, Ctx.TenantId, "Menu.AvailabilityChanged", { BranchId, ItemIds: Changed.map((R: { ItemId: string }) => R.ItemId) })
    return Changed.length
  })
}
```

The ingredient is loaded through the tenant filter inside the upsert, so a foreign id writes nothing and changes nothing. `CurrentRecipes` is a view of the latest published version per item; the push job resolves which brand stores list the changed items and sends one call per store.

## Verify

- [ ] `[M]` An order of any brand consumes the kitchen's single ingredient stock.
- [ ] `[S]` Switching one ingredient off disables exactly the items whose current recipe uses it, in all brands.
- [ ] `[S]` A manual 86 stays after the ingredient comes back.
- [ ] `[S]` Two parallel switches of different ingredients end with the correct availability for items using both.
- [ ] `[A]` A full kitchen slot makes every brand's store busy, not only the brand that filled it.

## Pitfalls

- **Stock per brand** → one brand "has" chicken the other used up → one ledger per kitchen.
- **86 per item by hand in each brand** → the chicken dish of the fourth brand keeps selling → ingredient-driven availability.
- **One availability flag for manual and ingredient reasons** → a restock re-enables a broken-fryer item → reasons kept apart.

## Related

`domains/restaurants/recipes-stock.md` · `domains/restaurants/multi-branch-menus.md` · `domains/restaurants/aggregator-orders.md` · `integrations/delivery-aggregators-talabat.md` · `domains/logistics/food-delivery-dispatch.md` · `backend/data/advisory-locks.md`
