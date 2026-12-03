# Crash reporting for mobile apps

- **Situation:** the app closes by itself on some phones, "the client says it crashed but we see nothing", unreadable stack traces from release builds, crashes after an OTA update, ANRs and freezes on cheap Androids, Sentry or Crashlytics setup in React Native / Expo or Flutter, crash-free rate before a rollout.
- **Skip when:** server and web error tracking (`quality/observability/error-tracking.md` owns the tracker choice, grouping and alerts); a demo build that never reaches a real user.
- **Decision:** one crash tracker (Sentry `@sentry/react-native` by default; Crashlytics if the project already uses Firebase) initialised as the first import of the entry file, with release and build taken from the native app, symbols (Hermes source maps, dSYMs, R8 mapping) uploaded by CI for every store build and every OTA update, the user recorded as an opaque id only, and crash-free sessions used as the gate of every staged rollout. The project's tracker and naming win; the no-personal-data rule and symbol upload for every shipped build are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any build in real users' hands: JS and native crashes captured, symbols uploaded, no personal data |
| Standard | Production app: OTA updates tagged, error boundary, ANR / app hang tracking, alerts on new crashes |
| Advanced | Large install base or SLA: crash-free gate on staged rollouts, per-build dashboards, performance sampling |

## Rules

### Minimum — always, never cut

- Initialise in the entry file before any other app import, so a crash during module load is caught; wrap the root with `Sentry.wrap`.
- Do not set `release` or `dist` by hand: the SDK reads `bundleId@version+build` and the build number from the native app, and the uploaded symbols must match exactly. A hand-typed release is the usual cause of unreadable traces.
- CI uploads symbols for every store build (Expo: the `@sentry/react-native/expo` config plugin plus `getSentryExpoConfig` in `metro.config.js`; bare: the Gradle plugin and the Xcode build phase). The upload token is a CI / EAS secret (`SENTRY_AUTH_TOKEN`), never in `app.json`, `.env` committed files or the bundle (`devops/ci-secrets.md`).
- The DSN is public by design (it only allows sending events): it comes from build config (`EXPO_PUBLIC_SENTRY_DSN`), and the tracker project has rate limits and spike protection on.
- Personal-data collection off explicitly: `dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false }` on SDKs built on Sentry JS v11+ (the defaults collect all of it); an older SDK has a single PII flag instead, set off; check your version. The user is `{ id }` only (never name, phone, email); screenshots, view hierarchy and session replay stay off on screens that show personal or financial data (default: off everywhere).
- `beforeSend` drops request headers, bodies, cookies and query strings; `beforeBreadcrumb` drops console breadcrumbs and strips query strings from HTTP breadcrumb URLs (reset tokens, OTPs and coupon codes live there).
- Expected API errors (`4xx`, validation, declined payment) are not reported; only crashes, `5xx` surprises and unknown errors are.
- Sign-out calls `Sentry.setUser(null)` and clears tenant tags, so the next user's crashes are not filed under the previous one.
- Events from development builds are not sent (`enabled: !__DEV__`).

### Standard — adds

- A root error boundary shows a "something went wrong, retry" screen and reports once; screen-level boundaries on heavy screens (maps, PDF, camera) keep the rest of the app usable.
- OTA updates (EAS Update): run `npx sentry-expo-upload-sourcemaps dist` after each `eas update` export, in the same CI job; the SDK's Expo context records the update id, channel and runtime version on every event.
- App hangs (iOS, on by default) and Android ANRs (native Android SDK) are tracked; an ANR rate above Google Play's bad-behaviour threshold is an alert, since Play lowers visibility of such apps (confirm the current threshold in Play Console's Android vitals).
- Alert on a new issue in the latest release and on a spike (`quality/observability/alerting.md`); each issue shows release, build, OS, device model and update id.
- Tag `TenantId` and the app's `X-App-Build`; never tag anything that identifies a person.
- Keep each release's build artifacts (bundle, maps, mapping files) for as long as that build can be installed.

### Advanced — adds

