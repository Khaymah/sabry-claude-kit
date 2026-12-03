# Poor and unstable networks in the mobile app

- **Situation:** users on 3G in villages, metro tunnels and elevators, café Wi-Fi with a login page, "the app spins forever", "I lost what I typed when the network dropped", search that shows old results after new ones, a home screen that needs 2 MB before it shows anything, mobile data bundles running out, everyone reconnecting at once after an outage.
- **Skip when:** the request mechanics (timeouts, auth refresh, idempotency keys, retry policy, `426` / `503`) are `mobile/api-client-mobile.md`; queued offline writes are `mobile/offline-sync.md`. This file covers how screens behave and how much they ask for on a bad connection.
- **Decision:** assume the network is slow and lossy: every screen draws from cache first and says honestly whether it is offline, slow or failed (judged by request outcomes, not only the connectivity flag), user input is never lost on failure, requests are small (pages of 20–50, sized images, compressed JSON, `304` where possible), cancelled when the screen or query changes, and heavy downloads wait for an unmetered connection; reconnects and retries are jittered so an outage does not end in a stampede. Thresholds and page sizes are defaults when the project has none; HTTPS only and no lost input are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Every app: four states per screen, input kept on failure, cancel on leave, sized payloads, HTTPS only |
| Standard | Real users outside city Wi-Fi: cache-first screens, slow indicator, constrained mode, conditional requests, jittered reconnect |
| Advanced | Field and rural users at scale: request timing by network type, resumable large uploads and downloads, offline packs |

## Rules

### Minimum — always, never cut

