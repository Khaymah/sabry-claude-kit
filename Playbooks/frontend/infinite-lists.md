# Infinite lists and feeds

- **Situation:** a feed or list that loads more as you scroll: products in a store, activity feed, notifications, chat history, "load more", "infinite scroll", "the page gets slow after scrolling a lot", "Back loses my place", duplicates while scrolling.
- **Skip when:** an admin table with page numbers, sort and export (`tables-large-data.md`), or a list that is small by nature (under about 100 items).
- **Decision:** `useInfiniteQuery` over keyset (cursor) pagination from the API (`backend/api/pagination.md`), a sentinel observed with `IntersectionObserver` plus a visible "Load more" button, rows virtualised with `@tanstack/react-virtual` once a list can pass 200 items, and `maxPages` bounding memory. The API's cursor shape and the project's list components win over the defaults below; the server-side page cap and tenant scope stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | "Load more" button over cursor pages, page size capped |
| Standard | Auto-load on scroll, virtualisation, scroll restoration on Back, dedupe |
| Advanced | Live feeds with new items on top, bidirectional chat history, very long sessions |

## Rules

### Minimum — always, never cut

- Cursor (keyset) pagination, never offset, for any feed that receives new rows: offset skips or repeats items when rows are inserted while scrolling.
- The cursor is opaque to the client (base64 of the sort key and id); the server validates it and the page size (`Limit` default 20, max 100 per `backend/api/pagination.md`) and returns `400 INVALID_CURSOR` on a malformed cursor; the client asks for 20.
- Query key holds the scope and every filter (`data-fetching.md`); a filter change starts a new list from the first page, never appends to the old one.
- Render a real end state ("You've reached the end") when `hasNextPage` is false, and the error state with Retry for a failed page without dropping loaded pages (`four-states.md`).
- Keep a focusable "Load more" button as the fallback for keyboard and screen-reader users; auto-loading never traps focus or hides the footer forever.

### Standard — adds

- Sentinel observed with `rootMargin: "800px"` so the next page starts before the user hits the end; ignore the trigger while `isFetchingNextPage`.
- Deduplicate by id when flattening pages (`new Map` keyed by `Id`); a row that moved between pages appears once.
- Virtualise with `useVirtualizer` (`estimateSize`, `measureElement` for variable heights, `overscan` 5) once the list can exceed 200 rows.
- `maxPages` (default 10 pages × 20 rows in memory) with `getPreviousPageParam`, which needs the API to return `PrevCursor` (`backend/api/pagination.md` Advanced), so a long scroll does not keep thousands of rows in memory.
- Scroll restoration on Back: keep the query in cache (`gcTime` 5 minutes) and store the scroll offset per list key in `sessionStorage`; restore after the first render. Never refetch from page 1 on Back.
- New items for a feed sorted newest-first show a "3 new items" pill at the top; clicking it refetches the first page. Never shift the content under the user's finger.
- Images in rows have width and height (or aspect ratio) so the virtualiser measures correctly and nothing jumps.

### Advanced — adds

