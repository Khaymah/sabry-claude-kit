# Client state

- **Situation:** "where do I keep this state": global store, Zustand, Redux, Context, cart before checkout, sidebar and theme, filters, selected rows, "the state leaks between users", "the page flickers after load", hydration mismatch, prop drilling.
- **Skip when:** the screen only shows server data and a form (then `data-fetching.md` and `forms.md` are the whole answer).
- **Decision:** each kind of state has one home: server data in TanStack Query, shareable view state (filters, tab, page, sort) in the URL, form input in react-hook-form, short-lived UI state in `useState`, and only the rare truly global client state (theme, sidebar, a guest cart) in a small Zustand store created per request inside a provider. The project's existing store library and conventions win over the defaults below; the no-shared-module-store and nothing-sensitive-in-browser-storage rules stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | `useState`, URL params and the query cache; no store library |
| Standard | Some cross-page client state, persisted preferences, guest cart |
| Advanced | Complex editors, undo/redo, collaborative or offline state |

## Rules

### Minimum — always, never cut

- Never copy server data into a store or `useState`; read it from the query and derive (`data-fetching.md`). Two copies drift.
- Never a module-level store (`export const useStore = create(…)`) in an App Router app that renders on the server: it is one object for every request on the server, so user A's state can render for user B. Create the store in a provider with `useRef` / `useState` initialiser.
- Never put tokens, personal data (national id, phone of others), card data or permission flags in `localStorage`, `sessionStorage` or a persisted store. Permissions come from the server per session (`auth-ui.md`).
- State that should survive a refresh or be shareable by link (filters, tab, page, selected id) lives in the URL and is parsed with a Zod schema with defaults; an invalid value falls back, never crashes.
- Logout clears every client store and persisted key, not only the query cache.

### Standard — adds

- URL state through one helper (`nuqs` or a typed `useSearchParams` wrapper); typing in a filter uses `router.replace`, not `push`, so Back leaves the page instead of undoing each keystroke.
- Persisted keys are namespaced and versioned: `App:<UserId>:Prefs:v2`, with a `migrate` from the previous version; an unknown version is dropped, never trusted.
- Read browser storage only after mount or through `useSyncExternalStore` with a server snapshot; never during the server render (hydration mismatch and flicker). Theme uses a cookie read on the server so the first paint is right.
- Components subscribe with selectors (`useStore((S) => S.Count)`), never the whole store; Context holds rarely-changing values only (scope, locale, theme), split per concern.
- Guest cart in a store stores product ids and quantities only; prices and totals are always fetched from the server at display and at checkout (`backend/data/money.md`).
- Scope switch (company, branch) resets the stores tied to the old scope, same as the query cache (`data-fetching.md`).
- Cross-tab: persisted stores listen to the `storage` event and rehydrate; on a user change in another tab, reload.

### Advanced — adds