- Every data screen has loading, empty, error and offline states (`frontend/four-states.md`); a spinner never runs without a timeout behind it (the client's 15 s default).
- "Connected" from the OS is a hint: a captive portal or dead uplink still reports connected. A screen shows "offline" when requests fail with network errors, and recovers when one succeeds.
- Forms keep their values when a submit fails; long forms save a draft locally per user; a failed submit offers "try again" with the same idempotency key (`mobile/api-client-mobile.md`).
- Requests tied to a screen or a query key are cancelled when the user leaves or the key changes (TanStack Query passes `signal`), so an old search never overwrites a new one.
- Payloads are sized for 3G: list pages of 20–50 rows with only the shown fields, thumbnails at display size (`mobile/image-caching.md`), gzip or brotli on JSON (`quality/performance/payload-size-compression.md`).
- HTTPS only, with cleartext traffic disabled (Android `usesCleartextTraffic=false`, iOS ATS on); a failing HTTPS call is never retried over HTTP, and tokens never go in URLs.

### Standard — adds

- Cache-first: lists and details render from the persisted query cache immediately with a "showing saved data" line, then refresh (`quality/performance/mobile-app-performance.md`).
- A "slow connection" line appears when a request has been pending for 5 s; the user can keep using cached screens meanwhile.
- Search is debounced (300 ms), needs 2 characters, keeps previous results while loading, and cancels the previous request.
- Constrained mode on 2G/3G or a metered connection the user marked expensive: smaller pages, lower image quality, no video autoplay, no prefetch; large downloads (catalogue packs, PDFs, updates) wait for Wi-Fi unless the user taps "download now".
- Conditional requests: list and detail endpoints return `ETag`; the app sends `If-None-Match` and gets `304` on unchanged data (`backend/api/conditional-requests.md`).
- One bootstrap request on start instead of a chain; screens never wait for requests they do not show (`quality/performance/request-waterfalls.md`).
- After reconnecting, refetches and queue flushes start with a random delay of 0–10 s; `Retry-After` is honoured.

### Advanced — adds

- Request duration and failure rate recorded by network type and build (sampled), so "slow on Vodafone 3G in Upper Egypt" is visible as data.
- Uploads over 5 MB are chunked and resumable; downloads over 20 MB use the OS download manager with resume.
- Offline packs for field apps (price list, customer list for the route) downloaded on Wi-Fi with a version check.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Train enters a tunnel during "Submit order" | Request times out; the form keeps its values; "try again" resends with the same idempotency key; one order |
| Café Wi-Fi returns its HTML login page | Body fails to parse → treated as offline; "check your connection"; the session is untouched |
| User types "لبن" then "لبن رايب" quickly on 3G | First request cancelled; only results for the final term render; no flicker back to old results |
| Home screen on 2G at 50 kbps | Cached home renders at once; refresh payload under 100 KB (one page, thumbnails); "slow connection" after 5 s |
| Connection switches from Wi-Fi to 4G mid-request | The request fails or completes; failed reads retry with backoff; a write retries with its key |
| User is on a metered hotspot and opens the 40 MB catalogue pack | Asks before downloading; offers "on Wi-Fi only" |
| Attacker on public Wi-Fi intercepts traffic | HTTPS only, cleartext disabled; no downgrade to HTTP; no token in any URL or log |
| ISP outage ends, 100,000 devices reconnect within a minute | Jittered 0–10 s start plus backoff spreads the load; the server's `503 OVERLOADED` with `Retry-After` slows the rest; conditional requests turn most refetches into `304` |
| Data at 100×: product list grows from 500 to 50,000 items | The app never asks for more than one page; server caps `Limit` at 100 and uses keyset pagination; cached pages stay bounded |
| Twice / parallel: pull-to-refresh pulled five times on a slow network | Pull-to-refresh calls `refetch({ cancelRefetch: false })` (TanStack's default `true` would cancel and restart the request on every pull), so the query key keeps its one request in flight; the spinner stays until it ends |

## Example — Standard, Expo + TanStack Query + NetInfo

```tsx
import React, { useEffect, useState } from "react"
import { Text } from "react-native"
import NetInfo, { NetInfoCellularGeneration, NetInfoStateType } from "@react-native-community/netinfo"
import { keepPreviousData, useQuery } from "@tanstack/react-query"

export type TQuality = "Offline" | "Constrained" | "Good"

export function UseNetworkQuality(): TQuality {
  const [Quality, SetQuality] = useState<TQuality>("Good")
  useEffect(() => NetInfo.addEventListener((S) => {
    if (S.isConnected === false) return SetQuality("Offline")
    const Gen = S.type === NetInfoStateType.cellular ? S.details?.cellularGeneration : null
    const Slow = Gen === NetInfoCellularGeneration["2g"] || Gen === NetInfoCellularGeneration["3g"]
    SetQuality(Slow || S.details?.isConnectionExpensive ? "Constrained" : "Good")
  }), [])
  return Quality
}

export function UseSlowFlag(Pending: boolean, AfterMs = 5_000) {
  const [Slow, SetSlow] = useState(false)
  useEffect(() => {
    if (!Pending) return SetSlow(false)
    const Timer = setTimeout(() => SetSlow(true), AfterMs)
    return () => clearTimeout(Timer)
  }, [Pending, AfterMs])
  return Slow
}

export function UseProductSearch(Query: string) {
  const Term = UseDebounced(Query.trim().slice(0, 100), 300)
  const Quality = UseNetworkQuality()
  const Result = useQuery({
    queryKey: ["ProductSearch", Term, Quality === "Constrained" ? 20 : 50],
    queryFn: ({ signal, queryKey }) => ApiFetch(`/products?Q=${encodeURIComponent(Term)}&Limit=${queryKey[2]}`, ProductPage, { Signal: signal }),
    enabled: Term.length >= 2,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  })
  return { ...Result, Slow: UseSlowFlag(Result.isFetching), Quality }
}

export function NetworkLine({ Quality, Slow, Stale }: { Quality: TQuality; Slow: boolean; Stale: boolean }) {
  if (Quality === "Offline") return <Text accessibilityLiveRegion="polite">{T("Net.Offline")}</Text>
  if (Slow) return <Text accessibilityLiveRegion="polite">{T("Net.Slow")}</Text>
  if (Stale) return <Text>{T("Net.ShowingSaved")}</Text>
  return null
}
```

Typechecked with `@react-native-community/netinfo` 11, `@tanstack/react-query` 5 and React Native 0.81. `ApiFetch` and `ProductPage` (a zod schema) come from `mobile/api-client-mobile.md`; `UseDebounced` is a 5-line `setTimeout` hook; `T` is the catalog; the 15 s timeout is the client default. A project that already uses `expo-network` for `onlineManager` keeps it for online state and reads NetInfo only for the cellular generation and the expensive-connection flag. `Stale` comes from the query's `isPlaceholderData` or a cached `dataUpdatedAt` older than `staleTime`.

Other stacks: Flutter `connectivity_plus` for the hint plus request outcomes for the truth, `dio` `CancelToken` per screen.

## Verify

- [ ] `[M]` Android network profile "GPRS" or Network Link Conditioner "3G": main screens show cached data or a clear state within 2 s, never a blank spinner past the timeout.
- [ ] `[M]` Airplane mode during a form submit: the values are still there and "try again" creates one record.
- [ ] `[M]` `AndroidManifest.xml` has `usesCleartextTraffic="false"` and no ATS exception exists for our API host.
- [ ] `[S]` Typing a search quickly on a throttled network never shows results for an earlier term last.
- [ ] `[S]` A second fetch of an unchanged list returns `304`.
- [ ] `[A]` Request timing by network type is visible for the last release.

## Pitfalls

- **Trusting `isConnected`** → "online" on a captive portal, endless spinners → request outcomes decide.
- **Clearing the form on error** → users retype a 20-field order on 3G and give up → keep values and drafts.
- **Fixed-delay retries on reconnect** → every device hits the API in the same second → jitter and `Retry-After`.
- **Prefetching everything on start** → the user's data bundle spent on screens never opened → fetch what is shown, defer the rest to Wi-Fi.

## Related

`mobile/api-client-mobile.md` · `mobile/offline-sync.md` · `mobile/image-caching.md` · `frontend/four-states.md` · `quality/performance/payload-size-compression.md` · `backend/api/conditional-requests.md` · `quality/performance/request-waterfalls.md` · `quality/performance/mobile-app-performance.md`
