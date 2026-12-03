# Filters in the URL

- **Situation:** filter bars and panels on any screen (lists, dashboards, reports, maps, calendars): "the filter resets when I press Back", "send me the link with the same filters", "refresh loses my filters", date presets like "last 7 days", multi-select status, a customer picker in the filter, filter chips and "clear all". Table paging, sorting and export: `frontend/tables-large-data.md`.
- **Skip when:** the filter is a short-lived local toggle nobody would share or reload (expand a section, a modal's tab).
- **Decision:** the URL search params are the only home of filter state: one Zod schema per screen parses them with a fallback per key (invalid becomes the default, never a crash), one helper writes them (`replace` while typing, defaults omitted, page reset), server components parse the same `searchParams` with the same schema, and the API re-validates everything with the tenant from the session. Relative ranges are stored as tokens (`Range=last7`), not resolved dates. The project's URL helper (`nuqs` or its own), parameter names and separators win over the defaults below; server-side validation, the tenant filter and no personal data in URLs stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few single-value filters on one screen |
| Standard | Multi-select, date ranges, entity pickers, chips, server components reading filters |
| Advanced | Saved and shared views, deep filter builders, filters shared across several widgets |

## Rules

### Minimum — always, never cut

- One schema per screen, each key with `.catch(Default)`, so `?Status=Hacked&Size=-1` renders the default view; the API still answers `400 VALIDATION_FAILED` for what the client should never send.
- Filter values are names from an allow-list or typed ids; nothing in the URL names a column, an operator or SQL (`backend/api/filters-sorting.md`).
- Never put tokens, national ids or other personal data in the URL: it lands in history, server logs, analytics and shared links. A phone or national-id search sends its term in the request body and is not mirrored in the URL.
- Components read filters from the URL; never keep a second copy in `useState` that can drift, except the draft text of a box being typed.
- Every filter change resets the page or cursor.

### Standard — adds

- Defaults are omitted from the URL (`/orders`, not `/orders?Status=All&Page=1`), so one view has one link.
- Multi-select uses one key with comma-separated values (`Status=Paid,Pending`), deduplicated and capped (default 50 values); arrays are sorted before writing so the same selection gives the same URL and the same query key.
- Date ranges are local dates in the tenant zone (`From=2026-11-01&To=2026-11-30`) or a preset token (`Range=last7`, `Range=thisMonth`) resolved at load time; the server converts with `DayBounds` and caps the span at 366 days (`backend/data/time-zones.md`).
- Text boxes write to the URL after a 300 ms pause with `replace`; discrete choices (status chip, preset) may `push`, so Back undoes one choice, not each keystroke.
- On server-component pages, wrap the navigation in `useTransition` and dim the old results while `isPending`, so the screen does not freeze or flash empty.
- Entity filters (`CustomerId=…`) show a chip with the name fetched by id; an id the viewer cannot see shows "Unavailable" with a remove button.
- Each active filter shows as a removable chip with an accessible name ("Remove filter: Status Paid") and a "Clear all".
- Write only the schema's keys; keep unrelated params (`utm_*`, `Ref`) as they are.

### Advanced — adds

- Saved views store the parsed object, not the URL string (`backend/workflows/saved-filters-views.md`); opening a view writes its params to the URL.
- Several widgets on one dashboard read the same params through one hook, so one change refetches each widget once.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `?Status=Hacked&Page=-5&Sort=Password` | Page renders defaults (`Status` all, `Page=1`, default sort); the URL is rewritten clean with `replace` |
| Link shared to a colleague in another company containing `CustomerId` of the sender's customer | The list is empty for them (the server adds their tenant); the chip shows "Unavailable"; nothing about the customer leaks |
| Attacker crafts `CustomerId=<other tenant's id>` to see that customer's orders | The server filter runs inside the viewer's tenant: empty result, and the name lookup is `404` |
| `Range=last7` link opened next month | Resolves to the last 7 days at open time, not the dates of the day it was shared |
| Range crosses the Cairo clock change or midnight | Local dates go to the server; `DayBounds` gives the right instants; no hour lost |
| User selects 400 customers in the filter | Capped at 50 with a message; the bigger set is a saved view or a group filter, never a 20 KB URL that hits `414 URI Too Long` at Nginx |
| User presses Back after five status clicks and typing a search | Back undoes one status choice at a time; the typing made one history entry |
| Twice / parallel: user toggles filters quickly | Each URL maps to its own query key; superseded requests abort through `signal`; only the latest result renders |
| Data at 100×: the customer filter has 50,000 options | The picker searches on the server (`frontend/search-as-you-type.md`); the URL holds ids only |
| Same selection in a different order (`Paid,Pending` vs `Pending,Paid`) | Normalised to one order: one URL, one cache entry |
| Old link from before a filter was renamed (`State=Open`) | Unknown key ignored, defaults shown; a renamed key is mapped once in the schema's preprocess for a release, then removed |

## Example — Standard, Next.js App Router

```tsx
import { z } from "zod"

const Statuses = ["Pending", "Paid", "Cancelled"] as const

export const OrderFilters = z.object({
  Status: z.preprocess(
    (V) => (typeof V === "string" ? [...new Set(V.split(","))].slice(0, 50).sort() : undefined),
    z.array(z.enum(Statuses)).max(50),
  ).optional().catch(undefined),
  Range: z.enum(["today", "last7", "thisMonth", "custom"]).catch("last7"),
  From: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
  To: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
  Page: z.coerce.number().int().min(1).max(500).catch(1),
})
export type TOrderFilters = z.infer<typeof OrderFilters>
const Defaults: Partial<Record<keyof TOrderFilters, string>> = { Range: "last7", Page: "1" }

export function ToSearch(Current: URLSearchParams, Patch: Partial<TOrderFilters>) {
  const Next = new URLSearchParams(Current)
  for (const [K, V] of Object.entries(Patch)) {
    const Text = Array.isArray(V) ? [...V].sort().join(",") : V === undefined ? "" : String(V)
    Text === "" || Text === Defaults[K as keyof TOrderFilters] ? Next.delete(K) : Next.set(K, Text)
  }
  if (!("Page" in Patch)) Next.delete("Page")
  return Next.toString()
}

export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const Raw = await searchParams
  const Filters = OrderFilters.parse(Object.fromEntries(Object.entries(Raw).map(([K, V]) => [K, Array.isArray(V) ? V[0] : V])))
  return <OrdersView Initial={await GetOrders(Filters)} Filters={Filters} />
}
```

The client side calls `startTransition(() => Router.replace(`${Pathname}?${ToSearch(Search, Patch)}`))` and reads `isPending` to dim the list. On load, when `ToSearch(Search, Filters)` differs from the current query (a hand-edited or stale link), the client `replace`s the URL with it, so the address bar shows the clean view. Other stacks: `nuqs` parsers (`parseAsArrayOf`, `parseAsStringLiteral`, `createSearchParamsCache` on the server) give the same behaviour; Vue Router uses `router.replace({ query })` with the same schema.

## Verify

- [ ] `[M]` Reload and a shared link restore the same filters and results.
- [ ] `[M]` `?Status=Hacked&Page=-5` shows the default view, no error page.
- [ ] `[M]` No phone or national id appears in the URL after searching by them.
- [ ] `[S]` Typing a search creates one history entry; Back leaves the filter screen after one step per chip choice.
- [ ] `[S]` A `CustomerId` from another tenant shows "Unavailable" and an empty list.
- [ ] `[A]` Opening a saved view writes its filters to the URL and the link reproduces it.

## Pitfalls

- **Filters copied into `useState` and synced with effects** → Back and the screen disagree → read from the URL.
- **`push` on every keystroke** → Back walks through each letter → `replace` after a pause.
- **Resolved dates saved for "last 7 days"** → the link shows stale data next month → preset tokens.
- **`schema.parse` without `.catch`** → a hand-edited link crashes the page → fallback per key.
- **Unsorted multi-values** → duplicate cache entries and different links for the same view → normalise.

## Related

`frontend/tables-large-data.md` · `frontend/client-state.md` · `frontend/data-fetching.md` · `backend/api/filters-sorting.md` · `backend/workflows/saved-filters-views.md` · `backend/data/time-zones.md`
