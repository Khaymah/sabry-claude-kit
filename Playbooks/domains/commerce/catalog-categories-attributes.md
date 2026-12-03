# Catalog categories and attributes

- **Situation:** category tree for the store ("اقسام المنتجات"), a product shown in several categories, attributes per category (screen size for TVs, fabric for clothes, "المواصفات"), dropdown values admins pick instead of typing, required specs before a product goes live, "the filter shows Red, red and أحمر as three colours", renaming or deleting a category or a value that products use.
- **Skip when:** variant-defining options (size, colour combinations with their own SKU and stock) are `domains/commerce/product-variants-skus.md`; tree mechanics (paths, moves, cycles, depth) are `backend/data/hierarchies-trees.md`; display-only spec blobs nobody filters on can stay a validated `jsonb` document (`backend/data/jsonb-columns.md`).
- **Decision:** every product has exactly one primary category (it decides the attribute set, breadcrumbs and feeds) plus optional extra listing categories; descriptive attributes are typed definitions attached to categories and inherited down the tree, and enumerated values are tenant rows (`AttributeOptions`) that products reference by id in `ProductAttributeValues`, never free text, so filters and facet counts group by id. Table names, codes and the inheritance rule the project already has win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Two-level menu, a handful of attributes, no filters on them |
| Standard | Real catalog: category tree, attributes filtered on the storefront, Arabic and English values, required specs |
| Advanced | Thousands of categories, supplier imports mapping their attributes to ours, several channels with their own taxonomy |

## Rules

### Minimum — always, never cut

- `ProductCategories(TenantId, ProductId, CategoryId, IsPrimary)` with `PRIMARY KEY (TenantId, ProductId, CategoryId)` and a partial unique index `(TenantId, ProductId) WHERE "IsPrimary"`, so a product can never have two primaries.
- Every category, attribute and option id sent by an admin is loaded with the tenant filter in one query (`inArray`); a missing or foreign id → `404` for a path id, `400 VALIDATION_FAILED` with the field for a body id, never a silent skip.
- Enumerated values are rows: `AttributeOptions(Id, TenantId, AttributeId, ValueAr, ValueEn, Position, IsActive)`, plus a server-filled `ValueKey = NameKeyV2(ValueAr)` with unique `(TenantId, AttributeId, ValueKey)`, so "أحمر" and "احمر" cannot both exist (`domains/egypt/arabic-text-search.md`).
- Attribute values are validated by type at the edge: enum takes exactly one option id, multi-enum 1–20, number an integer within the definition's `MinValue`/`MaxValue` (stored in a base unit: grams, millimetres, never a float), text 1–500 characters.
- Every write and delete on these tables carries `TenantId` in its `WHERE`, not only the reads.

### Standard — adds

- `Attributes(Id, TenantId, Code, NameAr, NameEn, Type, Unit, IsFilterable, MinValue, MaxValue)`; `CategoryAttributes(TenantId, CategoryId, AttributeId, IsRequired, Position)`. A product's allowed set = attributes of its primary category and all its ancestors (prefix match on the category `Path`); a product with no primary category → `409 PRIMARY_CATEGORY_REQUIRED`.
- `ProductAttributeValues(TenantId, ProductId, AttributeId, OptionId, NumberValue, TextValue)` with exactly one value column set (`CHECK num_nonnulls(...) = 1`) and unique `(TenantId, ProductId, AttributeId, OptionId) NULLS NOT DISTINCT`; index `(TenantId, AttributeId, OptionId, ProductId)` for filters and facets (`domains/commerce/product-search-facets.md`).
- Saving attributes replaces the product's set in one transaction under the product's `Version` guard (`backend/data/concurrency.md`); a stale version → `409 EDIT_CONFLICT`.
- Required attributes are checked when the product is activated, not on every draft save: activating with any missing → `409 PRODUCT_INCOMPLETE` with the missing attribute ids.
- Renaming an option changes one row and every product shows the new label; merging two options, in one transaction, first deletes the `$from` rows of products that already have `$to` (a multi-enum product with both would break the unique key), then `UPDATE … SET "OptionId" = $to WHERE "TenantId" = $t AND "OptionId" = $from`, then deactivates the old option.
- Deleting an attribute or option in use → `409 ATTRIBUTE_IN_USE { ProductCount }`; deactivate instead (hidden from new products, kept on old ones).
- Order lines snapshot what the customer saw (name, option labels), so later catalog edits never change a past order (`domains/commerce/cart-checkout.md`).

### Advanced — adds

