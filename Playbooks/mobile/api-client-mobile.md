# API client in the mobile app

- **Situation:** how the React Native / Expo app calls the backend: base URL, auth header, timeouts, "the order was created twice after a timeout", retries, error messages from the server in Arabic, `426` update required, `503` overloaded, hotel Wi-Fi returning an HTML page, TanStack Query setup on mobile, money values in responses.
- **Skip when:** how screens behave on slow or lost connections (`mobile/poor-network-handling.md`); the app writes offline and syncs a mutation queue (`mobile/offline-sync.md` adds the queue on top of this client); file bytes to storage (`mobile/file-upload-mobile.md`); a GraphQL client the project already uses (keep it and apply the same timeout, idempotency and error rules).
- **Decision:** every request goes through one `ApiFetch` that adds the access token, app version, build, platform and language headers, applies a timeout, refreshes once on `401`, parses the project's error shape into an `ApiError` with a stable `Code`, and validates the success body with a schema; every non-GET that creates something or moves money carries an `Idempotency-Key` created once per user action and reused on every retry; only GETs and keyed requests are retried. The app sends choices and ids, never prices, totals, roles or tenant ids; the server re-validates everything. Header names, timeouts and codes are defaults when the project has none; the idempotency and no-trust rules are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any app with an API: one client, timeout, auth refresh, error parsing, idempotency keys on creates |
| Standard | Production: TanStack Query with retry policy, online manager, `426`/`503` handling, version headers, request ids |
| Advanced | Banking-grade: certificate pinning with a backup pin and kill switch, signed requests, per-endpoint latency budgets |

## Rules

### Minimum — always, never cut

- One module (`src/lib/Api.ts`) owns `fetch`; screens and hooks call typed functions built on it.
- Base URL from validated config, `https://` only; no per-screen URLs.
- Every request has a timeout (default 15 s for JSON) through an `AbortController`; a timeout is a network error, not a logout.
- `401` → one single-flight refresh (`mobile/token-storage-auth.md`) → the request is retried once; a second `401` is thrown as an `ApiError`. Only a `401` from the refresh call itself ends the session.
- Every create, payment, order, transfer or redeem gets `Idempotency-Key: <UUID>` generated when the user acts (tap), kept with the pending action, and reused on every retry of it (`backend/reliability/idempotency.md`). After the server gives a final answer (`2xx` or `4xx`, which it stores and replays), an edited resubmission gets a new key; reusing it with a changed body gets `422`.
- Errors are parsed from the project's error shape (`backend/api/error-format.md`: `{ Success: false, Error: { Code, Message, Details } }` by default); screens switch on `Code`, show `Message`, and map `Details` to fields; a body that is not JSON (captive portal HTML) is a network error.
- Requests carry only ids and choices; the server computes prices and totals and decides access (`security/payment-tampering.md`). Another tenant's id gets `404` from the server.
- Money from the API stays a string or `bigint` in minor units; it is formatted for display only, never converted with `Number()` or `parseFloat` (`backend/data/money.md`).

### Standard — adds

- Headers on every call: `X-App-Version`, `X-App-Build`, `X-App-Platform`, `Accept-Language` (`ar` / `en`), `X-Request-Id` (UUID, also attached to crash reports), as `mobile/force-update.md` and `backend/api/versioning.md` expect.
- `426` opens the update screen from any request; the offline queue and drafts are kept.
- Retries live in TanStack Query: queries retry at most 2 times on network errors, `5xx` and `503`; mutations retry only when they carry an idempotency key; backoff is exponential with jitter and honours `Retry-After`.
- `onlineManager` follows `expo-network`, so queries pause offline and refetch on reconnect; `staleTime` 30 s for lists stops refetch storms on focus.
- `400 VALIDATION_FAILED` `Details` are written onto form fields (`mobile/forms-keyboard.md`); `409` conflicts show the server copy (`backend/data/concurrency.md`).
- Response schemas validate the fields the screen uses; an unknown enum value renders a neutral fallback instead of crashing (`backend/api/enum-status-evolution.md`).

### Advanced — adds

