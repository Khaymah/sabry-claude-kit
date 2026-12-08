# Bundles and kits (selling side)

- **Situation:** "باكدج" or "عرض 3 قطع" sold at one price, gift boxes, starter kits, "build your own box: pick 3 of these 10", the customer returns one item from a bundle, VAT when the bundle mixes a taxed and an exempt item, a bundle discounted again by a category offer, changing what is inside a bundle after people bought it.
- **Skip when:** stock mechanics (bundle availability from components, decrementing components, assembled kits with their own stock, production orders) are `domains/inventory/assembly-bom.md`; "buy 2 get 1" offers on independent items are `domains/commerce/promotions-pricing-rules.md`.
- **Decision:** a bundle is a sellable variant with a versioned BOM; at place-order its order line is exploded into `BundleLines` that snapshot each component, the BOM version and the component's share of the line's amount, allocated in proportion to the components' own prices with the remainder on the last component, and VAT is computed per component at that component's rate; returns, refunds, picking and reports read these rows, never today's BOM or prices. The owner's allocation basis and partial-return rule win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Fixed bundles of a few items, all at the same VAT rate, returned only as a whole |
| Standard | Mixed VAT rates, partial returns of components, promotions on the store, bundle contents edited over time |
| Advanced | Mix-and-match boxes chosen by the customer, bundles inside marketplaces or channel feeds |

## Rules

### Minimum — always, never cut

- The bundle price is the bundle variant's own `PriceMinor` (`domains/commerce/product-variants-skus.md`); the client never sends component prices or shares.
- Explosion happens inside the place-order transaction from the bundle's `Active` BOM, loaded with the tenant filter; a bundle without components → `409 BUNDLE_HAS_NO_COMPONENTS`, nothing created.
- Shares are integer minor units: `floor(Amount × Weight_i ÷ ΣWeight)` for every component but the last, which takes the remainder, so the shares always sum exactly to the line amount (`backend/data/money.md`). Weight = component `PriceMinor × units`; all weights zero → split by units.
- `BundleLines(TenantId, ParentLineId, ComponentVariantId, BomId, Sku, Quantity, NetMinor, VatRateBps, VatMinor, ReturnedQuantity)` are written once and never recomputed; the parent line's `TaxMinor` equals the sum of its components' `VatMinor`.
- Every read and write of bundle lines carries `TenantId`; the customer route also checks the order belongs to the caller.

### Standard — adds

- VAT per component at its own dated rate (`domains/billing/vat-egypt.md`): a bundle of a taxed item and an exempt one is not taxed at 14% on the whole price. Prices that include VAT are allocated on the gross amount and VAT is extracted per component with the inclusive formula; exclusive prices allocate the net and add VAT. Which basis applies is the tenant's `PricesIncludeVat`.
- Partial return of one component is allowed by default: `BundleLines.ReturnedQuantity` rises by a guarded update capped at its `Quantity`, and the refund is that component's stored share per unit (`domains/commerce/returns.md`). The owner may set `BundleReturnWholeOnly`, then a component return → `409 RETURN_NOT_ALLOWED`.
- Promotions see the bundle as one line: item promotions on its components never apply to it (no double discount); order-level discounts are allocated to the parent line, then down to components by the same shares.
- Editing what is in a bundle creates a new BOM version; open orders and returns keep their `BomId` and snapshot. Deactivating a component deactivates the bundle for sale.
- Picking lists, COGS and sales-by-product reports read `BundleLines` (components shipped) and the parent line (what was sold) and say which one they count (`backend/reporting/report-definitions.md`).
- E-invoice and receipt lines: one per component with its share, or the bundle as one line when all components share the same rate and the accountant accepts it; stored as a tenant setting (`domains/commerce/order-invoices.md`).

### Advanced — adds

