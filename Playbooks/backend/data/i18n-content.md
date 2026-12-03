# Arabic and English content fields

- **Situation:** product, category, service or page names and descriptions in Arabic and English, "show English if there is no Arabic", "the English app shows empty names", searching Arabic names from the English UI, sorting Arabic names, adding English to a table that only had `Name`.
- **Skip when:** only the UI chrome is translated and the data is in one language (`frontend/rtl-i18n.md` covers message catalogs, `dir` and formatting), or the content is user-written text that is never translated (comments, notes).
- **Decision:** content that exists in Arabic and English is stored as paired columns (`NameAr`, `NameEn`, `DescriptionAr`, `DescriptionEn`), with the tenant's primary language required and the other optional; reads resolve one value by the request locale with a fixed fallback (requested → tenant primary → the other) and say which locale was used; search uses one normalised column built from both languages. A translations table replaces paired columns only when a third language is planned. Column names and the fallback order are defaults when the project has none, and the owner's or project's existing ones win; validation at the edge and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A catalogue with Arabic and English names |
| Standard | Descriptions, slugs, search and sorting per language, tenants with different primary languages |
| Advanced | Three or more languages, translation workflow (draft, reviewed), machine translation |

## Rules

### Minimum — always, never cut

- Paired columns per translatable field; never one `Name` column with whichever language the admin typed, never `"عربي / English"` in one value.
- The tenant's primary language field is `NOT NULL` and non-empty after trim; the other is nullable. Empty strings are stored as `NULL`, so fallback works.
- The request locale is resolved on the server: user preference → `Accept-Language` → tenant default; only values in the supported set (`ar`, `en`) are accepted, anything else falls back.
- Public reads return the resolved value and its locale: `{ Name: "شاي", NameLocale: "ar" }`, so the client sets `dir`/`lang` on that element. Admin and edit endpoints return both raw fields.
- Codes, statuses and enum values are stored as codes and translated in the message catalog, never stored as Arabic text.
- Values are stored as typed (no added bidi marks, no digit conversion); normalisation is for search keys only.

### Standard — adds

- One `SearchText` column built from both languages with the shared Arabic normaliser (`backend/data/search.md`), maintained by the same write path; a search matches either language whatever the UI locale, and ranks a match in the request locale first.
- Sorting by name uses the locale's ICU collation: `ORDER BY "NameAr" COLLATE "ar-x-icu"` or `"NameEn" COLLATE "en-x-icu"`, with the fallback expression when the column can be null, and `Id` as the tiebreak.
- Uniqueness per language on the normalised value: `UNIQUE ("TenantId", NormaliseAr("NameAr"))`, the same for English, so `شاى` and `شاي` cannot both exist. An expression index needs `NormaliseAr` declared `IMMUTABLE` in SQL; otherwise store the normalised value in its own column (written by the same path) and index that.
- Slugs from the English name, or transliterated from Arabic when English is missing; unique per tenant; an old slug redirects after a rename.
- Length limits per field are the same in both languages and validated at the edge; Arabic is counted in characters, not bytes.
- Cached responses include the locale in the cache key (`backend/reliability/caching.md`).
- Emails, PDFs and notifications pick the recipient's locale at send time with the same fallback (`backend/files/pdf-generation.md`).

### Advanced — adds

