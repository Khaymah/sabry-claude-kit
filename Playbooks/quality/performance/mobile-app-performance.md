# Mobile app performance (React Native / Expo)

- **Situation:** the app takes 5 seconds to open on a cheap Android, the splash screen hangs, scrolling stutters, animations freeze while data loads, the app is killed for memory on image-heavy screens, "the APK is 90 MB", heavy mobile data use, users on 3–4 GB RAM phones (most of the Egyptian market).
- **Skip when:** list mechanics (`mobile/list-performance.md`), the image component and its caches (`mobile/image-caching.md`), app size and what may run before the first frame (`mobile/app-size-startup.md`) build on this baseline; web screens (`frontend/web-performance.md`); offline sync design (`mobile/offline-sync.md`); a native Swift/Kotlin app (same goals, use the platform profilers directly). The API side of a slow screen (`quality/performance/request-waterfalls.md`, `quality/performance/payload-size-compression.md`).
- **Decision:** measure release builds on a low-end Android (not a simulator, not a dev build), then keep the JS thread free: the first screen renders from local cache with one bootstrap request, imports load lazily, lists are virtualised with fixed-size items, animations run on the UI thread, images come pre-sized from the server and are cached, and nothing large or secret is stored in plain key-value storage. Targets (cold start to usable under 2.5 s on a mid-range Android, no dropped frames while scrolling) are defaults when the project has none; tokens only in the secure store and caches cleared per user are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any shipped app: release-build measurement, virtualised lists, no `console.log` in release, sized images |
| Standard | Production app with real users: cold-start budget, cached first screen, bootstrap endpoint, profiler before/after on the main flows |
| Advanced | Large catalogues, offline data, low-end device targets: SQLite for big local data, performance runs in CI on a real device, app size budget |

## Rules

### Minimum — always, never cut

- Measure only release builds (`eas build --profile preview` or `--variant release`) on a real low-end Android; development mode is several times slower and lies.
- Hermes stays on (the default engine); numbers taken with a debugger attached are not used.
- Lists use `FlatList`/`SectionList` or FlashList with `keyExtractor` on the row `Id`; never `ScrollView` with `.map()` over data that can pass about 50 items. Fixed-height rows provide `getItemLayout`.
- Images are requested at the size shown (thumbnail URLs from the server, `quality/performance/image-optimization.md`) and displayed with a caching image component (`expo-image`); never a 4000 px photo in a 64 px avatar.
- Release builds strip `console.*` (`babel-plugin-transform-remove-console` or equivalent); logs never contain tokens or personal data.
- Tokens and secrets live in the secure store (`expo-secure-store`, Keychain/Keystore), never in AsyncStorage or MMKV without encryption (`mobile/token-storage-auth.md`).
- API lists are paged on the server (`backend/api/pagination.md`); the app never asks for "all".

### Standard — adds

- Cold start: the first screen renders from the persisted query cache (stale data shown with a refresh indicator), and the splash screen hides when that render is ready, not when the network answers.
- One bootstrap request after login or start (`/me` with tenant settings, permissions, feature flags) instead of five parallel or chained calls.
- Heavy modules (charts, PDF viewers, maps, barcode scanner) are imported only by their screens; screen components are lazily required by the navigator.
- Animations and gestures use Reanimated worklets / the native driver, so a busy JS thread does not freeze them.
- Persisted caches and local databases are keyed by user and tenant and wiped on logout or account switch; the persisted query cache has a `buster` tied to app version and user.
- Refetch on focus and on reconnect is bounded by `staleTime` (default 30 s for lists) so switching tabs does not refire every query.
- Profile the main flows (open app, open list, open detail, checkout) with React Native DevTools and the Android Studio profiler; JS frame rate and memory before/after recorded per fix.

### Advanced — adds

- More than ~5,000 local records or any search over them: SQLite (`expo-sqlite`) with indexes, not JSON blobs in key-value storage.
- A performance run on a real low-end device per release (e.g. Flashlight on Android) with a stored score; a 20% regression blocks the release.
- App size budget: Android App Bundle, R8 minification and resource shrinking on, unused native modules removed; download size recorded per release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cold start with no network (metro or rural area) | First screen renders from the persisted cache in under 2.5 s with an "offline" banner; no splash waiting on a timeout |
| User logs out and another user logs in on the same phone | Secure store tokens deleted, query cache and local database for the previous user wiped; the new user never sees the old user's orders, even for one frame |
| Product grid of 2,000 items with images on a 3 GB Android | Virtualised list, sized thumbnails, image memory cache bounded; scrolling at 60 fps, no out-of-memory kill |
| API without a page cap returns 20 MB of JSON | The app requests `Limit=50`; the server caps at 100 (`backend/api/pagination.md`); parsing never blocks the JS thread for seconds |
| Attacker crafts a deep link with a 100 KB query parameter or an id for another tenant | Deep-link params are validated (length, uuid format) before any request; the API answers `404` for another tenant's id (`mobile/push-deep-links.md`) |
| Animation stutters while a list loads | Animation on the UI thread (Reanimated); list data processing deferred until after the transition |
| Data at 100×: offline catalogue grows from 2,000 to 200,000 products | Stored in SQLite with indexes on search and category columns, paged queries of 50; app start time unchanged; old records pruned by the sync rules |
| Twice / parallel: pull-to-refresh pulled twice, or the screen focuses while a refetch is running | The query library dedupes the same key; one request in flight; the spinner stays until it finishes |
| App resumed after 2 days in the background | Cached data shown, refetch in the background; the session refresh runs once (single-flight) even if five queries fail with 401 at once |
| Release build still logs every API response | Build fails the check: `console.*` is stripped in release and a grep of the release bundle for `console.log(` finds none |