- Mix-and-match: `BundleSlots(BundleVariantId, SlotId, Quantity)` with eligible component lists; the cart line stores the chosen component ids; checkout validates each choice belongs to its slot (tenant-filtered, one query) and the count per slot is exact → else `400 VALIDATION_FAILED` with `Details` per slot.
- Channel feeds publish the bundle with its own GTIN or as a custom item (`domains/commerce/product-feeds-seo.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bundle 1,000.00 EGP of A (list 700), 2 × B (list 150 each), C (list 333.33) | Shares 525.00, 225.00, 250.00 by weight, remainder on C; sum exactly 1,000.00 |
| Bundle of a 14% item (list 300) and a 0% exempt item (list 200), inclusive price 500.00 | Shares 300.00 and 200.00; VAT 36.84 extracted from the taxed share only (net 263.16); parent `TaxMinor` 36.84, not 61.40 (500 × 14/114) |
| Customer returns one B of two in a bundle | Refund = B's `NetMinor + VatMinor` ÷ 2 for that unit (allocation remainder on the last unit returned); B stock +1 if resellable |
| `BundleReturnWholeOnly = true` and a component return requested | `409 RETURN_NOT_ALLOWED`; whole-bundle return still allowed |
| Category offer "20% off skincare" while a skincare bundle is in the cart | Not applied to the bundle line; the bundle's own price is the offer |
| Bundle contents changed after 300 orders | New BOM version; old orders pick, return and invoice from their stored `BundleLines` |
| Mix-and-match choice includes a component of another tenant or outside the slot | `400 VALIDATION_FAILED` with `Field: "Slots.1.ComponentIds.2"`; nothing created |
| Another tenant's order line id in a component-return request | `404 ORDER_NOT_FOUND`; nothing changes |
| Old orders sold before `BundleLines` existed | Returns use the parent line only (whole-bundle return) and are flagged for manual review; never exploded from today's BOM |
| Data at 100× (200-line cart, 30 bundles with 6 components) | One BOM query for all bundle variants in the cart (`inArray`), one multi-row insert of `BundleLines`; no query per bundle |
| Twice / parallel: two return requests for the same component unit | Guarded `ReturnedQuantity + $q <= "Quantity"`: one passes, the other `409 RETURN_QUANTITY_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const BundleLines = pgTable("BundleLines", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  ParentLineId: uuid("ParentLineId").notNull(),
  ComponentVariantId: uuid("ComponentVariantId").notNull(),
  BomId: uuid("BomId").notNull(),
  Sku: text("Sku").notNull(),
  Quantity: integer("Quantity").notNull(),
  NetMinor: bigint("NetMinor", { mode: "bigint" }).notNull(),
  VatRateBps: integer("VatRateBps").notNull(),
  VatMinor: bigint("VatMinor", { mode: "bigint" }).notNull(),
  ReturnedQuantity: integer("ReturnedQuantity").notNull().default(0),
}, (T) => [check("BundleLinesReturned", sql`${T.ReturnedQuantity} BETWEEN 0 AND ${T.Quantity}`)])

type TComponent = { ComponentVariantId: string; Sku: string; Quantity: number; WeightMinor: bigint; VatRateBps: number }

export function AllocateBundleAmount(AmountMinor: bigint, Components: TComponent[], PricesIncludeVat: boolean) {
  const Total = Components.reduce((S, C) => S + C.WeightMinor, 0n)
  const Weights = Total > 0n ? Components.map((C) => C.WeightMinor) : Components.map((C) => BigInt(C.Quantity))
  const WeightSum = Weights.reduce((S, W) => S + W, 0n)
  let Given = 0n
  return Components.map((C, I) => {
    const Share = I === Components.length - 1 ? AmountMinor - Given : (AmountMinor * Weights[I]) / WeightSum
    Given += Share
    const Bps = BigInt(C.VatRateBps)
    const VatMinor = PricesIncludeVat ? (Share * Bps + (10_000n + Bps) / 2n) / (10_000n + Bps) : (Share * Bps + 5_000n) / 10_000n
    return { ...C, NetMinor: PricesIncludeVat ? Share - VatMinor : Share, VatMinor }
  })
}

