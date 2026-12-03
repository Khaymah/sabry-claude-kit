# Error reporting in the browser

- **Situation:** setting up Sentry or GlitchTip in a Next.js app, "the client says the page broke but we see nothing", minified stack traces, thousands of noise events from extensions, `ChunkLoadError` floods after a deploy, "the error report contains the customer's phone", session replay showing card numbers, reports blocked by ad blockers, linking a browser error to the server log.
- **Skip when:** a prototype with no users. Tracker choice, server-side setup, alerting and grouping: `quality/observability/error-tracking.md`; where crashes are caught and what the user sees: `frontend/error-boundaries.md`. This file covers the browser SDK: initialisation, filtering, scrubbing, replay and the `ReportError` helper the boundaries call.
- **Decision:** the browser SDK is initialised once, before or at the root of the app, with a public DSN, `release` equal to the server's, personal-data collection off (`dataCollection` in SDK v11+, `sendDefaultPii: false` before), `allowUrls` limited to our origin and a `beforeSend` / `beforeBreadcrumb` pair that strips query strings, request data and anything typed; expected API errors (4xx) and aborted requests are never reported, 5xx reports carry the server's `RequestId`, and every manual report goes through one `ReportError(Error, Context)` with a per-session dedupe. Replay, if used, records only on error with all text and inputs masked. Sample rates, names and the tunnel path are defaults when the project has none; the project's tracker and wrapper win. No personal data, tokens or typed values in events stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Unhandled errors with release and environment, scrubbing, 4xx filtered |
| Standard | Source maps uploaded and hidden, `ReportError` with dedupe, `RequestId` linking, breadcrumbs scrubbed, chunk-error handling, tunnel for blocked reports |
| Advanced | Replay on error with full masking, performance traces sampled, offline queue, user feedback with the event id |

## Rules

### Minimum — always, never cut

- Turn personal-data collection off explicitly. SDK v11+ replaced `sendDefaultPii` with `dataCollection`, whose defaults collect user info, cookies, headers, bodies and query params: set `dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false }`. On v10 and earlier set `sendDefaultPii: false`. `Sentry.setUser({ id })` with the user id only, never email, name or phone; `setUser(null)` on logout and on account switch.
- `beforeSend` deletes `request.cookies`, `request.headers`, `request.data`, `request.query_string` and strips `?…` and `#…` from `request.url`; it applies the same redaction keys as the server logger to `extra` and `contexts` (`quality/observability/logging.md`).
- `beforeBreadcrumb` strips query strings from `navigation`, `fetch` and `xhr` URLs and drops `console` breadcrumbs whose message is not a plain string; UI breadcrumbs keep the selector, never the input value.
- An `ApiError` with status below 500, an `AbortError`, and `ChunkLoadError` before the one-time reload are not reported.
- Never show the tracker's raw message to users; show the boundary copy and the event id or digest (`frontend/error-boundaries.md`).
- No auth token in the bundle: source maps upload from CI with a CI secret (`devops/ci-secrets.md`).

### Standard — adds

- `release` is the same build id as the server (git sha), from `PublicConfig.BuildId` (`frontend/env-config-client.md`) or `NEXT_PUBLIC_RELEASE` in per-environment builds, so a browser issue and its server events share a release.
- Source maps: generated as hidden, uploaded by the build plugin, deleted after upload (`sourcemaps.deleteSourcemapsAfterUpload`); a public request for `*.js.map` returns `404`.
- `allowUrls: [our origin]` and `ignoreErrors` for known noise (`ResizeObserver loop`, `Non-Error promise rejection captured`); third-party widget errors are their vendor's problem.
- For API failures with status ≥ 500, tag `RequestId` from the error body (`backend/api/error-format.md`) so support can find the server log line.
- `ReportError` dedupes by error name + message + component for the session (at most 3 per key per page load) and adds route template, not the concrete URL: `/orders/[id]`, not `/orders/9f1c…?phone=…`.
- `tunnelRoute` (for example `/monitoring`) when ad blockers hide real errors; the route is rate-limited and size-limited by Nginx like any public endpoint.
- Tenant context as an id tag (`TenantId`) for grouping by customer; never the company name.
- `ChunkLoadError` or failed dynamic import: reload once (`frontend/web-performance.md`); report only if it fails again after the reload.

### Advanced — adds

- Replay: `replaysSessionSampleRate: 0`, `replaysOnErrorSampleRate` 0.1–1.0, `maskAllText`, `maskAllInputs`, `blockAllMedia`; never enabled on payment, card or identity-document pages.
- Performance tracing sampled at 0.05–0.2, propagating `sentry-trace` only to our API origin (`tracePropagationTargets`), never to third parties.
- A "أبلغ عن مشكلة" button on error screens attaches the user's text to the event id, with a note that it should not contain passwords or card numbers.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Form submit returns `400 VALIDATION_FAILED` | Not reported; the form shows the field errors |
| API returns `500` with `RequestId: req_8f2` | One event tagged `RequestId`; support finds the server log by it |
| URL `/reset-password?token=abc` when a crash happens | Event and breadcrumbs show `/reset-password`; the token never leaves the browser |
| A browser extension throws on every page | Dropped by `allowUrls`; quota untouched |
| Deploy removes a chunk an open tab needs | One silent reload; only a second failure is reported, once |
| Same render error in a list of 500 rows (Data at 100×) | `ReportError` sends at most 3 events per key per page load; the tracker groups the rest across users; the page does not slow down from reporting |
| Error thrown twice by the same boundary in Strict Mode, or two boundaries catch one error (Twice / parallel) | Dedupe key per session: one event |
| Ad blocker blocks the tracker host | With `tunnelRoute`, events go through our origin; without it they are lost, never retried in a loop |
| Attacker floods the tunnel route with fake events | Nginx limits rate and body size; the tunnel forwards only to our configured DSN project |
| Replay running when the user types a card number in our form | Inputs masked; replay is disabled on payment pages anyway |
| User logs out and another logs in on the same browser | `setUser(null)` then the new id; no event carries the previous user |
| Offline when the error happens | The SDK drops it (Standard) or keeps it in the offline transport (Advanced); the app does not block |

