# Feature flags in the browser

- **Situation:** showing a new screen or button only for beta tenants, "the old page flashes then the new one appears", "we turned the flag off but users still see it", A/B variants in the UI, hiding unreleased code from the bundle, QA wants to force a flag on, "the flag of company A showed for company B".
- **Skip when:** permanent plan features (entitlements: `domains/saas/plans-limits.md`, rendered like permissions in `frontend/permission-aware-ui.md`). Flag storage, evaluation order, rollout and kill switch: `domains/saas/feature-flags.md`; this file covers how the evaluated flags reach the UI.
- **Decision:** the server evaluates flags for the session's tenant and user and the root layout passes the result (a small map of flag key → boolean or variant) to a client provider, so the first paint already uses the right branch and there is no loading state or flash; components read flags through one typed `useFlag`, an unknown or missing flag means the old behaviour, and the map is refreshed on scope change, on focus and on a short interval. The UI branch is cosmetic: every flagged endpoint checks the same flag on the server. Flag names, the endpoint (`/me/features`) and intervals are defaults when the project has none; the project's flag SDK wins. Server-side enforcement, per-tenant evaluation and never shipping other tenants' rules stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few on/off flags read in the layout and passed down |
| Standard | Typed keys, refresh on focus and scope change, stable value during a flow, code-split flagged features, QA overrides outside production |
| Advanced | Variants for experiments with exposure tracking, mobile and web reading the same endpoint, flags in edge middleware for redirects |

## Rules

### Minimum — always, never cut

- Evaluate on the server; the browser receives only this user's results. Never ship rollout percentages, tenant lists, targeting rules or other tenants' overrides.
- A missing, unknown or failed flag is `false` (or the control variant): the old, safe path. Never default a flag to on.
- Hiding a button behind a flag is not protection: the endpoint behind it checks the same flag and answers `404` when it is off (`domains/saas/feature-flags.md`).
- Flags are per session: a fetch for flags is `cache: "no-store"` or keyed by tenant and user; never put them in a shared cache (`unstable_cache`, a CDN, a module variable on the server).
- Read flags at render from the provider, never from `localStorage` or cookies the client can edit; that also keeps server and client renders identical (no hydration mismatch).

### Standard — adds

- Flag keys are a union type from the shared contracts (`"NewCheckout" | "BulkInvoices"`), so removing a flag breaks the build at every usage and the cleanup is complete.
- Refresh: the provider refetches `/me/features` on window focus and every 5 minutes, a company switch is a full page load that re-evaluates them (`frontend/tenant-switcher.md`) and a branch switch re-renders the layout (`router.refresh()`); a kill switch reaches open tabs within minutes and on the next navigation.
- Stable during a flow: a wizard or checkout reads the flag once when it starts and keeps that value until it ends, so the screen does not swap mid-form; the server accepts the old flow's submit or returns `409` with a restart message.
- Flagged screens and heavy components load with `next/dynamic` inside the "on" branch, so users with the flag off do not download them. Never put secrets or unreleased prices in client code: a chunk is public once deployed.
- QA overrides go through the server (per-user override in an admin screen, audited); a `?flag=` query parameter works only in non-production builds.
- Server components and route handlers read the same evaluation function, not the client map, for redirects and data.

### Advanced — adds

- Variants (`"Control" | "OneStep"`) assigned by the server; the client records one exposure per session per flag through `frontend/analytics-tracking-client.md` when the flagged UI actually renders.
- Edge middleware may redirect by flag only with the same server evaluation and a short-lived signed cookie, never a client-set cookie.
- A flags debug panel for staff lists the values and their source (default, plan, tenant override), read from a permissioned endpoint.

## Edge cases