- `<Entity>Translations(EntityId, Locale, Field, Value, Status)` unique `(EntityId, Locale, Field)` once a third language is planned; the resolver keeps the same fallback chain.
- Machine-translated values are stored with `Status = 'Machine'` and shown with a marker until reviewed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| English UI, product has `NameAr` only | `{ Name: "شاي اخضر", NameLocale: "ar" }`; the client renders it RTL; never an empty string |
| `Accept-Language: fr-FR` | Not supported → user preference or tenant default; never `400` |
| Create with `NameAr: "   "` and `NameEn: "Tea"` for an Arabic-primary tenant | `400` on `NameAr` (required after trim) |
| User types "شاي" in the English UI | Matches through `SearchText`; Arabic-name matches are ranked normally since the locale is English |
| User types "tea" in the Arabic UI | Matches `NameEn`; results show the Arabic name when it exists |
| Sorting `أحمد`, `ابراهيم`, `إسلام`, `Zain` | ICU Arabic collation orders the hamza forms together; the code never sorts with JS `<` on raw strings |
| `شاى` added when `شاي` exists in the same tenant | `409 DUPLICATE_NAME` (default code) on the normalised unique index |
| Existing table with a single `Name` column in mixed languages | Expand: add `NameAr`/`NameEn`; backfill by script detection (Arabic letters → `NameAr`, else `NameEn`); reads switch; contract later (`backend/data/migrations.md`) |
| Tenant switches primary language from Arabic to English | Rows with `NameEn` NULL are listed for the admin; the `NOT NULL` rule moves only after they are filled |
| Data at 100×: 2M products, search in both languages | Trigram GIN on `("TenantId", "SearchText" gin_trgm_ops)` (needs `CREATE EXTENSION btree_gin` for the uuid column), or GIN on `SearchText` alone plus the tenant filter; one query, no `OR` across four raw columns |
| Another tenant's product id in an edit, or an `Accept-Language` of 4 KB | Edit loads by `(TenantId, Id)` → `404`; the locale parser reads only supported two-letter codes and falls back |
| Twice / parallel: an Arabic translator and an English translator save the same product | `PATCH` sends only changed fields with `Version`; the second gets `409 EDIT_CONFLICT` and re-applies its field on the fresh version (`backend/data/concurrency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SUPPORTED = ["ar", "en"] as const
export type TLocale = (typeof SUPPORTED)[number]

export function ResolveLocale(UserPref: string | null, AcceptLanguage: string | undefined, TenantDefault: TLocale): TLocale {
  const Candidates = [UserPref, ...(AcceptLanguage ?? "").split(",").map((P) => P.split(";")[0].trim().slice(0, 2).toLowerCase())]
  return (Candidates.find((C): C is TLocale => SUPPORTED.includes(C as TLocale)) ?? TenantDefault)
}

export function Localised(Locale: TLocale, Primary: TLocale, Ar: string | null, En: string | null) {
  const Value = { ar: Ar, en: En }
  const Order: TLocale[] = [Locale, Primary, Locale === "ar" ? "en" : "ar"]
  const Used = Order.find((L) => Value[L]) ?? Primary
  return { Value: Value[Used] ?? "", Locale: Used }
}

export const ProductInput = z.object({
  NameAr: z.string().trim().max(200).transform((V) => V || null).nullable(),
  NameEn: z.string().trim().max(200).transform((V) => V || null).nullable(),
})

export function ProductNameOrder(Locale: TLocale) {
  return Locale === "ar"
    ? sql`COALESCE(${Products.NameAr}, ${Products.NameEn}) COLLATE "ar-x-icu", ${Products.Id}`
    : sql`COALESCE(${Products.NameEn}, ${Products.NameAr}) COLLATE "en-x-icu", ${Products.Id}`
}
```

The create handler then checks the tenant's primary field is non-null (`400` otherwise) and writes `SearchText = Normalise(NameAr + " " + NameEn)`. ICU collations need a Postgres built with ICU (`SELECT * FROM pg_collation WHERE collname = 'ar-x-icu'`).

Other stacks: Laravel `spatie/laravel-translatable` stores a JSON map; keep the same fallback chain and a generated search column.

## Verify

- [ ] `[M]` English request on an Arabic-only product returns the Arabic name with `NameLocale: "ar"`.
- [ ] `[M]` Creating without the primary-language name returns 400.
- [ ] `[S]` "شاى", "شاي" and "tea" all find the same product from either UI locale.
- [ ] `[S]` Arabic names sort with hamza forms together under `ar-x-icu`.
- [ ] `[S]` Cached product lists differ between `ar` and `en`.

## Pitfalls

- **One `Name` column in whatever language was typed** → half the catalogue empty in the other UI → paired columns.
- **Empty string instead of `NULL`** → fallback never triggers → normalise `""` to `NULL`.
- **Searching only the current locale's column** → Arabic queries from the English UI miss → one combined search column.
- **Storing translated status labels** → reports break on language change → codes plus catalog.

## Related

`frontend/rtl-i18n.md` · `backend/data/search.md` · `backend/data/migrations.md` · `backend/reliability/caching.md` · `backend/files/pdf-generation.md` · `domains/egypt/arabic-text-search.md`