## Example — Standard, Expo + TanStack Query

```tsx
SplashScreen.preventAutoHideAsync()

export default function App() {
  const [Ready, SetReady] = useState(false)
  const User = UseCurrentUserFromSecureStore()
  useEffect(() => { if (Ready) void SplashScreen.hideAsync() }, [Ready])
  if (User === undefined) return null
  return (
    <PersistQueryClientProvider
      client={QueryClientInstance}
      persistOptions={{ persister: CachePersister, buster: `${AppVersion}:${User?.Id ?? "anon"}:${User?.TenantId ?? ""}`, maxAge: 24 * 60 * 60 * 1000 }}
      onSuccess={() => SetReady(true)}
    >
      <RootNavigator />
    </PersistQueryClientProvider>
  )
}

export function OrdersList({ TenantId }: { TenantId: string }) {
  const Query = useInfiniteQuery({
    queryKey: ["Orders", TenantId],
    queryFn: ({ pageParam }) => Api.ListOrders({ Cursor: pageParam, Limit: 50 }),
    initialPageParam: null as string | null,
    getNextPageParam: (Last) => Last.NextCursor,
    staleTime: 30_000,
  })
  const Rows = useMemo(() => Query.data?.pages.flatMap((P) => P.Items) ?? [], [Query.data])
  return (
    <FlatList
      data={Rows}
      keyExtractor={(R) => R.Id}
      renderItem={({ item }) => <OrderRow Row={item} />}
      getItemLayout={(_, Index) => ({ length: 72, offset: 72 * Index, index: Index })}
      onEndReached={() => Query.hasNextPage && !Query.isFetchingNextPage && Query.fetchNextPage()}
      onEndReachedThreshold={0.5}
      windowSize={7}
      initialNumToRender={12}
    />
  )
}

export async function WipeUserData() {
  QueryClientInstance.clear()
  await CachePersister.removeClient()
  await LocalDb.WipeAll()
  await ClearImageCaches()
}
```

`OrderRow` is a `memo` component with a fixed 72 px height; FlashList v2 and row state are `mobile/list-performance.md`. `CachePersister` stores the non-secret query cache; tokens never pass through it. `UseCurrentUserFromSecureStore` returns `undefined` while it reads, so the provider never restores with a placeholder `buster` (a mismatched buster deletes the stored cache); the `buster` includes user and tenant, so a cache written for one is discarded for another. `WipeUserData` is the per-user cleanup that `SignOut` in `mobile/token-storage-auth.md` calls after deleting the refresh token; `ClearImageCaches` is `mobile/image-caching.md`.

Other stacks: Flutter uses `ListView.builder`, `const` widgets and DevTools' performance view, release mode only; native Android uses Baseline Profiles for startup.

## Verify

- [ ] `[M]` Cold start of the release build on the team's low-end Android test phone timed three times; median recorded.
- [ ] `[M]` `grep -rn "ScrollView" src/ ` reviewed: none wraps a `.map()` over API data.
- [ ] `[M]` Logout then login as another user: no previous user's data on any screen (manual or Maestro/Detox test).
- [ ] `[S]` React Native DevTools profile of the orders list scroll: no JS frame drops below 50 fps.
- [ ] `[S]` Airplane mode cold start shows cached data within the budget.
- [ ] `[A]` Per-release device performance score and app download size stored; regressions flagged.

## Pitfalls

- **Measuring in development mode** → wrong conclusions → release build on a real device.
- **Splash hidden only after the network answers** → 5–10 s start on slow networks → render from cache.
- **`ScrollView` + `map`** → every row rendered and kept in memory → virtualised list.
- **One global persisted cache for all users** → the next user sees the previous user's data → key and wipe per user.

## Related

`mobile/list-performance.md` · `mobile/image-caching.md` · `mobile/app-size-startup.md` · `mobile/token-storage-auth.md` · `mobile/offline-sync.md` · `mobile/push-deep-links.md` · `mobile/biometric-login.md` · `quality/performance/image-optimization.md` · `quality/performance/payload-size-compression.md` · `quality/performance/react-render-performance.md` · `backend/api/pagination.md`
