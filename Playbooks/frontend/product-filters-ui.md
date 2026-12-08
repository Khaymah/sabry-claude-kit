# Product filters UI

- **Situation:** the storefront category or search page with filters: brand, size, colour, price range, rating, "in stock only", sort by price or newest, counts next to each option "(23)", a filter sheet on mobile with "Show 120 products", "the counts are wrong after I pick a brand", "Google indexed thousands of filter pages", a brand list of 2,000 names, "عايز افلتر بالمقاس واللون مع بعض".
- **Skip when:** admin tables and reports (`frontend/tables-large-data.md`); the URL mechanics of any filter bar (schema per screen, chips, defaults, Back): `frontend/filters-url-state.md`, which this file builds on. Server-side filtering and the search engine: `backend/api/filters-sorting.md`, `backend/data/search.md`.
- **Decision:** the product list and its facets come from one server response for the current URL, where each facet's counts are computed with every other selected filter applied but not its own (so picking one brand still shows how many products the other brands have); the client never counts or filters products itself. Selections live in the URL through the screen's schema, values are ids or slugs from the facet response, the price range travels as whole currency units, and filtered combinations are `noindex` except the ones the owner chose to rank. Facet names, caps and the price unit are defaults when the project has none; the project's facet components and URL format win. Server-side validation and tenant scope, allow-listed facet keys, and no client-side filtering of a partial list stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few fixed filters (category, price, in stock) and sort, no counts |
| Standard | Facets with counts from the server, multi-select per facet, mobile sheet, chips, SEO rules for filtered URLs |
| Advanced | Search engine facets (Meilisearch, Typesense) for large catalogues, facet search inside long lists, indexable landing combinations |

## Rules

### Minimum — always, never cut

- Filtering and counting happen on the server over the whole catalogue; never fetch a page of products and filter or count it in the browser.
- Allowed facet keys and values come from the server's facet response (ids or slugs); the URL schema rejects anything else with a fallback (`frontend/filters-url-state.md`), and the API re-validates and adds the tenant and `Published` filter.
- Price filters are whole currency units in the URL (`PriceMin=200&PriceMax=500`), integers 0 to a cap; the API converts to minor units once (`backend/data/money.md`). Labels show prices with `FormatMoney`.
- The sort is an enum (`Newest`, `PriceAsc`, `PriceDesc`, `BestSelling`) with a tiebreaker on the server, never a column name from the URL.
- Every change resets the page or cursor; results never mix pages from two filter states.

### Standard — adds

- Facet counts are disjunctive: within a facet, options are OR (Brand A or B); between facets, AND (brand and size); each facet's counts ignore its own selection. The server returns them; the client only renders.
- Options with count 0 stay visible but disabled when selected filters cause it (so the user understands why), except when the list is long; then they are hidden behind "عرض الكل".
- Each facet is a `<fieldset>` with a `<legend>`; options are checkboxes (multi) or radios (single) with the count inside the label ("أديداس (٢٣)"); colour swatches have a text name, never colour alone.
- Desktop applies each change at once (`Router.push` for a checkbox, `replace` for typed price inputs, inside `startTransition`, results dimmed while pending); mobile opens a full-height sheet where changes are drafts and the button shows the server's count for the draft ("عرض ١٢٠ منتج"), applied on press.
- After results update, a polite live region announces the total ("١٢٠ منتج"); focus stays on the control that changed.
- Long facets (over 10 options) show the top 10 by count and a "عرض الكل" with a search box; the search matches Arabic forms through the server (`NameKeyV2`) or a client fold of the returned list, never a raw `includes`.
- Values in the URL that no longer exist (discontinued brand in a shared link) are ignored by the query and shown as a removable chip "غير متاح".
- SEO: pages with any filter or non-default sort render `<meta name="robots" content="noindex, follow">` and a canonical to the category, except allow-listed combinations (for example category + one brand) that have their own title and text (`frontend/seo-technical.md`).
- Price range: two inputs (min and max) with a slider as an extra, not the only control; min above max is swapped on blur, not rejected.

### Advanced — adds

- Facets from a search engine with tenant-scoped keys issued by the backend; the facet count of a value is the engine's, never recomputed.
- Landing pages for chosen combinations (`/shoes/adidas`) with static titles, served from the same query.
- Facet order per category set by merchandisers (data, not code).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User picks Brand A | Brand list still shows counts for B and C (disjunctive); size and colour counts shrink to Brand A's products |
| Selection leads to zero products | Empty (filtered) state with the active chips and "مسح الفلاتر" (`frontend/four-states.md`); options that would give results stay enabled |
| Shared link with a brand id that was discontinued | List ignores it; chip "غير متاح" with remove; no error page |
| Two checkboxes clicked within 200 ms (Twice / parallel) | Two history entries (discrete choices push); the first request is aborted; the screen shows results for both selections only |
| Attacker sends `Brand=` with 500 ids, `PriceMax=-1` or `Sort=Cost` | Client schema falls back to defaults; the API answers `400 VALIDATION_FAILED` for anything sent directly; no column or cost exposure |
| Data at 100×: 200,000 products, 2,000 brands | One request returns the page of 24 products plus facets (top values per facet); facet counts come from the engine or an indexed aggregate, not a scan per facet; the brand list is searched on demand |
| Googlebot follows filter links on a category with 8 facets | Filtered pages are `noindex, follow` with a canonical to the category; only allow-listed combinations are indexable; no crawl trap of millions of URLs in the sitemap |
| Mobile sheet: user changes 4 filters then closes without applying | Draft discarded; the page and URL keep the previous filters |
| `PriceMin=500&PriceMax=200` | Swapped to 200–500 on parse; the inputs show the corrected range |
| Arabic search "اديداس" inside the brand list where the label is "أديداس" | Matches through folding; shows the option |
| Back button after three filter changes | Discrete choices pushed history, so Back undoes the last choice; text inputs used `replace` (`frontend/filters-url-state.md`) |

