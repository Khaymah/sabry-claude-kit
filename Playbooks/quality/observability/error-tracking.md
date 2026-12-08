# Error tracking

- **Situation:** crashes nobody reports, "the client says it broke but logs show nothing", unhandled errors in the browser or the mobile app, Sentry setup, grouping and noise.
- **Skip when:** a prototype with no users; logs are enough until real users arrive.
- **Decision:** unhandled errors on server, web and mobile go to one error tracker (Sentry SaaS, or self-hosted GlitchTip), tagged with release, environment and request id; expected business errors never do.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Not required; logs only |
| Standard | Any production app with real users |
| Advanced | Paying customers with an SLA; mobile apps at scale |

## Rules

### Minimum

- Nothing beyond logging; do not add a tracker to a prototype.

### Standard — adds

- One project per surface (api, web, mobile) in the tracker, DSN from `SystemSettings` (server) or build-time public config (web/mobile).
- Initialise before anything else so startup errors are caught; the error middleware reports only 5xx and unknown errors.
- Every event has `release` (git sha or version), `environment` (`APP_ENV`), `RequestId`, and `UserId` (an id, never email or name).
- Source maps uploaded on each web build and deleted from the public bundle; release created in the deploy script.
- Turn collection off explicitly with `dataCollection` (`@sentry/*` v11): its defaults collect user info, cookies, headers, bodies, query params, database query data and stack-frame variables, so set each to off (example below; checked in `@sentry/core` 11.23 types). Older SDKs use a different option: check your version.
- `beforeSend` also drops request bodies, cookies, headers and the query string, and scrubs the same keys as the logger from `extra`, breadcrumbs and URLs. Database errors are reported by code, table and constraint only: Drizzle's `DrizzleQueryError` message (and the top of its stack) holds the SQL and every bound parameter, and the driver's `detail` echoes the duplicate value (`Key (Email)=(a@b.com)`).
- The DSN for web and mobile is public by design; it allows only sending events, so the tracker's allowed-domains and rate limit are set, and no auth token for source map upload ever ships in the bundle (CI secret only).
- An alert rule: a new issue or a spike in an existing one notifies a human (`quality/observability/alerting.md`).

### Advanced — adds

- Performance monitoring sampled (`tracesSampleRate` 0.05–0.2), not 1.0.
- Issues linked to the tracker of record (GitHub issues); a weekly triage of the top issues by users affected.
- Mobile: crash-free sessions as a release health metric, with a threshold that blocks the staged rollout.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `AppError` with 4xx (validation, not found, declined) | Not reported; it is a normal response |
| Same error thrown 10,000 times in a loop | One issue; rate limit and fingerprint rules keep the quota |
| Browser extension or third-party script errors | Filtered by `allowUrls` set to our own domains |
| Error before the tracker initialises (bad config) | Process logs it and exits non-zero; PM2 or systemd restarts and the uptime alert fires |
| The tracker is down or blocked | The SDK drops events without affecting requests; nothing awaits it on the request path |
| Client asks for no third-party data processing | Self-hosted GlitchTip on our VPS, same SDK |
| 100×: Error volume 100× higher (a bug failing 500 requests/s) | Client-side `sampleRate` and per-issue rate limits keep events to a few per second; the SDK sends from an in-memory buffer in the background, so requests never wait on it; a quota alert before the plan runs out |
| Attacker: a request with `?token=…` or an `Authorization` header triggers a 500 | The event shows the path and `RequestId` only; no header, query string or token reaches the tracker |
| A unique violation escapes as a 500 (`DrizzleQueryError`) | The event reads `23505 Users Users_Email_key`; no SQL, parameter or `detail` text reaches the tracker |
| Twice / parallel: The same error hits many users at once | One issue grouped by fingerprint, with a user count, not thousands of issues |

## Example — Standard, Bun + Hono

```ts
import * as Sentry from "@sentry/bun"
import { DrizzleQueryError } from "drizzle-orm"
import { version as AppVersion } from "../../package.json"

Sentry.init({
  dsn: GetSetting("Observability.SentryDsn"),
  environment: Env.APP_ENV,
  release: AppVersion,
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, databaseQueryData: false, stackFrameVariables: false },
  beforeSend(Event, Hint) {
    if (Event.request) {
      delete Event.request.cookies
      delete Event.request.data
      delete Event.request.query_string
      delete Event.request.headers
      Event.request.url = Event.request.url?.split("?")[0]
    }
    if (Hint.originalException instanceof DrizzleQueryError) {
      const Db = DbErrorFields(Hint.originalException)
      const Main = Event.exception?.values?.at(-1)
      Event.exception = { values: [{ type: "DrizzleQueryError", value: [Db.Code, Db.Table, Db.Constraint].filter(Boolean).join(" "), stacktrace: Main?.stacktrace }] }
    }
    return ScrubEvent(Event)
  },
})

App.onError((Err, c) => {
  const IsExpected = Err instanceof AppError && Err.Status < 500
  if (!IsExpected) {
    Sentry.withScope((Scope) => {
      Scope.setTag("RequestId", c.get("RequestId"))
      Scope.setUser(c.get("User") ? { id: c.get("User").Id } : null)
      Sentry.captureException(Err)
    })
    c.get("Log").error(ErrFields(Err), "unhandled error")
  }
  return ErrorResponse(c, Err)
})
```

`ScrubEvent` applies the logger's redaction keys to `extra`, `contexts` and breadcrumb data. The Drizzle branch replaces the exception list (the thrown error is the last value; linked causes go too) with the SQLSTATE, table and constraint from `DbErrorFields` (`quality/maintainability/error-messages.md`); `ErrFields` is the logger's helper (`quality/observability/logging.md`).

Other stacks: `@sentry/nextjs` (wizard sets client, server and edge); `@sentry/react-native` with release health; Laravel `sentry/sentry-laravel`.

## Verify

- [ ] `[S]` A forced 500 appears in the tracker within a minute with release, environment and `RequestId`.
- [ ] `[S]` A 400 validation error does not appear.
- [ ] `[S]` A minified web stack trace is readable (source maps work), and `.map` files return 404 publicly.
- [ ] `[S]` The event contains no cookie, password or request body; a forced duplicate insert shows no SQL or email.
- [ ] `[S]` The SDK config sets every `dataCollection` field the example sets to off.
- [ ] `[A]` Sample rate below 1.0; quota usage under the plan.

## Pitfalls

- **Reporting every 4xx** → thousands of issues, real ones buried → report 5xx and unknown only.
- **No release tag** → can't tell if a deploy caused or fixed it → set `release` in every build.
- **Public source maps** → full source exposed → upload, then delete from the bundle.

## Related

`quality/observability/logging.md` · `quality/observability/alerting.md` · `quality/reliability/error-handling.md`