export async function ExplodeBundleLine(Tx: TTx, TenantId: string, Line: { Id: string; VariantId: string; Quantity: number; AmountMinor: bigint }, PricesIncludeVat: boolean, RateOf: (VariantId: string) => number) {
  const Rows = await Tx.select({ BomId: Boms.Id, ComponentVariantId: BomLines.ComponentVariantId, Per: BomLines.QuantityPerUnit, Sku: ProductVariants.Sku, PriceMinor: ProductVariants.PriceMinor })
    .from(Boms)
    .innerJoin(BomLines, and(eq(BomLines.BomId, Boms.Id), eq(BomLines.TenantId, TenantId)))
    .innerJoin(ProductVariants, and(eq(ProductVariants.Id, BomLines.ComponentVariantId), eq(ProductVariants.TenantId, TenantId)))
    .where(and(eq(Boms.TenantId, TenantId), eq(Boms.ProductVariantId, Line.VariantId), eq(Boms.Status, "Active")))
    .orderBy(asc(BomLines.ComponentVariantId))
  if (Rows.length === 0) throw new AppError("BUNDLE_HAS_NO_COMPONENTS", 409, { VariantId: Line.VariantId })
  const Components = Rows.map((R) => ({ ComponentVariantId: R.ComponentVariantId, Sku: R.Sku, Quantity: R.Per * Line.Quantity, WeightMinor: R.PriceMinor * BigInt(R.Per * Line.Quantity), VatRateBps: RateOf(R.ComponentVariantId) }))
  const Allocated = AllocateBundleAmount(Line.AmountMinor, Components, PricesIncludeVat)
  await Tx.insert(BundleLines).values(Allocated.map((A) => ({ TenantId, ParentLineId: Line.Id, ComponentVariantId: A.ComponentVariantId, BomId: Rows[0].BomId, Quantity: A.Quantity, Sku: A.Sku, NetMinor: A.NetMinor, VatRateBps: A.VatRateBps, VatMinor: A.VatMinor })))
  return Allocated
}
```

`AllocateBundleAmount` is pure and is the unit-test target (the 1,000.00 and 500.00 rows above are its tests). `Line.AmountMinor` is the line's amount after order-level discounts: gross when `PricesIncludeVat`, else net; the inclusive branch is `VatInclusive` of `domains/billing/vat-egypt.md`. The sample explodes one line; at checkout the BOM query takes every bundle variant of the cart with `inArray` and groups in memory.

Other stacks: the same snapshot table in any ORM; never derive component shares at return time from the current BOM.

## Verify

- [ ] `[M]` For random amounts and weights, component shares always sum to the parent line amount.
- [ ] `[M]` Editing a bundle's BOM leaves existing `BundleLines` unchanged.
- [ ] `[S]` A mixed-rate bundle's `TaxMinor` equals the sum of its components' VAT.
- [ ] `[S]` Returning every component unit of a bundle refunds exactly the parent line's paid amount.
- [ ] `[A]` A mix-and-match choice outside its slot is rejected with the slot path in `Details`.

## Pitfalls

- **VAT at 14% on the whole bundle price** → exempt items taxed, invoice wrong → per-component VAT.
- **Refunding a component at its list price** → refund larger than its share of the bundle → stored share.
- **Category offers applied to bundle components** → double discount → bundle is one line for promotions.
- **Recomputing shares from today's BOM** → past refunds change with the catalog → `BundleLines` snapshot.

## Related

`domains/inventory/assembly-bom.md` · `domains/commerce/returns.md` · `domains/billing/vat-egypt.md` · `domains/commerce/promotions-pricing-rules.md` · `domains/commerce/cart-checkout.md` · `backend/data/money.md`