| Case | Expected behaviour |
|---|---|
| First load of a page with `NewCheckout` on for this tenant | Server renders the new checkout directly; no old-page flash, no spinner for flags |
| User edits the flags in React DevTools or `localStorage` to enable `BulkInvoices` | The button appears locally, but `POST /invoices/bulk` returns `404` because the server checks the flag |
| Kill switch turned on while 300 tabs are open | Each tab picks it up on focus, within 5 minutes, or on the next navigation; any call to the flagged endpoint already returns `404` and the UI shows the old path after refetch |
| Flag turned off while a user is midway through the new checkout | The flow keeps its starting value; submit is accepted by the server or answered `409` with "please restart", never a half-new, half-old screen |
| User switches from company A (beta) to company B (not beta) | The switch is a full page load (`frontend/tenant-switcher.md`); the layout renders B's flags; no A flag survives in client state |
| `/me/features` fails or times out | Provider keeps the server-rendered map, or `false` for all when there is none; the app works on the old paths |
| Response accidentally cached by a CDN or `unstable_cache` without tenant in the key | Prevented by `no-store` and `Cache-Control: private, no-store` on the endpoint; a test asserts two tenants get different maps |
| Data at 100×: 200 flags defined | Only flags marked client-visible are sent (a few hundred bytes); one request per session plus refreshes, never one per component |
| Two refreshes at once (focus and interval) (Twice / parallel) | Same query key: TanStack Query dedupes into one request |
| Flag removed from the code but still stored on the server | Unknown keys in the map are ignored; the cleanup removes the row later |

## Example — Standard, Next.js App Router

```tsx
import type { FlagKey } from "@acme/contracts"

type FlagMap = Partial<Record<FlagKey, boolean | string>>

const FlagsContext = createContext<FlagMap>({})

export function FlagsProvider({ Initial, children }: { Initial: FlagMap; children: React.ReactNode }) {
  const Scope = useScope()
  const Query = useQuery({
    queryKey: [Scope.CompanyId, Scope.BranchId, Scope.UserId, "Flags"],
    queryFn: ({ signal }) => fetch("/me/features", { cache: "no-store", signal }).then((R) => (R.ok ? (R.json() as Promise<{ Flags: FlagMap }>) : { Flags: Initial })),
    initialData: { Flags: Initial },
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
  })
  return <FlagsContext.Provider value={Query.data.Flags}>{children}</FlagsContext.Provider>
}

export function useFlag(Key: FlagKey) {
  return useContext(FlagsContext)[Key] === true
}

export function useStableFlag(Key: FlagKey) {
  const Value = useFlag(Key)
  const [AtStart] = useState(Value)
  return AtStart
}

const NewCheckout = dynamic(() => import("./NewCheckout"), { loading: () => <CheckoutSkeleton /> })

export function CheckoutEntry() {
  return useStableFlag("NewCheckout") ? <NewCheckout /> : <OldCheckout />
}
```

```tsx
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const Session = await RequireSession()
  const Flags = await EvaluateClientFlags(Session.TenantId, Session.UserId)
  return <FlagsProvider Initial={Flags}>{children}</FlagsProvider>
}
```

`EvaluateClientFlags` is the server's `IsEnabled` over the client-visible keys (`domains/saas/feature-flags.md`), so the first render and `/me/features` agree. The query key carries the scope, so a branch switch starts a new entry seeded from the refreshed layout. `useStableFlag` freezes the value for the life of the component that starts a flow. Other stacks: a managed SDK (GrowthBook, Unleash, LaunchDarkly) evaluated server-side with its bootstrap payload passed to the client provider gives the same no-flash result; client-side evaluation of the full ruleset is the pattern to avoid.

## Verify

- [ ] `[M]` Throttle the network: the flagged page renders the right branch on first paint with no flash.
- [ ] `[M]` Force the flag on in DevTools and call the flagged endpoint: `404`.
- [ ] `[M]` The `/me/features` response contains no tenant ids, percentages or rules.
- [ ] `[S]` Two tenants in two browsers get different maps through the same deployment (no shared cache).
- [ ] `[S]` With the flag off, the network panel never downloads the flagged chunk.
- [ ] `[S]` Turn a flag off mid-checkout: the current checkout finishes or restarts cleanly.
- [ ] `[A]` Exposure is recorded once per session per flag, only when the variant rendered.

## Pitfalls

- **Fetching flags in `useEffect` after mount** → old UI flashes, layout shift → evaluate on the server, pass to the provider.
- **Flags only in the UI** → hidden features callable by API → server check on every endpoint.
- **Default on when the flag service fails** → unreleased features exposed during an outage → default off.
- **Caching the flags response publicly** → one tenant's beta visible to another → `no-store`, tenant-keyed.
- **Reading the live flag inside a multi-step form** → screen swaps mid-flow → freeze at flow start.

## Related

`domains/saas/feature-flags.md` · `domains/saas/plans-limits.md` · `frontend/permission-aware-ui.md` · `frontend/tenant-switcher.md` · `frontend/data-fetching.md` · `frontend/analytics-tracking-client.md` · `practices/release-rollback.md`