## Example — Standard, Next.js + @sentry/nextjs

```ts
import * as Sentry from "@sentry/nextjs"

const StripQuery = (Url?: string) => Url?.split(/[?#]/)[0]

export function InitErrorReporting(Config: { Dsn: string; Environment: string; Release: string }) {
  if (!Config.Dsn) return
  Sentry.init({
    dsn: Config.Dsn,
    environment: Config.Environment,
    release: Config.Release,
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    sampleRate: 1.0,
    tracesSampleRate: 0.1,
    tracePropagationTargets: [/^\/api\//],
    allowUrls: [window.location.origin],
    ignoreErrors: ["ResizeObserver loop", "Non-Error promise rejection captured"],
    beforeSend(Event, Hint) {
      const Original = Hint.originalException as { Status?: number; name?: string } | undefined
      if (Original?.name === "AbortError" || (Original?.Status !== undefined && Original.Status < 500)) return null
      if (Event.request) {
        delete Event.request.cookies
        delete Event.request.headers
        delete Event.request.data
        delete Event.request.query_string
        Event.request.url = StripQuery(Event.request.url)
      }
      return Event
    },
    beforeBreadcrumb(Crumb) {
      if (Crumb.category === "console" && typeof Crumb.message !== "string") return null
      if (Crumb.data?.url) Crumb.data.url = StripQuery(String(Crumb.data.url))
      if (Crumb.data?.to) Crumb.data.to = StripQuery(String(Crumb.data.to))
      if (Crumb.data?.from) Crumb.data.from = StripQuery(String(Crumb.data.from))
      return Crumb
    },
  })
}

const Reported = new Map<string, number>()

export function ReportError(Error: unknown, Context: Record<string, string | number | undefined> = {}) {
  const Err = Error instanceof globalThis.Error ? Error : new globalThis.Error(String(Error))
  const Key = `${Err.name}:${Err.message.slice(0, 200)}:${Context.Widget ?? Context.Route ?? ""}`
  const Count = Reported.get(Key) ?? 0
  if (Count >= 3) return
  Reported.set(Key, Count + 1)
  Sentry.withScope((Scope) => {
    for (const [Name, Value] of Object.entries(Context)) if (Value !== undefined) Scope.setTag(Name, String(Value))
    Sentry.captureException(Err)
  })
}
```

Checked against `@sentry/nextjs` 11.23 (on v10 replace `dataCollection` with `sendDefaultPii: false`). With one build for every environment (`frontend/env-config-client.md`), a small client component at the top of the root layout calls `InitErrorReporting` once with `SentryDsn`, the environment and `BuildId` from `usePublicConfig()`; errors before hydration are then not captured, the accepted trade-off. With per-environment builds, call it from `instrumentation-client.ts` with `NEXT_PUBLIC_*` values and also export `onRouterTransitionStart = Sentry.captureRouterTransitionStart` there; `ReportError` is exported from a small module the boundaries import (`frontend/error-boundaries.md`). `instrumentation.ts` exports `onRequestError = Sentry.captureRequestError` for server components. `next.config.ts` wraps the config in `withSentryConfig` with `sourcemaps: { deleteSourcemapsAfterUpload: true }`, `tunnelRoute` when needed, and the auth token from the CI environment only. `Context` holds ids and route templates only. Other stacks: GlitchTip accepts the same SDK and DSN format; `@sentry/react` for Vite apps uses the same options; React Native follows `quality/observability/error-tracking.md`.

## Verify

- [ ] `[M]` Throw in a client component: the event shows release, environment and a readable stack.
- [ ] `[M]` Trigger a `400`: no event. Trigger a `500`: one event with `RequestId`.
- [ ] `[M]` Crash on a URL with `?token=x`: the token is absent from the event and breadcrumbs.
- [ ] `[S]` `GET /_next/static/chunks/<file>.js.map` returns `404` in production.
- [ ] `[S]` Throw the same error 50 times in a loop: 3 events from that page load.
- [ ] `[A]` Replay of an error on a form shows masked text and inputs.

## Pitfalls

- **Reporting every failed fetch** → quota burned on 404s and validation → 5xx and unknown only.
- **Full URL in tags or breadcrumbs** → reset tokens and names in the tracker → strip query and use route templates.
- **Auth token for source maps in `NEXT_PUBLIC_*`** → token shipped to every browser → CI secret only.
- **Replay on by default for all sessions** → personal data recorded → on error only, fully masked.
- **`setUser({ email })`** → personal data in a third-party tool → id only.

## Related

`quality/observability/error-tracking.md` · `frontend/error-boundaries.md` · `frontend/web-performance.md` · `quality/observability/logging.md` · `security/log-scrubbing-pii.md` · `backend/api/error-format.md` · `devops/ci-secrets.md`
