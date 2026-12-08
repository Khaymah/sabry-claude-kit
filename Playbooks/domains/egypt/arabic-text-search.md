# Arabic text normalisation for search and uniqueness

- **Situation:** "أحمد" and "احمد" saved as two customers, product or category names that must be unique in Arabic, a name key for duplicates, Persian or Urdu keyboards typing different ya and kaf, invisible characters pasted from WhatsApp or Word, Arabic-Indic digits in names and codes, "الاسم متكرر بس مكتوب بشكل تاني".
- **Skip when:** the task is only adding a search box with the basic fold: `backend/data/search.md` covers the search mechanics (trigram index, ranking, pagination). This file adds the full normalisation set, the uniqueness key and how to change the function safely.
- **Decision:** one versioned normalisation function, kept as an immutable SQL function and an identical TS function with a shared test list, produces a `NameKey` stored next to the displayed value (which is stored as typed); search matches on the key and uniqueness is a unique index on `(TenantId, NameKey)`; changing the function is a migration that recomputes keys and reports new collisions before the index is rebuilt. Error codes and which folds apply are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Arabic names searched or required unique: key column with the basic fold |
| Standard | User-entered names from mixed keyboards and paste sources: full fold, invisible characters, both digit sets, collision report |
| Advanced | Brand or username squatting matters: confusable detection across scripts, reserved names |

## Rules

### Minimum — always, never cut

- Store the display value exactly as typed (after trimming and rejecting control characters); never overwrite it with the normalised form.
- `NameKey` is a generated column from the SQL function (or written by the same write path); uniqueness and search use it, never `lower()` or `ILIKE` on the display column.
- The fold, in order: Unicode NFKC (turns presentation forms such as `ﻻ` into `لا` and full-width Latin into ASCII); remove invisible characters (`U+200B–U+200F`, `U+061C`, `U+FEFF`, bidi controls `U+202A–U+202E`, `U+2066–U+2069`); remove tatweel `U+0640` and marks (`U+0610–U+061A`, `U+064B–U+065F`, `U+0670`, `U+06D6–U+06ED`); fold `أ إ آ ٱ` → `ا`, `ى ی` → `ي`, `ة` → `ه`, `ک` → `ك`; map `٠-٩` and `۰-۹` to `0-9`; lowercase Latin; collapse whitespace; trim.
- A value whose key is empty (only marks, tatweel or spaces) is `400 VALIDATION_FAILED` with `{ Field: "Name", Code: "invalid_format" }`; names are capped at 200 characters and search terms at 100 before folding (`too_big`). A search term goes into `LIKE` or a trigram operator only as a bound parameter, with `%`, `_` and `\` escaped. Typo tolerance on full names uses word similarity (`Term <% "NameKey"`), not whole-string `%`: a one-word typo against a four-word name scores 0.15 with `similarity` and 0.6 with `word_similarity` (PostgreSQL 16).
- A duplicate is `409 NAME_TAKEN` (default code) with the existing record's display value, so the user sees why "احمد" clashes with "أحمد".
- The unique index includes `TenantId` (and the parent scope, for example category within a store); never global unless the owner says names are global.

### Standard — adds

- `ؤ` → `و` and `ئ` → `ي` are folded too; the owner decides whether `ه`/`ة` folding applies to uniqueness as well as search (default: yes, the rare false collision is cheaper than visual duplicates).
- Do not strip the definite article `ال` in the key: it creates false collisions (`البنك` vs `بنك`); handle it in search ranking instead.
- Phone numbers, national IDs and codes are not folded with this function; they have their own digit normalisation (`domains/egypt/phone-numbers.md`, `domains/egypt/national-id.md`).
- The key carries a version in the function name (`NameKeyV2`); a version in use is never changed with `CREATE OR REPLACE`, because stored keys would silently go stale. A new fold ships as `NameKeyV3`: add a plain `NameKeyV3` column filled in batches (and by the write path for new rows), run a `GROUP BY "TenantId", "NameKeyV3" HAVING count(*) > 1` report, build the new unique index `CONCURRENTLY` once collisions are resolved (in its own script outside the `drizzle-kit migrate` transaction, then confirm `pg_index.indisvalid`), then switch reads and drop the old column (`backend/data/migrations.md`). Adding or changing a stored generated column rewrites the whole table under an exclusive lock, so on a large table use the plain column.
- Before adding a unique index to an existing table, run the same collision report on old rows and resolve them (merge or rename) with the owner.
- Sorting for display uses an ICU Arabic collation on the display value, not the key and not byte order.
- Do not rely on database collations (including nondeterministic ICU ones) to do this fold: they do not fold hamza forms or ta marbuta and they break `LIKE`.

### Advanced — adds

- Confusables: reject or flag names mixing scripts in one word (Latin `a` with Cyrillic `а`), using the Unicode confusables data, for usernames and brands.
- Reserved names (admin, support, the brand's own name) are checked on the key.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `أحمد` exists, `احمد` created in the same tenant | `409 NAME_TAKEN` showing `أحمد` |
| `مُحَمَّد` and `محـــمد` | Key `محمد` for both |
| `ﻻفتة` typed with the lam-alef presentation form | NFKC gives `لافتة`; key `لافته` |
| Persian keyboard `کریم` vs Arabic `كريم` | Same key `كريم` |
| Name pasted with a zero-width joiner or RLM inside | Invisible characters removed; matches the clean name |
| `فرع ٣`, `فرع ۳`, `فرع 3` | Same key `فرع 3` |
| Name of only diacritics or tatweel | Empty key → `400 VALIDATION_FAILED` (`invalid_format` on `Name`) |
| Mixed `Samsung سامسونج` | Key keeps both scripts: `samsung سامسونج` |
| Same name in two tenants | Allowed: the index includes `TenantId` |
| Function v2 adds the `ؤ` fold; 12 existing pairs now collide | Migration recomputes keys, the report lists the 12 pairs, the index is recreated after they are resolved |
| Data at 100×: 5 million rows | Lookups use the btree unique index on `(TenantId, NameKey)`; a new key version goes into a plain column filled in batches of 10,000 off-peak with the index built `CONCURRENTLY`, never a new generated column that rewrites the table under lock |
| Search term `%%%_` or a 1 MB pasted string | Wildcards escaped, so it matches literally; over 100 characters → `400 VALIDATION_FAILED` (`too_big`); no full scan triggered by the input |
| Twice / parallel: `أحمد` and `احمد` created at the same moment | The unique index admits one; the other gets `409` |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE FUNCTION "NameKeyV2"(T text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT btrim(regexp_replace(lower(translate(
    regexp_replace(normalize(T, NFKC),
      '[\u200B-\u200F\u061C\uFEFF\u202A-\u202E\u2066-\u2069\u0640\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]', '', 'g'),
    'أإآٱؤئىیةک٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', 'ااااويييهك01234567890123456789')), '\s+', ' ', 'g'))
$$;
ALTER TABLE "Products" ADD COLUMN "NameKey" text GENERATED ALWAYS AS ("NameKeyV2"("Name")) STORED;
CREATE UNIQUE INDEX "ProductsNameKey" ON "Products" ("TenantId", "NameKey") WHERE "IsDeleted" = false;
```