- Certificate pinning on the public key of the issuing CA plus a backup key, with a remote kill switch read from `/app-config`; never pin only the leaf certificate (renewal every 90 days bricks the app).
- Signed requests for high-risk calls (`backend/api/signed-requests-hmac-clients.md`) with a device key, never a secret shipped in the app.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `POST /orders` reaches the server, the response is lost in a tunnel | Retry with the same `Idempotency-Key` returns the stored response; one order |
| User taps "Place order" twice | Button disabled while pending, and both taps share one key; the server replays the first result |
| Hotel or café Wi-Fi returns a `200` HTML login page | JSON parse fails → network error with "check your connection"; the session is untouched |
| Any request answers `426 APP_UPGRADE_REQUIRED` | Update screen; pending drafts and queue kept for after the update |
| `503 OVERLOADED` with `Retry-After: 30` | Next attempt after at least 30 s plus jitter; at most 2 retries; the screen shows "busy, retrying" |
| `400 VALIDATION_FAILED` with `Details: [{ Field: "Phone", Code: "PHONE_TAKEN" }]` | The phone field shows the app's text for that `Code`; no generic toast |
| Attacker edits the app to send `UnitPriceMinor: 1` or another tenant's `CustomerId` | Server ignores client prices and recomputes; another tenant's id → `404`; nothing in the client is trusted |
| Order total `"1500050"` minor units (15,000.50 EGP) | Kept as string, turned into `BigInt` and shown with `FormatMoney` (`frontend/rtl-i18n.md`, exact decimal string, no float); never `Number()`; check on a release build that Hermes `Intl` formats it |
| Server adds a new status `OnHold` that this build does not know | Rendered as a neutral "updated" badge; the app does not crash |
| Old rows: builds that never sent `X-App-Build` | Server falls back to the version check (`backend/api/versioning.md`); new builds always send both |
| Data at 100×: 50,000 users open the app at 9 a.m. | One bootstrap call plus cached lists; `staleTime` prevents refetch on every focus; lists request `Limit=50` and the server caps at 100 |
| Twice / parallel: two mounted screens need the same order | Same `queryKey` → one request in flight, shared result |

## Example — Standard, Expo + TanStack Query v5

```ts
import { QueryClient, onlineManager } from "@tanstack/react-query"
import * as Crypto from "expo-crypto"
import * as Network from "expo-network"
import { z } from "zod"

const ErrorBody = z.object({ Error: z.object({ Code: z.string().max(100), Message: z.string().max(500), Details: z.unknown().optional() }) })
type TMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
type TOptions = { Method?: TMethod; Body?: unknown; IdempotencyKey?: string; TimeoutMs?: number; Signal?: AbortSignal }

export const NewIdempotencyKey = () => Crypto.randomUUID()

export async function ApiFetch<T>(Path: string, Schema: z.ZodType<T>, Opts: TOptions = {}): Promise<T> {
  const Send = (Token: string | null) => {
    const Controller = new AbortController()
    const Timer = setTimeout(() => Controller.abort(), Opts.TimeoutMs ?? 15_000)
    if (Opts.Signal?.aborted) Controller.abort()
    else Opts.Signal?.addEventListener("abort", () => Controller.abort(), { once: true })
    return fetch(`${Config.ApiUrl}${Path}`, {
      method: Opts.Method ?? "GET",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "Accept-Language": CurrentLanguage(),
        "X-App-Version": Config.Version,
        "X-App-Build": String(Config.Build),
        "X-App-Platform": Config.Platform,
        "X-Request-Id": Crypto.randomUUID(),
        ...(Token ? { Authorization: `Bearer ${Token}` } : {}),
        ...(Opts.IdempotencyKey ? { "Idempotency-Key": Opts.IdempotencyKey } : {}),
      },
      body: Opts.Body === undefined ? undefined : JSON.stringify(Opts.Body),
      signal: Controller.signal,
    }).finally(() => clearTimeout(Timer))
  }
  let Res = await Send(await GetAccessToken())
  if (Res.status === 401) {
    const Fresh = await RefreshOnce()
    if (!Fresh) throw new ApiError(401, "AUTH_REQUIRED")
    Res = await Send(Fresh)
  }
  const Json: unknown = Res.status === 204 ? null : await Res.json().catch(() => undefined)
  if (Json === undefined) throw new ApiError(0, "NETWORK_UNEXPECTED_BODY")
  if (Res.ok) return Schema.parse(Json)
  const Err = ErrorBody.safeParse(Json)
  const RetryAfter = Number(Res.headers.get("Retry-After") ?? "") || undefined
  if (Res.status === 426) UpdateGate.Show()
  throw new ApiError(Res.status, Err.success ? Err.data.Error.Code : "HTTP_ERROR", Err.success ? Err.data.Error.Details : undefined, RetryAfter)
}

const IsRetryable = (E: unknown) => !(E instanceof ApiError) || E.Status === 0 || E.Status >= 500
const RetryDelayMs = (Attempt: number, E: unknown) => {
  const Floor = E instanceof ApiError && E.RetryAfterSeconds ? E.RetryAfterSeconds * 1000 : 0
  return Floor + Math.random() * Math.min(30_000, 1000 * 2 ** Attempt)
}

export const QueryClientInstance = new QueryClient({
  defaultOptions: {
    queries: { staleTime: 30_000, retry: (Count, E) => Count < 2 && IsRetryable(E), retryDelay: RetryDelayMs },
    mutations: { retry: 0 },
  },
})

onlineManager.setEventListener((SetOnline) => {
  const Sub = Network.addNetworkStateListener((S) => SetOnline(S.isConnected !== false))
  return () => Sub.remove()
})

export const PlaceOrder = (Input: { CartId: string; AddressId: string; PaymentMethod: "Card" | "Cod" }, IdempotencyKey: string) =>
  ApiFetch("/orders", OrderSchema, { Method: "POST", Body: Input, IdempotencyKey })
```