- Moving a product to a primary category with a different attribute set keeps values that are still allowed and reports the dropped ones before saving (`?DryRun=true`).
- Supplier and channel mappings are rows `(Source, ExternalValue) → OptionId`; an unmapped value lands in a review queue, never auto-creates an option.
- Category changes and option merges are audited (`backend/data/audit-log.md`) and bump a `CatalogVersion` that invalidates menu and facet caches.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Product saved with a second `IsPrimary = true` row | The partial unique index rejects it; the API sets primary by moving the flag in one transaction (clear old, set new) |
| Attribute of the TV category sent for a T-shirt | `400 VALIDATION_FAILED` with `Field: "Attributes.3"`, `Code: "not_in_category"`; nothing saved |
| Option id of another tenant, or of another attribute, in the body | `400 VALIDATION_FAILED` (`invalid_option`); the option's existence is not revealed |
| Admin types "احمر" when "أحمر" exists for Colour | `409 OPTION_EXISTS` with the existing id; the picker offers it |
| Number attribute "Screen size" sent as `55.5` or `"55 inch"` | `400 VALIDATION_FAILED`; store tenths of an inch or millimetres as an integer with `Unit` on the attribute |
| Activating a product missing a required attribute | `409 PRODUCT_INCOMPLETE { MissingAttributeIds }`; it stays a draft |
| Category deleted while products use it as primary | `409 CATEGORY_IN_USE { ProductCount }`; the admin moves them first (bulk move as one job) |
| Legacy products with attributes as free text in `jsonb` | One-off migration maps distinct folded values to options, unmapped ones go to a review list; the old column stays read-only until the list is empty |
| Merging "احمر" into "أحمر" when some products carry both (multi-enum) | Those products keep one row for "أحمر" (the duplicate is deleted before the `UPDATE`), no unique-key error; facet count = distinct products |
| Two admins edit the same product's specs | The second save carries an old `Version` → `409 EDIT_CONFLICT` with current values; no merge of half-sets |
| Data at 100× (1M products, 200 attributes, 40k options) | Values table about 15M rows; filters use `(TenantId, AttributeId, OptionId, ProductId)`; a product page reads its values with one join on `(ProductId)`; option lists cached per `CatalogVersion` |
| Twice / parallel: the same attribute save submitted twice (double click) | Same `Version` in both: the first commits, the second gets `409 EDIT_CONFLICT`; the client shows the saved state |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ProductAttributeValues = pgTable("ProductAttributeValues", {
  TenantId: uuid("TenantId").notNull(),
  ProductId: uuid("ProductId").notNull(),
  AttributeId: uuid("AttributeId").notNull(),
  OptionId: uuid("OptionId"),
  NumberValue: bigint("NumberValue", { mode: "bigint" }),
  TextValue: text("TextValue"),
}, (T) => [
  unique("PavUq").on(T.TenantId, T.ProductId, T.AttributeId, T.OptionId).nullsNotDistinct(),
  check("PavOneValue", sql`num_nonnulls(${T.OptionId}, ${T.NumberValue}, ${T.TextValue}) = 1`),
])

type TValueInput = { AttributeId: string; OptionIds?: string[]; Number?: bigint; Text?: string }

