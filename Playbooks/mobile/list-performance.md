# Long lists in the mobile app

- **Situation:** orders, products, customers, notifications or chat in a React Native / Expo app: FlashList vs FlatList, "the wrong row looks selected after scrolling", the previous product's photo flashes in a row, duplicates after new items arrive, pull-to-refresh fires dozens of requests, search-as-you-type showing results for an older word, a chat that should open at the bottom.
- **Skip when:** fewer than about 50 rows that never grow (a settings menu): a plain `ScrollView` is fine. The baseline (release-build measurement, `ScrollView` + `map` ban, sized images, page caps) is `quality/performance/mobile-app-performance.md`; this file adds the list mechanics. Web lists: `frontend/infinite-lists.md`.
- **Decision:** lists that can pass about 50 rows use FlashList v2 (New Architecture) with `keyExtractor` on the server id, `getItemType` for different row layouts, memoised rows whose per-item state is keyed by id (`useRecyclingState` or a parent `Set`), data from a cursor-paged `useInfiniteQuery` flattened and deduplicated by id; pull-to-refresh resets to the first page; realtime changes patch rows by id and new rows wait behind a "new items" pill. Library choice and page size are defaults when the project has none; the server page cap, tenant scope and id-based keys are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any list fed by the API: virtualised, id keys, cursor pages, guarded `onEndReached` |
| Standard | Production: row types, recycled state by id, dedupe, pull-to-refresh reset, debounced search, realtime patching |
| Advanced | Chat, 100k-row offline catalogues, per-release scroll benchmark |

## Rules

### Minimum — always, never cut

- `FlashList` (v2 needs the New Architecture, the default in current Expo SDKs) or `FlatList`; never `ScrollView` + `map` over API data.
- `keyExtractor` returns the server id (or a stable composite like `day:2026-12-03`); never the index.
- Rows are `memo` components; `renderItem` and handlers are stable (`useCallback`); rows receive the row object and primitives, not new inline objects each render.
- Pages come from the server with a cursor (`backend/api/pagination.md`): the app asks `Limit=50`, the server caps at 100 and filters by the caller's tenant.
- `onEndReached` runs only when `hasNextPage && !isFetchingNextPage`, so it cannot double-fetch.
- Every list has loading, empty, error and offline states (`frontend/four-states.md`).

### Standard — adds

- `getItemType` returns the row kind (`"Day"`, `"Order"`, `"Banner"`) so recycled views only receive rows of the same layout.
- Per-row UI state (expanded, swiped, selected) never lives in a plain `useState` inside a recycled row: use `useRecyclingState(Initial, [Row.Id])` or keep it in the parent keyed by id.
- Images in rows use `expo-image` with `recyclingKey={Row.Id}` and a sized thumbnail (`mobile/image-caching.md`).
- Flattened pages are deduplicated by id in `select`; a row moved between pages appears once.
- Pull-to-refresh calls `resetQueries` for the list key (refetches page one only); `refetch()` on an infinite query refetches every loaded page in sequence.
- Search: at least 2 characters, debounced 300 ms, the term in the query key, and the request's `signal` passed to the API client so typing cancels the previous request; Arabic matching is the server's job (`NameKeyV2`, `domains/egypt/arabic-text-search.md`).
- Realtime events (`{ Type, EntityId, Version }` from `backend/api/realtime-sse.md`) patch a cached row only when the event's `Version` is newer; new rows show a "3 new" pill at the top instead of shifting the list under the user's finger.
- Day headers use the tenant's time zone (`backend/data/time-zones.md`), with one `Intl.DateTimeFormat` created per list, not per row.

### Advanced — adds

