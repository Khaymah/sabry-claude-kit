# Error boundaries

- **Situation:** "the whole page went white", Next.js `error.tsx`, `global-error.tsx`, `not-found.tsx`, a widget crash taking down a dashboard, Retry that does nothing, errors inside click handlers, "ChunkLoadError after deploy", what to show the user and what to report.
- **Skip when:** the screen has no server data and no third-party components (a static page). Designing the Error state copy of a data view: `frontend/four-states.md`; this file covers where crashes are caught and how recovery works.
- **Decision:** unexpected errors are caught at three layers: a `global-error.tsx` for the root layout, an `error.tsx` per route segment that matters, and a component boundary (react-error-boundary with TanStack Query's reset) around each independent widget; expected errors (validation, not found, forbidden, conflicts) are returned values handled in place and never thrown to a boundary. Fallbacks show a human message, a Retry that re-runs the server work, and the error `digest` as a reference; the full error goes to the tracker, never to the screen. The project's boundary components and copy win over the defaults below; no stack, SQL or raw message on screen stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Root `global-error.tsx`, one `error.tsx` for the app shell, `not-found.tsx` |
| Standard | Per-segment and per-widget boundaries, Retry that refreshes server data, reporting with digest |
| Advanced | Deploy-safe chunk recovery, error budgets per route, sampled reporting during incidents |

## Rules

### Minimum — always, never cut

- `error.tsx` and `global-error.tsx` are client components (`"use client"`); `global-error.tsx` renders its own `<html lang dir>` and `<body>` because it replaces the root layout.
- Never render `error.message` or `error.stack`. Show a translated message and, when present, `error.digest` in an LTR span as "reference" so support can find the server log. Next 16.3+ types `error` as `unknown` (a client throw may not be an `Error`): narrow before reading `digest`.
- Expected outcomes are not exceptions: a missing record calls `notFound()`, a validation failure returns field errors (`frontend/forms.md`), a `403` renders the no-access state (`frontend/four-states.md`).
- Every fallback has a way out: Retry, and a link to the home page. Never a dead end.
- Errors in event handlers, `setTimeout` and promises are not caught by boundaries: the handler catches, shows a toast or inline message (`frontend/toasts-feedback.md`) and reports.

### Standard — adds

- `error.tsx` for each segment that loads its own data (`orders`, `orders/[Id]`, `settings`), so a failure keeps the shell, sidebar and unsaved work elsewhere.
- An `error.tsx` does not catch errors thrown by the `layout.tsx` of its own segment; the parent segment's boundary does. Put risky data reads in pages or child components, not layouts.
- Retry re-runs the server work: Next 16.3+ passes `retry` to `error.tsx` and `global-error.tsx` (16.2: `unstable_retry`); older versions call `StartRetry(() => { Router.refresh(); reset() })` in a `useTransition`. `reset()` alone re-renders the client tree with the same failed server payload.
- Dashboards: each widget sits in `QueryErrorResetBoundary` + `ErrorBoundary`, so one failure shows one card's error and Retry refetches only that query (`useSuspenseQuery` or `throwOnError`).
- Component boundaries reset when their inputs change: `resetKeys={[Pathname, TenantId]}`.
- `try/catch` around code that may call `notFound()`, `redirect()` or `forbidden()` rethrows them with `unstable_rethrow(Error)` first; swallowing them turns a 404 into an error page.
- Server-side errors (they reach the client with a `digest`) are reported once, in `instrumentation.ts` `onRequestError`; the boundary's effect reports only errors without a digest (client render errors), with route pattern and release, never the URL query or form values (`quality/observability/error-tracking.md`).

### Advanced — adds

- `ChunkLoadError` or a failed dynamic import after a deploy reloads the page once (flag in `sessionStorage`), then shows the error page with Reload (`frontend/web-performance.md`).
- During an incident the client reports one event per fingerprint per session, so 10,000 users on a broken route send at most one event each.
- Error rate per route with an alert threshold (`quality/observability/alerting.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server component throws a database error containing SQL and a customer email | Production replaces the message; the fallback shows the generic text and `digest`; the server log holds the full error with that digest; nothing sensitive reaches the browser |
| The `orders/layout.tsx` itself throws | `orders/error.tsx` does not catch it; the parent `(app)/error.tsx` renders inside the app shell; a root layout error renders `global-error.tsx` |
| Click handler throws while saving | No boundary involved; the handler's catch shows "not saved" with Retry, the form keeps its values, the error is reported |
| User presses Retry after the API recovered | `retry()` (before 16.2: `Router.refresh()` plus `reset()`) refetches the segment; the page renders without a full reload |
| `notFound()` called inside a `try` block | `unstable_rethrow` lets it through; the user sees the 404 page, not "something went wrong" |
| One of 12 dashboard widgets throws while rendering bad data | That card shows its fallback with Retry; the other 11 stay interactive |
| Attacker sends crafted input to trigger stack traces | Validation returns `400 VALIDATION_FAILED` before any throw; unexpected errors show only the digest; the tracker scrubs bodies and query strings |
| Open tab requests a chunk removed by a new deploy | Reloads once and gets the new build; a second failure shows the error page, never a reload loop |
| Data at 100×: API down for 5 minutes, 5,000 active users with 12 widgets each | Each widget fails alone; reports deduplicated per fingerprint per session (≤ 5,000 events, not 60,000); TanStack Query retries 3 times with backoff, not a tight loop |
| Twice / parallel: user clicks Retry five times quickly | Button disabled while the transition is pending; one refresh in flight |

## Example — Standard, Next.js + react-error-boundary + TanStack Query

```tsx
"use client"

import { useEffect, useTransition } from "react"

export default function SegmentError({ error, retry }: { error: unknown; retry: () => void }) {
  const [Pending, StartRetry] = useTransition()
  const Digest = error instanceof Error && "digest" in error && typeof error.digest === "string" ? error.digest : undefined
  useEffect(() => { if (!Digest) ReportError(error) }, [error, Digest])
  return (
    <section role="alert" className="mx-auto max-w-md p-6 text-center">
      <h2 className="text-lg font-semibold">{Labels.SomethingFailed}</h2>
      {Digest && <p className="mt-2 text-sm">{Labels.Reference} <span dir="ltr">{Digest}</span></p>}
      <div className="mt-4 flex justify-center gap-3">
        <button disabled={Pending} onClick={() => StartRetry(() => retry())} className="focus-visible:ring-2">{Labels.Retry}</button>
        <a href="/" className="focus-visible:ring-2">{Labels.Home}</a>
      </div>
    </section>
  )
}
```

```tsx
"use client"

import { QueryErrorResetBoundary } from "@tanstack/react-query"
import { ErrorBoundary } from "react-error-boundary"
import { usePathname } from "next/navigation"

export function WidgetBoundary({ Children, Title, TenantId }: { Children: React.ReactNode; Title: string; TenantId: string }) {
  const Pathname = usePathname()
  return (
    <QueryErrorResetBoundary>
      {({ reset }) => (
        <ErrorBoundary
          onReset={reset}
          resetKeys={[Pathname, TenantId]}
          onError={(Error) => ReportError(Error, { Widget: Title })}
          fallbackRender={({ resetErrorBoundary }) => (
            <div role="alert" className="rounded-lg border p-4">
              <p>{Labels.WidgetFailed}</p>
              <button onClick={resetErrorBoundary} className="mt-2 focus-visible:ring-2">{Labels.Retry}</button>
            </div>
          )}
        >
          {Children}
        </ErrorBoundary>
      )}
    </QueryErrorResetBoundary>
  )
}
```

The first file is `error.tsx` for Next 16.3+; on older versions take `reset`, call `useRouter()` and retry with `StartRetry(() => { Router.refresh(); reset() })`. `ReportError` wraps the tracker SDK with the scrubbing from `quality/observability/error-tracking.md` and its own per-session dedupe. Other stacks: Remix `ErrorBoundary` exports and SvelteKit `+error.svelte` follow the same three layers.

## Verify

- [ ] `[M]` Throw in a server component in a production build: the fallback shows a digest and no message or stack; the server log has the same digest.
- [ ] `[M]` Throw in the root layout: `global-error.tsx` renders with `lang` and `dir`.
- [ ] `[S]` Fail one dashboard widget: the rest stay usable; Retry refetches only that query.
- [ ] `[S]` Make the API fail then recover: Retry renders fresh data without a full reload.
- [ ] `[S]` `grep -rn "error.message" app/**/error.tsx` finds nothing rendered.
- [ ] `[A]` Delete a chunk file after load and navigate: one reload, then the error page.

## Pitfalls

- **`reset()` alone as Retry** → the same failed server payload renders again → refresh in a transition, then reset.
- **One boundary for the whole app** → one widget blanks every screen → per segment and per widget.
- **Throwing for validation and 404** → users see a crash page for normal outcomes → return values, `notFound()`.
- **Showing `error.message`** → leaks internals, confuses users → translated text plus digest.

## Related

`frontend/four-states.md` · `frontend/toasts-feedback.md` · `frontend/web-performance.md` · `frontend/nextjs-app-router-structure.md` · `quality/observability/error-tracking.md` · `quality/reliability/error-handling.md`