- Staged rollout (Play 1% → 10% → 50% → 100%, App Store phased release) advances only when crash-free sessions for the new build stay at or above the previous build's rate (default 99.5%) over at least 1,000 sessions.
- Performance tracing sampled at 0.05–0.2, app start and slow/frozen frames tracked per build (`quality/performance/mobile-app-performance.md`).
- A weekly triage of the top crashes by users affected, linked to issues in the tracker of record.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Native crash in the first 200 ms, before JS loads | Captured by the native SDK, stored on disk, sent on the next launch with the right release |
| Crash while offline | Event cached (default up to 30 envelopes), sent when the network returns; nothing blocks the UI |
| OTA update 2.3.1-u7 crashes on open for 4% of users | Events carry the update id and channel; traces readable from the uploaded update maps; previous update republished (`eas update:republish`) within minutes, no store build needed |
| Release build installed before symbol upload was set up | Traces stay minified; the build's saved maps are uploaded for that exact release and build, or the issue is marked "needs next build" |
| 400 validation error from the API | Not reported; shown to the user as a form error |
| Breadcrumb holds `GET /reset?token=…` or a request with `Authorization` | URL stored without the query string; headers removed; no token reaches the tracker |
| Attacker extracts the DSN from the APK and floods fake events | Tracker rate limits and spike protection drop the flood; the DSN can only send, never read; the auth token was never in the app |
| Shared phone: user A signs out, user B signs in, app crashes | Event carries B's opaque id only; A's id was cleared at sign-out |
| Data at 100×: 1M daily sessions, a bug crashes 20% of them | Crashes grouped into one issue with a user count; tracing at 0.05 keeps quota; the crash-free gate halts the staged rollout automatically |
| Twice / parallel: the app crash-loops on every launch | One issue (same stack groups together) with one event per launch and a user count; repeated taps on the boundary's retry add events to that issue, not new issues; the crash-free gate pauses the rollout |
| Device clock set to 2030 | Tracker uses its own receive time for ordering; the event's device time is kept as context only |

## Example — Standard, Expo + `@sentry/react-native`

```tsx
import * as Sentry from "@sentry/react-native"

const SENSITIVE = /token|password|otp|pin|authorization|cookie|phone|email|national|card|iban/i

function Scrub(Data: Record<string, unknown> | undefined) {
  if (!Data) return
  for (const Key of Object.keys(Data)) if (SENSITIVE.test(Key)) Data[Key] = "[scrubbed]"
}

Sentry.init({
  dsn: process.env.EXPO_PUBLIC_SENTRY_DSN,
  environment: process.env.EXPO_PUBLIC_APP_ENV,
  enabled: !__DEV__,
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
  attachScreenshot: false,
  attachViewHierarchy: false,
  tracesSampleRate: 0.05,
  maxBreadcrumbs: 50,
  beforeBreadcrumb(Crumb) {
    if (Crumb.category === "console") return null
    if (typeof Crumb.data?.url === "string") Crumb.data.url = Crumb.data.url.split("?")[0]
    Scrub(Crumb.data)
    return Crumb
  },
  beforeSend(Event, Hint) {
    if (Hint.originalException instanceof ApiError && Hint.originalException.Status < 500) return null
    if (Event.request) {
      delete Event.request.headers
      delete Event.request.data
      delete Event.request.cookies
      delete Event.request.query_string
      if (Event.request.url) Event.request.url = Event.request.url.split("?")[0]
    }
    Scrub(Event.extra)
    return Event
  },
})

export function OnSignedIn(User: { Id: string; TenantId: string }) {
  Sentry.setUser({ id: User.Id })
  Sentry.setTag("TenantId", User.TenantId)
}

export function OnSignedOut() {
  Sentry.setUser(null)
  Sentry.setTag("TenantId", undefined)
}

function App() {
  return (
    <Sentry.ErrorBoundary fallback={({ resetError }) => <CrashScreen OnRetry={resetError} />}>
      <RootNavigator />
    </Sentry.ErrorBoundary>
  )
}

export default Sentry.wrap(App)
```

Typechecked against `@sentry/react-native` 7.13 with Expo SDK 54 (`ApiError`, `CrashScreen` and `RootNavigator` are the app's own). CI runs `eas update --channel production` then `npx sentry-expo-upload-sourcemaps dist` with `SENTRY_ORG`, `SENTRY_PROJECT` and `SENTRY_AUTH_TOKEN` from CI secrets.

Other stacks: Crashlytics (`@react-native-firebase/crashlytics`) with the same no-PII and symbol rules; Flutter `sentry_flutter` with `--obfuscate --split-debug-info` and the symbols uploaded by `sentry_dart_plugin`.

## Verify

- [ ] `[M]` A forced native crash and a JS crash in a release build both appear with readable, symbolicated frames.
- [ ] `[M]` An event's JSON has no `Authorization`, cookie, query string, phone or email; the user field is an id only.
- [ ] `[M]` `grep -r SENTRY_AUTH_TOKEN` over the repo and the built bundle finds only CI config references.
- [ ] `[S]` A crash after an OTA update shows the update id and a readable trace.
- [ ] `[S]` A 4xx from the API produces no event.
- [ ] `[A]` A staged rollout with a crash-free rate below the gate stops at its current percentage.

## Pitfalls

- **Hand-set `release` string** → symbols never match → let the SDK read it from the native app.
- **Maps uploaded for store builds only** → every OTA crash unreadable → upload after each `eas update`.
- **`setUser({ email })` for convenience** → personal data in a third-party tool → opaque id, look the user up in our admin.
- **Reporting every caught API error** → quota burnt, real crashes buried → crashes and `5xx` only.

## Related

`quality/observability/error-tracking.md` · `frontend/error-reporting-client.md` · `quality/observability/alerting.md` · `quality/performance/mobile-app-performance.md` · `mobile/force-update.md` · `devops/ci-secrets.md` · `security/log-scrubbing-pii.md`