- Editors with undo/redo keep a bounded history (default 100 steps) of patches, not full snapshots.
- Derived heavy values are memoised selectors; profile before adding `useMemo` everywhere.
- Offline or collaborative state belongs to a local database and a sync protocol, not a store (`offline-pwa-web.md`, `mobile/offline-sync.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two users render pages on the same server instance at the same time | Each request has its own store from the provider; no value set for user A appears in user B's HTML |
| Persisted cart from user A, user B logs in on the same browser | Keys carry `UserId`; logout cleared A's keys; B starts empty or with B's own server cart |
| Attacker edits `localStorage` to set `IsAdmin: true` or a price of 1 | No effect: the UI reads permissions from the server session and prices from the API; the API enforces both |
| URL `?Page=-5&Size=100000&Sort=Password` | Schema falls back to `Page=1`, `Size=20`, default sort; the server also rejects out-of-range values with 400 |
| Persisted store written by an older release with a renamed field | `migrate` maps it, or the version mismatch drops it; the app never crashes on `undefined` |
| `localStorage` throws (Safari private mode, quota full) | Store works in memory for the session; no crash, a warning is logged once |
| Theme stored only in `localStorage` | First paint flashes the wrong theme; fixed by a cookie read on the server |
| Data at 100×: store with 10,000 selected row ids, 200 rows subscribed | Selection is a `Set` keyed by id; each row subscribes to `S.Selected.has(Id)` so a toggle re-renders one row, not 200 |
| Twice / parallel: two tabs change the same persisted preference | Last write wins; the other tab rehydrates on the `storage` event and shows the same value within a second |
| Back button after filtering 5 times | One history entry for the filter screen (`replace`), Back leaves the page |

## Example — Standard, Next.js + Zustand

```tsx
"use client"

type UiState = { SidebarOpen: boolean; Selected: Set<string>; ToggleSidebar: () => void; ToggleRow: (Id: string) => void; Reset: () => void }

const CreateUiStore = (Initial: { SidebarOpen: boolean }) =>
  createStore<UiState>()((SetState) => ({
    SidebarOpen: Initial.SidebarOpen,
    Selected: new Set<string>(),
    ToggleSidebar: () => SetState((S) => ({ SidebarOpen: !S.SidebarOpen })),
    ToggleRow: (Id) => SetState((S) => {
      const Next = new Set(S.Selected)
      Next.has(Id) ? Next.delete(Id) : Next.add(Id)
      return { Selected: Next }
    }),
    Reset: () => SetState({ Selected: new Set<string>() }),
  }))

const UiContext = createContext<ReturnType<typeof CreateUiStore> | null>(null)

export function UiProvider({ SidebarOpen, children }: { SidebarOpen: boolean; children: React.ReactNode }) {
  const [Store] = useState(() => CreateUiStore({ SidebarOpen }))
  const Scope = useScope()
  useEffect(() => Store.getState().Reset(), [Scope.CompanyId, Scope.BranchId, Store])
  return <UiContext.Provider value={Store}>{children}</UiContext.Provider>
}

export function useUi<T>(Selector: (S: UiState) => T) {
  const Store = useContext(UiContext)
  if (!Store) throw new Error("UiProvider missing")
  return useStore(Store, Selector)
}

const OrderFilters = z.object({
  Status: z.enum(["All", "Pending", "Paid", "Cancelled"]).catch("All"),
  Page: z.coerce.number().int().min(1).max(10_000).catch(1),
  Size: z.coerce.number().int().min(1).max(100).catch(20),
  Sort: z.enum(["CreatedAt", "-CreatedAt", "Total", "-Total"]).catch("-CreatedAt"),
})
```

`SidebarOpen` comes from a cookie read in the server layout, so the first paint matches. Rows call `useUi((S) => S.Selected.has(Row.Id))`. Other stacks: Redux Toolkit with `makeStore()` per request in a provider follows the same rule; Pinia in Nuxt is per request by design.

## Verify

- [ ] `[M]` Grep: no `create(` from `zustand` at module level in files rendered on the server; stores come from a provider.
- [ ] `[M]` After logout, `localStorage` and `sessionStorage` hold no key with user data.
- [ ] `[S]` Load a filtered list URL in a new browser: the same filters and page appear.
- [ ] `[S]` React DevTools "highlight updates": toggling one row re-renders that row only.
- [ ] `[S]` No hydration warning in the console on a hard refresh of each main route.
- [ ] `[A]` Undo 100 times in the editor: memory stays flat.

## Pitfalls

- **Global `create()` store with SSR** → one user's state rendered for another → store per request in a provider.
- **Server list copied into Zustand** → stale after mutations → query cache only.
- **One big Context with everything** → every keystroke re-renders the app → split contexts, selectors.
- **`localStorage` read during render** → hydration mismatch → after mount or a cookie.
- **Price kept in the persisted cart** → stale or tampered total → fetch prices from the server.

## Related

`frontend/data-fetching.md` · `frontend/forms.md` · `frontend/auth-ui.md` · `frontend/tables-large-data.md` · `frontend/offline-pwa-web.md` · `backend/data/money.md`