- Chat history loads upward: preserve the scroll anchor (`scrollHeight` difference) when prepending older messages.
- Live inserts from SSE or WebSocket go through `realtime-ui.md`; they update the first page only.
- Public, indexable lists keep crawlable paginated URLs (`?Cursor=` or `?Page=` links) next to the infinite scroll (`seo-technical.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker sends a crafted cursor (`eyJJZCI6Ii0xIn0=`, SQL text, 10 KB string) | Server decodes and validates it with a schema; malformed or oversized cursor returns `400 INVALID_CURSOR`; values are bound as parameters |
| Cursor built from tenant A's row replayed with tenant B's session | Query still filters by the session's tenant; the cursor only positions the scan, so no tenant A row is returned |
| `Limit=100000` in the request | Rejected by the server schema with `400 VALIDATION_FAILED` (or capped at 100 where the project caps); the client always asks for 20 |
| Ten new items inserted while the user is on page 4 | Cursor continues from the last seen key: no duplicates, no skips; the pill shows "10 new" at the top |
| An item on screen is deleted on the server | Next refetch removes it; dedupe prevents a ghost duplicate from a later page |
| Sentinel visible on first render because the first page is short | Next page loads once, then stops when `hasNextPage` is false; no request loop on an empty page |
| User goes to a detail page and presses Back after scrolling 300 items | Same items, same scroll position, no refetch from page 1 |
| A page request fails mid-scroll | Loaded rows stay; an inline error with Retry at the bottom; the observer stops triggering until Retry |
| Data at 100×: user scrolls 5,000 items on a low-end Android | About 30 DOM rows rendered by the virtualiser, `maxPages` keeps 200 rows in memory, the server query uses the index on `(TenantId, CreatedAt DESC, Id DESC)` |
| Twice / parallel: sentinel fires twice quickly, or "Load more" clicked twice | `fetchNextPage` is ignored while `isFetchingNextPage`; one request per page |
| Filter changed while page 3 is loading | Old request cancelled, new list from page 1; the late page 3 never appends to the new list |

## Example — Standard, Next.js + TanStack Query

```tsx
export function useFeed(Filters: FeedFilters) {
  const Scope = useScope()
  return useInfiniteQuery({
    queryKey: FeedKeys.List(Scope, Filters),
    queryFn: ({ pageParam, signal }) => GetFeed({ ...Filters, Cursor: pageParam, Limit: 20 }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (Last) => Last.Meta.NextCursor,
    getPreviousPageParam: (First) => First.Meta.PrevCursor ?? null,
    maxPages: 10,
    gcTime: 5 * 60_000,
  })
}

export function Feed({ Filters }: { Filters: FeedFilters }) {
  const Query = useFeed(Filters)
  const Rows = useMemo(() => [...new Map((Query.data?.pages ?? []).flatMap((P) => P.Data).map((I) => [I.Id, I])).values()], [Query.data])
  const ParentRef = useRef<HTMLDivElement>(null)
  const Virtualizer = useVirtualizer({ count: Rows.length, getScrollElement: () => ParentRef.current, estimateSize: () => 96, overscan: 5 })
  const SentinelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const Node = SentinelRef.current
    if (!Node) return
    const Observer = new IntersectionObserver(([Entry]) => {
      if (Entry.isIntersecting && Query.hasNextPage && !Query.isFetchingNextPage && !Query.isFetchNextPageError) Query.fetchNextPage()
    }, { root: ParentRef.current, rootMargin: "800px" })
    Observer.observe(Node)
    return () => Observer.disconnect()
  }, [Query.hasNextPage, Query.isFetchingNextPage, Query.isFetchNextPageError, Query.fetchNextPage])

  return (
    <div ref={ParentRef} className="h-[80vh] overflow-auto">
      <ul style={{ height: Virtualizer.getTotalSize(), position: "relative" }}>
        {Virtualizer.getVirtualItems().map((V) => (
          <li key={Rows[V.index].Id} data-index={V.index} ref={Virtualizer.measureElement} className="absolute inset-x-0" style={{ transform: `translateY(${V.start}px)` }}>
            <FeedRow Item={Rows[V.index]} />
          </li>
        ))}
      </ul>
      <div ref={SentinelRef} />
      {Query.isFetchNextPageError && <InlineError OnRetry={() => Query.fetchNextPage()} />}
      {Query.hasNextPage ? <button onClick={() => Query.fetchNextPage()} disabled={Query.isFetchingNextPage}>{T("LoadMore")}</button> : <p>{T("EndOfList")}</p>}
    </div>
  )
}
```

The response is `{ Data, Meta: { Limit, HasMore, NextCursor } }` as in `backend/api/pagination.md`. The server side uses a keyset `WHERE ("CreatedAt", "Id") < ($1, $2)` with the tenant filter and `LIMIT $3 + 1` to know whether a next page exists (`backend/api/pagination.md`). Other stacks: SWR `useSWRInfinite` and React Native `FlatList` (`onEndReached`) follow the same cursor, dedupe and end-state rules.

## Verify

- [ ] `[M]` Insert rows while scrolling: no item appears twice and none is skipped.
- [ ] `[M]` A malformed cursor and `Limit=100000` return 400 from the API.
- [ ] `[S]` Scroll 1,000 items: the DOM holds under 50 rows; memory in DevTools stays flat.
- [ ] `[S]` Open an item, press Back: same scroll position, no request for page 1.
- [ ] `[S]` Tab through the list with the keyboard: "Load more" is reachable and works.
- [ ] `[A]` Chat: loading older messages keeps the visible message in place.

## Pitfalls

- **Offset pagination in a live feed** → duplicates and skipped rows → keyset cursor.
- **Observer effect without the in-flight guard** → several requests for the same page → check `isFetchingNextPage`.
- **No `maxPages`, no virtualisation** → tab slows and crashes after long scrolls → both.
- **Key without the filters** → new filter appends to the old list → filters in the key.
- **Auto-load with a footer below** → footer unreachable → stop auto-load after N pages or show the button.

## Related

`backend/api/pagination.md` · `frontend/tables-large-data.md` · `frontend/data-fetching.md` · `frontend/four-states.md` · `frontend/realtime-ui.md` · `frontend/accessibility.md`
