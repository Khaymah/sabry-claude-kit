# Product variants and SKUs

- **Situation:** one product in several sizes, colours or materials, "مقاس وألوان", each combination with its own SKU, price, barcode, stock and image; "the customer ordered Red / M and we shipped Blue", duplicate combinations, SKU codes reused, a product with hundreds of combinations.
- **Skip when:** restaurant items with modifiers and combos (`domains/restaurants/menu-modifiers.md`); or every product is sold in exactly one form and the owner confirms it will stay so.
- **Decision:** the sellable unit is the variant, never the product: every product has at least one `ProductVariants` row (a default one when it has no options), and price, stock, barcode, cart lines and order lines all reference `VariantId`; a variant's option combination is stored as a canonical `OptionKey` with a unique index per product, so the same combination cannot exist twice. Codes, table names and option storage the project already uses win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Up to two options (size, colour), tens of variants per product |
| Standard | Real shop: barcodes, per-variant price and image, soft delete, variants in search filters |
| Advanced | Hundreds of variants per product, imports from suppliers, variant matrices edited in bulk, several channels |

## Rules

### Minimum — always, never cut

- `ProductVariants(Id, TenantId, ProductId, Sku, OptionKey, PriceMinor, IsActive, IsDeleted)`; `PriceMinor bigint NOT NULL` on the variant itself (copied from the product when generated), never inherited at read time (`backend/data/money.md`).
- A product without options gets one default variant with `OptionKey = ''`, so every code path (cart, stock, order) has one shape.
- `OptionKey` = the variant's option value ids sorted and joined with `|`; unique index `(TenantId, ProductId, OptionKey) WHERE "IsDeleted" = false`. Never compare option labels ("Red" vs "red ") to detect duplicates.
- SKU is trimmed and upper-cased at the edge, 1 to 64 characters of `[A-Z0-9._-]`; unique `(TenantId, "Sku") WHERE "IsDeleted" = false` (the partial index matches the soft-delete rule). Taken → `409 SKU_TAKEN` (defaults; keep the project's codes).
- Every option value sent for a variant must belong to that product's options and to the tenant, checked in one query; any foreign or unknown id → `404 OPTION_VALUE_NOT_FOUND`, never a silent skip.
- Cart lines, stock levels, reservations and order lines carry `VariantId`; order lines also snapshot `Sku`, product name and option labels (`domains/commerce/cart-checkout.md`).

### Standard — adds

- Options are rows: `ProductOptions(Id, TenantId, ProductId, Name, Position)`, `OptionValues(Id, OptionId, Label, Position)`, `VariantOptionValues(VariantId, OptionValueId)` with `PRIMARY KEY (VariantId, OptionValueId)` and an index `(OptionValueId, VariantId)` for filters.
- Barcodes are a separate table `VariantBarcodes(TenantId, Code, VariantId, PackSize)` with `UNIQUE (TenantId, Code)`; a case barcode carries its pack size (`domains/logistics/warehouse-picking.md`).
- A variant used by any order, cart or stock row is soft-deleted only (`backend/data/soft-delete.md`); hard delete only when it has none.
- The product listing shows `MinPriceMinor` and `MaxPriceMinor` cached on `Products`, recomputed in the same transaction as any variant price or active change.
- Removing an option value that variants use → `409 OPTION_VALUE_IN_USE` with the variant ids; the admin deactivates those variants first.

### Advanced — adds

- Matrix generation creates only the combinations the admin ticked, inserted with `ON CONFLICT DO NOTHING` on the `OptionKey` index; cap per product (default 250) → `400 VALIDATION_FAILED` with `Details: [{ Field: "Options", Code: "too_many_variants", Params: { Max: 250 } }]`.
- Bulk edits of a variant matrix follow `backend/data/batch-edits.md` with the product's `Version` guard.
- Channel-specific availability (`VariantChannels(VariantId, Channel, IsListed)`) instead of copying variants per channel.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin creates Red / M when Red / M already exists (labels typed differently, same value ids) | Same `OptionKey` → `409 VARIANT_EXISTS`; nothing inserted |
| SKU `" abc-1 "` and an existing `ABC-1` in the same tenant | Normalised to `ABC-1` → `409 SKU_TAKEN`; the same SKU in another tenant is allowed |
| SKU of a soft-deleted variant reused | Allowed by the partial index; old order lines still point at the old `VariantId` and keep their snapshot |
| Option value id from another tenant or another product in the request | `404 OPTION_VALUE_NOT_FOUND`; nothing created, the id's existence is not revealed |
| Add-to-cart with a `VariantId` of another tenant or a deleted variant | `404`; the cart line is never created against a product id alone |
| A new option (Material) added to a product that already has variants | Existing variants get the chosen default value in the same transaction; their `OptionKey` is rebuilt; a collision rolls back the whole change with `409 VARIANT_EXISTS` |
| Variant price `"-5"`, `"0.001"`, or above the tenant's max (default 10,000,000.00 EGP) | `400 VALIDATION_FAILED` with `Details` on `PriceMinor` at the edge; zero price allowed only when the admin ticks "free" |
| 5 options × 10 values (100,000 combinations) requested | `400 VALIDATION_FAILED` (`too_many_variants`, max 250); generation never starts |
| Legacy rows: stock and order lines keyed by `ProductId` only | Migration creates one default variant per product and backfills `VariantId` in batches; old order lines keep their snapshot and are never repriced |
| Data at 100× (2M variants, filter "size M in stock") | `VariantOptionValues (OptionValueId, VariantId)` index joined to stock by `VariantId`, tenant first, keyset pagination of 50 per page; no per-product loop |
| Product page with 200 variants and stock in 10 branches | Two queries: variants with their option value ids, then stock grouped by `VariantId` with `inArray`; no N+1 |
| Twice / parallel: two admins generate the same matrix at once | The unique `OptionKey` index lets each combination insert once; the second request reports 0 created |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ProductVariants = pgTable("ProductVariants", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  ProductId: uuid("ProductId").notNull(),
  Sku: text("Sku").notNull(),
  OptionKey: text("OptionKey").notNull(),
  PriceMinor: bigint("PriceMinor", { mode: "bigint" }).notNull(),
  IsActive: boolean("IsActive").notNull().default(true),
  IsDeleted: boolean("IsDeleted").notNull().default(false),
}, (T) => [
  uniqueIndex("VariantsOptionKeyUq").on(T.TenantId, T.ProductId, T.OptionKey).where(sql`${T.IsDeleted} = false`),
  uniqueIndex("VariantsSkuUq").on(T.TenantId, T.Sku).where(sql`${T.IsDeleted} = false`),
  check("VariantsPriceNonNegative", sql`${T.PriceMinor} >= 0`),
])

