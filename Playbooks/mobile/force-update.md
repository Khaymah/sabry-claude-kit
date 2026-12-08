# Force update and API compatibility windows

- **Situation:** "force users to update the app", minimum supported version, a critical bug in an old build, soft "new version available" prompt, old app versions breaking after a backend change, Expo OTA updates vs store releases.
- **Skip when:** web-only clients. The server side (`X-App-Version`, `426`, `Deprecation` headers) is in `backend/api/versioning.md`; this file adds the app side and the release process.
- **Decision:** the app reads an unauthenticated `GET /app-config` at launch and on resume that returns per-platform `MinBuild` (hard block) and `RecommendedBuild` (soft prompt), compared as integer build numbers; the API enforces it with `426` on every request through the one upgrade gate of `backend/api/versioning.md` (or the project's existing upgrade signal), and `MinBuild` is raised only after the replacing build is live for 100% of users in every store it ships to.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One store per platform: hard minimum, `426` handler in the app |
| Standard | Production app: soft prompt, compatibility window, usage per build, feature kill switches |
| Advanced | Several stores (Huawei AppGallery), staged minimums, OTA channels, scheduled hard updates |

## Rules

### Minimum — always, never cut

- The app sends its build number (`versionCode` / `CFBundleVersion`) as `X-App-Build` next to the `X-App-Version` and `X-App-Platform` of `backend/api/versioning.md`. Builds are compared as integers, never as version strings (`"1.10.0" < "1.9.0"` as text).
- One gate, not two: extend the project's existing `426` middleware (`AppVersionGate`). A request with `X-App-Build` is checked against `App.MinBuild.<Platform>`; an older build that sends only `X-App-Version` is still checked against `App.MinVersion.<Platform>`, so adding builds never blocks builds that are still supported.
- The API client handles `426` globally: any request returning it shows the update screen. The `426` body carries a localised `Message`, so builds older than this handler still show "please update" through their generic error display.
- The update screen offers only the store link, support contact and logout; it never wipes local data or the offline queue (`mobile/offline-sync.md`).
- `MinBuild` per platform; raise it only when the new build is approved and rolled out to 100% on that platform's store.
- A request with neither `X-App-Build` nor `X-App-Version` (but a mobile `X-App-Platform`) is treated as the oldest build (`backend/api/versioning.md`).
- Endpoints that let a user finish an in-flight money flow (payment status, logout) are exempt from `426`, so nobody is stuck not knowing whether they paid.
- `MinBuild` changes are settings with an audit row (`backend/data/audit-log.md`), not code deploys.
- The build headers are client claims: the gate is a compatibility signal, never a security control. A fix for a security hole is enforced on the server for every caller (the vulnerable endpoint changed or disabled), not by raising `MinBuild` alone; a spoofed `X-App-Build: 999999` must gain nothing.
- `X-App-Build` is validated as 1 to 9 digits and `X-App-Platform` against the allow-list; `/app-config` reads only the allow-listed platform key, never a setting name built from raw input.

### Standard — adds

- `RecommendedBuild`: a dismissible prompt at most once a day; never blocks.
- `/app-config` is public, cached (in memory and `Cache-Control: public, max-age=300`), and works before login; the app caches the last response for offline launches.
- Compatibility window: the API supports every build ≥ `MinBuild`; request logs carry the build, and a dashboard shows usage per build before any old behaviour is removed (default window 3 months after the replacing release).
- Feature kill switch: `/app-config` returns `DisabledFeatures` per build range, so a broken screen is turned off without forcing an update; when the reason is data corruption or security, the server rejects the feature's endpoints for those builds too.
- OTA updates (Expo Updates, CodePush) ship JavaScript only and are pinned to a `runtimeVersion`; any native change or a fix to a native crash needs a store build and, if urgent, a `MinBuild` raise.
- Android in-app updates API (immediate for hard, flexible for soft) where Google Play is present; iOS opens the App Store page.

### Advanced — adds

- Store per install (`X-App-Store`: Play, AppStore, AppGallery, Direct): Huawei devices without Google services get the AppGallery link and their own `MinBuild`.
- Scheduled hard update: `MinBuildFrom` date with a countdown in the soft prompt, for planned breaking changes.
- Staged minimums per country or tenant when one market's release lags.

## Edge cases

| Case | Expected behaviour |
|---|---|
| App offline at launch | Uses the cached config; with none, the app opens; the server `426` applies once online |
| `MinBuild` raised before the iOS build is approved | Prevented by process: per-platform values, raised after the store is live; if it happens, lower it immediately |
| Android staged rollout at 20% | `MinBuild` not raised; users outside the rollout would see "update" with no update in the store |
| iOS build 120 and Android build 118 for the same release | Separate per-platform values; never one shared number |
| Build released before the `426` handler existed | Gets `426` with a localised `Message` its generic error dialog shows |
| User in the middle of a card payment when `MinBuild` rises | Payment status polling still answers; the update screen appears after the result |
| Offline queue holds mutations from a now-blocked build | Queue kept; after updating, the new build migrates and sends it |
| Huawei device without Google Play | AppGallery link (Advanced) or the APK download page; never a dead Play link |
| Old rows: settings stored as a version string `"2.3.1"` | Migrated to integer builds per platform; the string kept only for display |
| Data at 100×: 1M app opens a minute after a broadcast push (~17,000 requests/s) | `/app-config` served from memory and cached at the CDN per `Platform`; the gate reads the in-memory settings snapshot; no database read per call |
| Attacker: sends `X-App-Build: 999999` or `Platform=../secret` | The high build passes the gate and gains nothing beyond what any current build may do; an unknown platform is `400` from `PlatformSchema` |
| Twice / parallel: two admins change `MinBuild` at the same time | `Version` check on the settings form; the second gets `409`; both audited |

## Example — Standard, Bun + Hono

```ts
const EXEMPT_PATHS = new Set(["/api/v1/app-config", "/api/v1/auth/logout", "/api/v1/payments/status"])

App.get("/api/v1/app-config", (C) => {
  const Platform = PlatformSchema.parse(C.req.query("Platform"))
  C.header("Cache-Control", "public, max-age=300")
  return C.json({ Data: {
    MinBuild: GetSetting(`App.MinBuild.${Platform}`),
    RecommendedBuild: GetSetting(`App.RecommendedBuild.${Platform}`),
    StoreUrl: GetSetting(`App.StoreUrl.${Platform}`),
    DisabledFeatures: GetSetting(`App.DisabledFeatures.${Platform}`),
  } })
})

export const AppVersionGate = createMiddleware<AppEnv>(async (C, Next) => {
  const Header = C.req.header("X-App-Platform")
  if ((Header !== "ios" && Header !== "android") || EXEMPT_PATHS.has(C.req.path)) return Next()
  const Platform = Header === "ios" ? "Ios" : "Android"
  const Build = C.req.header("X-App-Build")
  const MinBuild = GetSetting(`App.MinBuild.${Platform}`)
  const Minimum = GetSetting(`App.MinVersion.${Platform}`)
  const Blocked = Build !== undefined
    ? !/^\d{1,9}$/.test(Build) || Number(Build) < MinBuild
    : CompareSemver(C.req.header("X-App-Version") ?? "0.0.0", Minimum) < 0
  if (Blocked) {
    return C.json({ Success: false, Error: { Code: "APP_UPGRADE_REQUIRED", Message: T(C, "APP_UPGRADE_REQUIRED"), Details: { Minimum, MinBuild } } }, 426)
  }
  await Next()
})
```

`GetSetting` reads the in-memory `SystemSettings` snapshot, so neither path touches the database. This replaces the `AppVersionGate` of `backend/api/versioning.md` rather than running beside it; `App.MinVersion` stays only for builds that predate `X-App-Build`. The error envelope is the owner's default; keep the project's.

Other stacks: Firebase Remote Config can hold the same values, but the server `426` stays the backstop; `react-native-version-check` or the Play in-app updates library on the device.

## Verify

- [ ] `[M]` A build below `MinBuild` gets `426` on any non-exempt route and the app shows the update screen.
- [ ] `[M]` Build `10` vs `9` compares correctly (integers).
- [ ] `[M]` Payment status still answers for a blocked build.
- [ ] `[S]` Launching offline with a cached config works; offline queue survives the update.
- [ ] `[S]` A build-usage chart exists before removing any old field.
- [ ] `[A]` A Huawei device gets the AppGallery link.

## Pitfalls

- **Comparing version strings** → `1.10` treated as older than `1.9` → integer builds.
- **Raising `MinBuild` on release day before store approval** → every iOS user locked out → raise after 100% live.
- **Force-update check only in the app** → old builds that never call it keep hitting changed endpoints → server `426`.
- **OTA for a native fix** → the crash stays → store build plus `MinBuild`.

## Related

`backend/api/versioning.md` · `mobile/offline-sync.md` · `backend/data/audit-log.md` · `backend/reliability/caching.md` · `devops/ci-cd.md`