```ts
const Invisible = /[\u200B-\u200F\u061C\uFEFF\u202A-\u202E\u2066-\u2069]/g
const Marks = /[\u0640\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g

export const NameKeyV2 = (Text: string) =>
  Text.normalize("NFKC").replace(Invisible, "").replace(Marks, "")
    .replace(/[أإآٱ]/g, "ا").replace(/ؤ/g, "و").replace(/[ئىی]/g, "ي").replace(/ة/g, "ه").replace(/ک/g, "ك")
    .replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (D) => String(D.charCodeAt(0) - 0x06f0))
    .toLowerCase().replace(/\s+/g, " ").trim()
```

A shared fixture file of input/key pairs runs against both functions in CI, so they cannot drift. `normalize()` in SQL needs PostgreSQL 13+ and a UTF-8 database; it and every function above are `IMMUTABLE` in PostgreSQL 16 (`SELECT proname, provolatile FROM pg_proc WHERE proname = 'normalize'` shows `i`), so the wrapper can feed a generated column and an index. Rerun the fixture list after a PostgreSQL major upgrade: its Unicode tables can change. `\uXXXX` escapes work inside bracket expressions in both PostgreSQL regexes (with `standard_conforming_strings` on, the default) and JS; never paste the invisible characters themselves into source.

## Verify

- [ ] `[M]` Every pair in the fixture list gives the same key in TS and SQL.
- [ ] `[M]` Creating `احمد` after `أحمد` in one tenant fails at the database.
- [ ] `[S]` A collision report runs before any unique index on a name key is created or rebuilt.
- [ ] `[A]` A username mixing Latin and Cyrillic letters is rejected.

## Pitfalls

- **Normalising the stored display value** → names shown without hamza or diacritics the user typed → separate key column.
- **Different folds in TS and SQL** → the API says free, the index says taken → one fixture list for both.
- **Changing the fold without a migration** → old keys stale, duplicates slip in → versioned function, recompute, report.
- **Missing invisible-character removal** → pasted names look identical but are unique → strip them first.

## Related

`backend/data/search.md` · `backend/data/migrations.md` · `domains/egypt/addresses-governorates.md` · `frontend/rtl-i18n.md`