export async function SetProductAttributes(TenantId: string, ProductId: string, Version: number, Input: TValueInput[]) {
  if (Input.length > 60 || new Set(Input.map((I) => I.AttributeId)).size !== Input.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Attributes", Code: "invalid" }])
  return db.transaction(async (Tx) => {
    const [Product] = await Tx.update(Products).set({ Version: sql`${Products.Version} + 1` })
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId), eq(Products.Version, Version), eq(Products.IsDeleted, false)))
      .returning({ Version: Products.Version })
    if (!Product) {
      const [Exists] = await Tx.select({ Id: Products.Id }).from(Products).where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId), eq(Products.IsDeleted, false)))
      throw Exists ? new AppError("EDIT_CONFLICT", 409) : new AppError("PRODUCT_NOT_FOUND", 404)
    }
    const [Primary] = await Tx.select({ Path: Categories.Path }).from(ProductCategories)
      .innerJoin(Categories, and(eq(Categories.Id, ProductCategories.CategoryId), eq(Categories.TenantId, TenantId)))
      .where(and(eq(ProductCategories.TenantId, TenantId), eq(ProductCategories.ProductId, ProductId), eq(ProductCategories.IsPrimary, true)))
    if (!Primary) throw new AppError("PRIMARY_CATEGORY_REQUIRED", 409)
    const Allowed = await Tx.selectDistinct({ Id: Attributes.Id, Type: Attributes.Type, MinValue: Attributes.MinValue, MaxValue: Attributes.MaxValue })
      .from(CategoryAttributes)
      .innerJoin(Categories, and(eq(Categories.Id, CategoryAttributes.CategoryId), eq(Categories.TenantId, TenantId)))
      .innerJoin(Attributes, and(eq(Attributes.Id, CategoryAttributes.AttributeId), eq(Attributes.TenantId, TenantId)))
      .where(and(eq(CategoryAttributes.TenantId, TenantId), sql`starts_with(${Primary.Path}, ${Categories.Path})`))
    const ById = new Map(Allowed.map((A) => [A.Id, A]))
    const OptionIds = Input.flatMap((I) => I.OptionIds ?? [])
    const Options = await Tx.select({ Id: AttributeOptions.Id, AttributeId: AttributeOptions.AttributeId }).from(AttributeOptions)
      .where(and(eq(AttributeOptions.TenantId, TenantId), inArray(AttributeOptions.Id, OptionIds), eq(AttributeOptions.IsActive, true)))
    const OptionOwner = new Map(Options.map((O) => [O.Id, O.AttributeId]))
    const Errors: { Field: string; Code: string }[] = []
    const Fail = (Field: string, Code: string) => { Errors.push({ Field, Code }); return [] }
    const Rows = Input.flatMap((I, Index): (typeof ProductAttributeValues.$inferInsert)[] => {
      const A = ById.get(I.AttributeId)
      const Field = `Attributes.${Index}`
      if (!A) return Fail(Field, "not_in_category")
      if (A.Type === "Enum" || A.Type === "MultiEnum") {
        const Ids = [...new Set(I.OptionIds ?? [])]
        if (Ids.length === 0 || (A.Type === "Enum" && Ids.length > 1) || Ids.length > 20 || Ids.some((Id) => OptionOwner.get(Id) !== A.Id)) return Fail(Field, "invalid_option")
        return Ids.map((OptionId) => ({ TenantId, ProductId, AttributeId: A.Id, OptionId }))
      }
      if (A.Type === "Number") {
        if (I.Number === undefined || (A.MinValue !== null && I.Number < A.MinValue) || (A.MaxValue !== null && I.Number > A.MaxValue)) return Fail(Field, "out_of_range")
        return [{ TenantId, ProductId, AttributeId: A.Id, NumberValue: I.Number }]
      }
      const Value = I.Text?.trim() ?? ""
      if (Value.length === 0 || Value.length > 500) return Fail(Field, "invalid_text")
      return [{ TenantId, ProductId, AttributeId: A.Id, TextValue: Value }]
    })
    if (Errors.length > 0) throw new AppError("VALIDATION_FAILED", 400, Errors)
    await Tx.delete(ProductAttributeValues).where(and(eq(ProductAttributeValues.TenantId, TenantId), eq(ProductAttributeValues.ProductId, ProductId)))
    if (Rows.length > 0) await Tx.insert(ProductAttributeValues).values(Rows)
    return { Version: Product.Version }
  })
}
```

Tables `Categories`, `ProductCategories`, `CategoryAttributes`, `Attributes` and `AttributeOptions` are plain tenant tables as listed in the rules. The product row's `Version` update is the lock and the edit guard in one statement; every error of the input is returned at once in `Details`, matching the request's `Attributes.N` path.

Other stacks: the same rows work in any ORM; an EAV table with a free-text `Value` column is the shape to avoid.

## Verify

- [ ] `[M]` Two primary categories for one product fail at the database, not only in the API.
- [ ] `[M]` An option id from tenant B in tenant A's save returns 400 and writes nothing.
- [ ] `[S]` Activating a product without a required attribute returns `409 PRODUCT_INCOMPLETE`.
- [ ] `[S]` Merging "احمر" into "أحمر" leaves one option and the filter count equals the sum.
- [ ] `[A]` Moving a product to another primary category with `DryRun` lists exactly the values it would drop.

## Pitfalls

- **Attribute values as free text** → "Red", "red ", "أحمر" are three filter entries → option rows referenced by id.
- **Allowed attributes taken from every category a product is listed in** → a T-shirt listed under "Gifts" gets gift attributes → only the primary category's chain.
- **Floats for dimensions or weights** → `0.30000000000000004 kg` in feeds → integers in a base unit.
- **Deleting an option with `ON DELETE CASCADE`** → products silently lose specs → `409 ATTRIBUTE_IN_USE`, deactivate.

## Related

`backend/data/hierarchies-trees.md` · `backend/data/jsonb-columns.md` · `backend/data/i18n-content.md` · `domains/commerce/product-variants-skus.md` · `domains/commerce/product-search-facets.md` · `domains/egypt/arabic-text-search.md`
