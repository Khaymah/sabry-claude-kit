# React re-render performance

- **Situation:** typing in a form lags, the whole page re-renders when one field changes, a table of hundreds of rows flickers on every live update, "React DevTools shows everything highlighted", "should I wrap everything in `useMemo`", context or a global store causing re-renders, the React Compiler.
- **Skip when:** the slowness is the first load (bundle, hydration, waterfalls: `frontend/web-performance.md`, `quality/performance/hydration-cost.md`, `quality/performance/request-waterfalls.md`), or one interaction blocked by a long task outside React (`quality/performance/core-web-vitals-inp.md`). Data volume rules for lists: `frontend/tables-large-data.md`.
- **Decision:** find the re-render with the React DevTools Profiler before changing code, then fix its cause in this order: move state down to the component that uses it, subscribe to the smallest slice (store selectors, `useWatch`, split contexts), give list items stable `key`s and props, virtualise long lists, and only then memoise (or let the React Compiler do it). The project's state library and compiler setting win; never caching data across tenants or users is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any React screen: no state at the root that only a leaf needs, stable keys, lists past 100 rows virtualised |
| Standard | Data-heavy screens (POS, dashboards, big forms, live lists): profiler trace before and after each fix, selector subscriptions, batched live updates |
| Advanced | Low-end device targets or very busy screens: React Compiler enabled and measured, render-count tests on the hot components |

## Rules

### Minimum — always, never cut

- State lives in the lowest component that needs it. A search box's text is not in the page component that also renders the table.
- List `key` is the row's `Id`, never the array index or `Math.random()`; index keys remount rows and move input state to the wrong row after an insert or sort.
- A context `value` is never a new object literal per render: memoise it, or split it into a state context and a stable actions context. Fast-changing values (cursor position, timer, form text) never go into a context read by the whole app.
- Lists that can pass about 100 rows render virtualised (`@tanstack/react-virtual`), about 30 DOM rows at a time.
- Memoised data and caches are keyed by tenant and user: switching company remounts the app shell (`key={TenantId}`) or clears the query cache (`frontend/data-fetching.md`), so no list from the previous tenant is shown, even for one frame.
- User-supplied text has length caps on the server; the client never renders an unbounded array from the API.

### Standard — adds

- Every render fix starts and ends with a React DevTools Profiler recording ("Record why each component rendered while profiling" on), with the commit time of the interaction before and after written in the PR.
- Global stores are read through selectors that return the smallest value: Zustand `useStore((S) => S.Count)`; several fields with `useShallow`; Redux `useSelector` returning primitives. Never subscribe to the whole store.
- TanStack Query: derive with `select`, keep the default tracked `notifyOnChangeProps`, and never copy query data into `useState`.
- react-hook-form: no `watch()` at the form root for live previews; `useWatch({ control, name })` inside the small component that shows the value.
- Live updates come only through the app's one `RealtimeProvider` (`frontend/realtime-ui.md`): it drops repeated event ids and batches invalidations (one per key per 500 ms). A refetched list keeps unchanged rows' object identity (TanStack Query structural sharing, on by default), so `memo` rows that receive those row objects do not re-render; never a second `EventSource` per screen.
- `memo` on a row component only together with stable props: callbacks from `useCallback` or passed as one stable handler taking the row id, objects built outside the render.

### Advanced — adds

- React Compiler (`babel-plugin-react-compiler`; in Next.js 15 `experimental.reactCompiler`, checked on 15.5; newer majors may move it, check your version) turned on gradually first (`compilationMode: "annotation"` with `"use memo"` on chosen components), profiled before and after; manual `useMemo` and `useCallback` are removed only where the compiler output is measured equal.
- Render-count tests for the hottest components (POS cart line, order row): typing one character re-renders at most the input and its direct display.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Typing in a 40-field invoice form where the root calls `watch()` | Each keystroke re-renders only the field and its preview (`useWatch` in the preview); commit under 16 ms on a 4× throttled CPU |
| `ThemeContext` value `{ Theme, SetTheme }` created inline in the root | Every consumer re-renders on any root render; memoised value or split contexts remove those commits from the profiler |
| A row added at the top of a table keyed by index | Keyed by `Id`: existing rows keep their DOM and input state; no row shows another row's half-typed quantity |
| Kitchen screen receives 50 order events per second | The provider batches them into one invalidation per key per 500 ms; structural sharing keeps unchanged rows identical, so only changed rows re-render; no dropped frames on a mid-range tablet |
| Data at 100×: order table grows from 50 to 5,000 rows | Virtualised: about 30 rows in the DOM, scroll stays smooth, filter input stays responsive; the server still pages at 100 (`backend/api/pagination.md`) |
| Twice / parallel: the same SSE event delivered twice after a reconnect | The provider skips the already seen event id; even a repeated refetch returns equal data, structural sharing keeps the same references, and no row re-renders |
| User switches from company A to company B | App shell remounts with `key={TenantId}` and the query cache for A is cleared; memoised selectors never return A's rows on B's screen |
| Attacker: a product description of 2 MB or a comment thread of 20,000 items | The API rejects text over its schema cap with `400 VALIDATION_FAILED` and pages the thread; the client never tries to render it all |
| Zustand selector returns a new object `(S) => ({ A: S.A, B: S.B })` without `useShallow` | Re-renders on every store change (and on v5 can loop); `useShallow` or two primitive selectors |
| React Compiler enabled on a component that mutates props or reads refs during render | The compiler skips or mis-memoises it; the ESLint rule (`eslint-plugin-react-hooks` recent versions include the compiler rules) flags it, and the component is fixed before the rollout |