The screen creates the key with `NewIdempotencyKey()` when the user taps "Place order", stores it with the pending action, and passes the same key to `useMutation`'s retries and to a manual "try again". `PlaceOrder` sends a cart id, address id and payment method only. `ApiError` carries `Status`, `Code`, `Details` and `RetryAfterSeconds`; `UpdateGate`, `CurrentLanguage` and `OrderSchema` are the app's own modules. `Signal` lets TanStack Query cancel a request whose query key changed (search typing). A thrown `fetch` (offline, timeout) stays a plain error, which `IsRetryable` treats as a network error. Typechecked with `tsc --strict` against `@tanstack/react-query` 5.108, `expo-crypto` and `expo-network` 58.0.

Other stacks: Flutter `dio` with an interceptor for auth refresh and the same headers, `Idempotency-Key` and retry rules.

## Verify

- [ ] `[M]` Throttle the network so `POST /orders` times out after the server commits, retry: one order in the database.
- [ ] `[M]` `grep -rn "fetch(" src/ --include=*.ts* | grep -v src/lib/` finds nothing.
- [ ] `[M]` `grep -rnE "Number\(|parseFloat" src/ | grep -i "amount\|price\|total"` finds nothing.
- [ ] `[S]` A mocked `426` on any call opens the update screen.
- [ ] `[S]` A mocked `503` with `Retry-After: 30` produces no second request before 30 s.
- [ ] `[A]` With a wrong pin and the kill switch off, requests fail closed; with the kill switch on, they succeed.

## Pitfalls

- **New idempotency key per HTTP attempt** → duplicates after timeouts → one key per user action.
- **Retrying every POST** → double charges → retry only keyed mutations.
- **Signing out on a network error** → users logged out in every elevator → only `401` after refresh.
- **`Number(Total)` for display** → wrong amounts past 2^53 and float noise → string or `bigint` formatting.

## Related

`mobile/token-storage-auth.md` · `mobile/poor-network-handling.md` · `mobile/offline-sync.md` · `mobile/force-update.md` · `backend/reliability/idempotency.md` · `backend/api/error-format.md` · `quality/reliability/timeouts-retries.md` · `security/payment-tampering.md` · `quality/performance/mobile-app-performance.md`