- Chat and timelines: `maintainVisibleContentPosition` with `startRenderingFromBottom`, older messages via `onStartReached`; prefer this over `inverted` on FlashList v2 (check your version's docs).
- More than ~5,000 local rows: SQLite queries per page with indexes (`quality/performance/mobile-app-performance.md` Advanced); the list reads pages, never the whole table into memory.
- A scroll benchmark (Flashlight or FlashList's `useBenchmark`) on the team's low-end Android per release; a 20% drop blocks it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User expands order #120, scrolls, and order #180 appears expanded | Cannot happen: expanded state is keyed by `Row.Id` (`useRecyclingState`), so a recycled view resets |
| Recycled row briefly shows the previous product's photo | `recyclingKey={Row.Id}` blanks it to the placeholder until the right image loads |
| A new order arrives by SSE while the user is at row 300 | Pill "1 new order"; the list does not jump; tapping the pill scrolls to the top and resets to page one |
| The same order is in page 3 and, after an insert, in page 4 | Shown once: `select` deduplicates by id |
| Pull-to-refresh after scrolling through 40 pages | `resetQueries` loads page one only; one request, not 40 |
| Fast search typing "محمد" then "محمود" | One request per pause; the earlier one is aborted; results for "محمد" never replace those for "محمود" (different query keys) |
| Order deleted on the server while visible in the list | Disappears on the next refresh or its `Deleted` event; opening it before that shows "not available" (`404`) |
| Attacker sends `Limit=100000` or a cursor copied from another tenant's response | Server caps at 100; the cursor only carries sort values, and the query still filters by the caller's tenant, so no foreign rows; a malformed cursor is `400 VALIDATION_FAILED` |
| Old rows: orders created before `Version` existed | Treated as version 0; any event with a version replaces them |
| Data at 100×: user scrolls through 10,000 orders (200 pages) on a 3 GB Android | FlashList keeps only visible rows plus `drawDistance` mounted; row objects are small (about 1 KB, 10 MB total); image memory is bounded by `expo-image`; scrolling stays smooth |
| Twice / parallel: `onEndReached` fires twice at the end of the list | The `isFetchingNextPage` guard plus TanStack's own in-flight check send one request |

## Example — Standard, Expo + FlashList v2 + TanStack Query v5

```tsx
import { FlashList, useRecyclingState } from "@shopify/flash-list"
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query"
import { Image } from "expo-image"
import { memo, useCallback, useMemo } from "react"
import { Pressable, Text, View } from "react-native"

type TOrder = { Id: string; Number: string; CustomerName: string; TotalText: string; CreatedAt: string; ThumbUrl: string | null; Thumbhash: string | null }
type TRow = { Kind: "Day"; Id: string; Label: string } | { Kind: "Order"; Id: string; Order: TOrder }

function ToRows(Pages: { Items: TOrder[] }[], DayFormat: Intl.DateTimeFormat): TRow[] {
  const Rows: TRow[] = []
  const Seen = new Set<string>()
  let LastDay = ""
  for (const O of Pages.flatMap((P) => P.Items)) {
    if (Seen.has(O.Id)) continue
    Seen.add(O.Id)
    const Day = DayFormat.format(new Date(O.CreatedAt))
    if (Day !== LastDay) Rows.push({ Kind: "Day", Id: `day:${Day}`, Label: Day })
    LastDay = Day
    Rows.push({ Kind: "Order", Id: O.Id, Order: O })
  }
  return Rows
}

const OrderRow = memo(function OrderRow({ Order, OnOpen }: { Order: TOrder; OnOpen: (Id: string) => void }) {
  const [Expanded, SetExpanded] = useRecyclingState(false, [Order.Id])
  return (
    <Pressable onPress={() => OnOpen(Order.Id)} onLongPress={() => SetExpanded((E) => !E)} style={{ flexDirection: "row", gap: 12, padding: 12 }}>
      <Image source={Order.ThumbUrl ? { uri: Order.ThumbUrl } : null} placeholder={Order.Thumbhash ? { thumbhash: Order.Thumbhash } : null}
        recyclingKey={Order.Id} contentFit="cover" style={{ width: 56, height: 56, borderRadius: 8 }} />
      <View style={{ flex: 1 }}>
        <Text>{Order.Number} · {Order.CustomerName}</Text>
        <Text>{Order.TotalText}</Text>
        {Expanded ? <OrderQuickActions OrderId={Order.Id} /> : null}
      </View>
    </Pressable>
  )
})

export function OrdersList({ Status, TenantZone }: { Status: string; TenantZone: string }) {
  const Client = useQueryClient()
  const PushOnce = UsePushOnce()
  const DayFormat = useMemo(() => new Intl.DateTimeFormat("ar-EG", { timeZone: TenantZone, dateStyle: "medium" }), [TenantZone])
  const Query = useInfiniteQuery({
    queryKey: ["Orders", Status],
    queryFn: ({ pageParam, signal }) => ListOrders({ Status, Cursor: pageParam, Limit: 50 }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (Last) => Last.NextCursor,
    select: (D) => ToRows(D.pages, DayFormat),
  })
  const OnOpen = useCallback((Id: string) => PushOnce({ pathname: "/orders/[id]", params: { id: Id } }), [PushOnce])
  const Rows = Query.data ?? []
  return (
    <FlashList
      data={Rows}
      keyExtractor={(R) => R.Id}
      getItemType={(R) => R.Kind}
      renderItem={({ item }) => item.Kind === "Day" ? <DayHeader Label={item.Label} /> : <OrderRow Order={item.Order} OnOpen={OnOpen} />}
      onEndReached={() => { if (Query.hasNextPage && !Query.isFetchingNextPage) void Query.fetchNextPage() }}
      onEndReachedThreshold={0.5}
      refreshing={Query.isRefetching && !Query.isFetchingNextPage}
      onRefresh={() => void Client.resetQueries({ queryKey: ["Orders", Status] })}
      ListEmptyComponent={Query.isPending ? <ListSkeleton /> : <EmptyOrders />}
      ListFooterComponent={Query.isFetchingNextPage ? <ListSpinner /> : null}
    />
  )
}
```

`ListOrders` calls `ApiFetch` with the query's `signal` (`mobile/api-client-mobile.md`), so a changed key cancels the old request. `TotalText` is formatted from minor units when the page is parsed, not in the row. `UsePushOnce` is the double-tap guard from `mobile/navigation.md`; `DayHeader`, `OrderQuickActions`, `ListSkeleton`, `EmptyOrders` and `ListSpinner` are house components. No `estimatedItemSize`: FlashList v2 measures rows itself. Typechecked with `tsc --strict` against `@shopify/flash-list` 2.3 (`useRecyclingState`, `getItemType`), `expo-image` 58.0 (`recyclingKey`, thumbhash placeholder) and `@tanstack/react-query` 5.108.

Other stacks: FlatList with `getItemLayout` for fixed rows on the old architecture; Flutter `ListView.builder` with `ValueKey(Row.Id)` and state kept outside the row.

## Verify

- [ ] `[M]` `grep -rn "keyExtractor" src/ | grep -i index` finds nothing.
- [ ] `[M]` Scroll to the end on a slow network: one request per page in the network log.
- [ ] `[S]` Expand a row, scroll 200 rows down and back: only that row is expanded.
- [ ] `[S]` Load 20 pages, pull to refresh: one request.
- [ ] `[S]` Type a search term fast: earlier requests show as cancelled; the shown results match the last term.
- [ ] `[A]` The per-release scroll benchmark on the low-end Android is within 20% of the last release.

## Pitfalls

- **`useState` for "expanded" inside a recycled row** → state appears on another item → `useRecyclingState` keyed by id.
- **`keyExtractor={(_, I) => String(I)}`** → wrong rows animate and keep stale images → server id.
- **`refetch()` on an infinite list for pull-to-refresh** → every loaded page refetched in sequence → `resetQueries`.
- **Formatting dates and money in every render** → dropped frames → format once per page.

## Related

`quality/performance/mobile-app-performance.md` · `mobile/image-caching.md` · `mobile/api-client-mobile.md` · `mobile/navigation.md` · `frontend/infinite-lists.md` · `backend/api/pagination.md` · `backend/api/realtime-sse.md` · `domains/egypt/arabic-text-search.md`