## Example — Standard, React + TanStack Query + react-hook-form

```tsx
const CartStateContext = createContext<TCartLine[]>([])
const CartActionsContext = createContext<TCartActions | null>(null)

export function CartProvider({ children }: { children: React.ReactNode }) {
  const [Lines, SetLines] = useState<TCartLine[]>([])
  const Actions = useMemo<TCartActions>(() => ({
    SetQuantity: (Id, Quantity) => SetLines((L) => L.map((X) => (X.Id === Id ? { ...X, Quantity } : X))),
    Remove: (Id) => SetLines((L) => L.filter((X) => X.Id !== Id)),
  }), [])
  return (
    <CartActionsContext.Provider value={Actions}>
      <CartStateContext.Provider value={Lines}>{children}</CartStateContext.Provider>
    </CartActionsContext.Provider>
  )
}

const OrderRow = memo(function OrderRow({ Row, OnOpen }: { Row: TOrderRow; OnOpen: (Id: string) => void }) {
  return <tr onClick={() => OnOpen(Row.Id)}><td>{Row.Number}</td><td>{Row.Status}</td></tr>
})

export function TotalPreview({ control }: { control: Control<TInvoiceForm> }) {
  const [Lines, Currency] = useWatch({ control, name: ["Lines", "Currency"] })
  return <output>{FormatMoney(SumLinesMinor(Lines), Currency, "ar-EG")}</output>
}

export function OrdersTable({ Filters }: { Filters: OrderFilters }) {
  const Router = useRouter()
  const { data: Rows = [] } = useOrders(Filters)
  const OnOpen = useCallback((Id: string) => Router.push(`/orders/${Id}`), [Router])
  return <table><tbody>{Rows.map((Row) => <OrderRow key={Row.Id} Row={Row} OnOpen={OnOpen} />)}</tbody></table>
}
```

Components that only change the cart read `CartActionsContext` and never re-render when lines change. `OnOpen` is one `useCallback` in the table and each `Row` keeps its identity across refetches when unchanged, so `memo` on rows holds when `RealtimeProvider` (`frontend/realtime-ui.md`) invalidates the list. `useOrders` and its keys (company, branch, user first) are `frontend/data-fetching.md`; `FormatMoney` is the display formatter of `frontend/rtl-i18n.md`. Past about 100 rows the table body is virtualised (`frontend/tables-large-data.md`).

Other stacks: Vue uses `computed` and `shallowRef` for big arrays; React Native uses the same rules plus FlashList (`quality/performance/mobile-app-performance.md`).

## Verify

- [ ] `[M]` `grep -rnE "key=\{(i|index|idx)\}" src/` finds nothing on lists that can be sorted, filtered or inserted into.
- [ ] `[M]` Switching tenant in the app shows no row of the previous tenant (e2e test with two seeded tenants).
- [ ] `[S]` Profiler recording of typing one character in the biggest form: only the field and its preview commit.
- [ ] `[S]` `grep -rn "useStore()" src/` (whole-store subscriptions) returns nothing.
- [ ] `[A]` Render-count test on the cart line passes; compiler enabled with before/after numbers recorded.

## Pitfalls

- **`useMemo` and `useCallback` everywhere before profiling** → more code, same lag → measure, then move state down.
- **`memo` row with an inline `onClick={() => …}` prop from the parent** → memo never holds → stable handler taking the id.
- **Copying query data into `useState`** → two sources of truth and double renders → read the query, derive with `select`.
- **One app-wide context holding user, theme, cart and notifications** → any change re-renders everything → split by change rate.

## Related

`frontend/web-performance.md` · `frontend/client-state.md` · `frontend/data-fetching.md` · `frontend/forms.md` · `frontend/tables-large-data.md` · `frontend/realtime-ui.md` · `backend/api/realtime-sse.md`