## Example — Standard, Next.js App Router

```tsx
type FacetValue = { Id: string; Label: string; Count: number; Selected: boolean }
type Facet = { Key: "Brand" | "Size" | "Color"; Title: string; Values: FacetValue[] }

export function FacetGroup({ Facet, OnToggle }: { Facet: Facet; OnToggle: (Key: Facet["Key"], Id: string) => void }) {
  const [ShowAll, SetShowAll] = useState(false)
  const Shown = ShowAll ? Facet.Values : Facet.Values.slice(0, 10)
  return (
    <fieldset className="border-b py-4">
      <legend className="font-semibold">{Facet.Title}</legend>
      <ul className="mt-2 space-y-1">
        {Shown.map((Value) => {
          const Id = `${Facet.Key}-${Value.Id}`
          const Disabled = Value.Count === 0 && !Value.Selected
          return (
            <li key={Value.Id} className="flex min-h-11 items-center gap-2">
              <input id={Id} type="checkbox" checked={Value.Selected} disabled={Disabled} onChange={() => OnToggle(Facet.Key, Value.Id)} className="size-5 focus-visible:ring-2" />
              <label htmlFor={Id} className={Disabled ? "text-gray-500" : undefined}>
                <bdi>{Value.Label}</bdi> <span className="tabular-nums">({Digits.format(Value.Count)})</span>
              </label>
            </li>
          )
        })}
      </ul>
      {Facet.Values.length > 10 && (
        <button type="button" onClick={() => SetShowAll((V) => !V)} aria-expanded={ShowAll} className="mt-2 text-sm underline focus-visible:ring-2">
          {ShowAll ? Labels.ShowLess : Labels.ShowAll}
        </button>
      )}
    </fieldset>
  )
}

export function useToggleFacet() {
  const Router = useRouter()
  const Pathname = usePathname()
  const Search = useSearchParams()
  const [Pending, StartTransition] = useTransition()
  const Latest = useRef<URLSearchParams | null>(null)
  useEffect(() => { Latest.current = null }, [Search])
  const Toggle = (Key: Facet["Key"], Id: string) => {
    const Base = Latest.current ?? new URLSearchParams(Search)
    const Current = new Set((Base.get(Key) ?? "").split(",").filter(Boolean))
    Current.has(Id) ? Current.delete(Id) : Current.add(Id)
    const Next = ToSearch(Base, { [Key]: [...Current] })
    Latest.current = new URLSearchParams(Next)
    StartTransition(() => Router.push(`${Pathname}?${Next}`, { scroll: false }))
  }
  return { Toggle, Pending }
}

const FilterKeys = new Set(["Brand", "Size", "Color", "PriceMin", "PriceMax", "InStock", "Sort"])

export async function generateMetadata({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const Filtered = Object.keys(await searchParams).some((K) => FilterKeys.has(K))
  return { robots: Filtered ? { index: false, follow: true } : undefined }
}
```

`Latest` holds the URL just requested, so a second click before the first navigation commits builds on it instead of the stale `useSearchParams` value and keeps both selections. `ToSearch` is the helper from `frontend/filters-url-state.md` (sorts and dedupes arrays, drops defaults, resets the page); this screen's schema lists `Brand`, `Size`, `Color` as arrays of up to 50 ids. `generateMetadata` marks every filtered or sorted URL `noindex, follow` (tracking parameters such as `utm_source` do not count as filters); the category's canonical is set in its layout, and allow-listed combinations override both. `Digits` is `new Intl.NumberFormat("ar-EG")`. Other stacks: `nuqs` parsers for the arrays; Algolia or Meilisearch InstantSearch widgets give disjunctive facets natively, with the same URL and SEO rules.

## Verify

- [ ] `[M]` The network shows the server returning the filtered page; the browser never downloads all products.
- [ ] `[M]` `?Sort=Cost&PriceMax=-1` renders the default view; the same request to the API returns `400`.
- [ ] `[S]` Pick a brand: other brands keep their counts; sizes update.
- [ ] `[S]` View source of a filtered URL: `noindex, follow` and a canonical to the category.
- [ ] `[S]` Mobile: changes in the sheet do not apply until "عرض ١٢٠ منتج"; closing discards them.
- [ ] `[A]` An allow-listed landing combination is indexable with its own title.

## Pitfalls

- **Filtering the loaded page in JavaScript** → wrong totals and missing products → server filters.
- **Counts that apply a facet's own selection** → every other brand shows 0 after picking one → disjunctive counts.
- **Every filter URL indexable** → crawl budget wasted, duplicate content → `noindex, follow` except chosen combos.
- **Slider as the only price control** → unusable by keyboard and screen readers → two inputs plus slider.

## Related

`frontend/filters-url-state.md` · `backend/api/filters-sorting.md` · `backend/data/search.md` · `frontend/seo-technical.md` · `frontend/four-states.md` · `domains/egypt/arabic-text-search.md` · `domains/commerce/product-variants-skus.md`