const SkuPattern = /^[A-Z0-9._-]{1,64}$/

export async function CreateVariant(TenantId: string, ProductId: string, Input: { Sku: string; ValueIds: string[]; PriceMinor: bigint }) {
  const Sku = Input.Sku.trim().toUpperCase()
  const ValueIds = [...new Set(Input.ValueIds)].sort()
  if (!SkuPattern.test(Sku) || ValueIds.length > 5 || !ValueIds.every(IsUuid) || Input.PriceMinor < 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Variant", Code: "invalid" }])
  return db.transaction(async (Tx) => {
    const [Product] = await Tx.select({ Id: Products.Id }).from(Products)
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId), eq(Products.IsDeleted, false))).for("update")
    if (!Product) throw new AppError("PRODUCT_NOT_FOUND", 404)
    const Found = ValueIds.length === 0 ? [] : await Tx.select({ Id: OptionValues.Id, OptionId: OptionValues.OptionId })
      .from(OptionValues)
      .innerJoin(ProductOptions, eq(ProductOptions.Id, OptionValues.OptionId))
      .where(and(inArray(OptionValues.Id, ValueIds), eq(ProductOptions.ProductId, ProductId), eq(ProductOptions.TenantId, TenantId)))
    if (Found.length !== ValueIds.length) throw new AppError("OPTION_VALUE_NOT_FOUND", 404)
    if (new Set(Found.map((F) => F.OptionId)).size !== Found.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ValueIds", Code: "same_option_twice" }])
    const Inserted = await Tx.insert(ProductVariants)
      .values({ TenantId, ProductId, Sku, OptionKey: ValueIds.join("|"), PriceMinor: Input.PriceMinor })
      .onConflictDoNothing()
      .returning({ Id: ProductVariants.Id, Sku: ProductVariants.Sku })
    if (Inserted.length === 0) {
      const [SkuRow] = await Tx.select({ Id: ProductVariants.Id }).from(ProductVariants)
        .where(and(eq(ProductVariants.TenantId, TenantId), eq(ProductVariants.Sku, Sku), eq(ProductVariants.IsDeleted, false)))
      throw new AppError(SkuRow ? "SKU_TAKEN" : "VARIANT_EXISTS", 409)
    }
    await Tx.insert(VariantOptionValues).values(ValueIds.map((V) => ({ VariantId: Inserted[0].Id, OptionValueId: V })))
    await RefreshPriceRange(Tx, TenantId, ProductId)
    return Inserted[0]
  })
}
```

The product row is locked with the tenant filter first (404 when missing), so parallel variant writes on one product serialise and `RefreshPriceRange` never computes `MinPriceMinor`/`MaxPriceMinor` from a stale view. Two values of the same option on one variant are rejected by the `OptionId` set check.

Other stacks: Shopify-style `option1/option2/option3` columns work for up to three options; the unique index then covers the three columns with `NULLS NOT DISTINCT`.

## Verify

- [ ] `[M]` Creating the same combination twice in parallel leaves one variant.
- [ ] `[M]` Every cart, stock and order line row has a non-null `VariantId`.
- [ ] `[S]` An option value id from tenant B returns 404 and creates nothing.
- [ ] `[S]` Changing a variant price leaves past order lines and their snapshot labels unchanged.
- [ ] `[A]` Asking for 100,000 combinations returns `400 VALIDATION_FAILED` before any insert.

## Pitfalls

- **Stock and price on the product, variants as labels only** → Red / M sold from Blue / L's stock → everything keyed by `VariantId`.
- **Duplicate check by label text** → "Red" and "red" both exist → canonical `OptionKey` from value ids.
- **Full unique index on SKU with soft delete** → a deleted SKU can never be reused → partial index matching `IsDeleted`.
- **Variant price `NULL` meaning "use product price"** → a product price edit silently reprices every variant → own column, copied once.

## Related

`domains/commerce/cart-checkout.md` · `domains/inventory/stock-ledger.md` · `backend/data/soft-delete.md` · `backend/data/batch-edits.md` · `backend/data/search.md` · `domains/marketplace/listing-moderation.md`
