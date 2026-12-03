# App size and startup work

- **Situation:** "the APK is 90 MB", users with full 32 GB phones uninstall the biggest app, the Play listing shows a large download on mobile data, the app grew 20 MB after adding one library, OTA updates download megabytes, the splash screen stays while the app loads fonts, catalogs and SDKs, "what runs before the first screen", measuring cold start properly.
- **Skip when:** render speed, lists, cached first screen and the general cold-start budget are `quality/performance/mobile-app-performance.md`; this file adds the size budget and the work allowed before the first frame. Web bundle size: `quality/performance/frontend-bundle-size.md`.
- **Decision:** the app has a size budget (defaults: Android download ≤ 30 MB, iOS download ≤ 60 MB, OTA update ≤ 2 MB of JS plus changed assets) measured on every release build in CI from the store artifacts, and a startup budget that allows only language, catalog of the active language and session restore before the splash hides; every SDK, font and asset must justify its bytes, and everything else initialises after the first screen. Budgets are defaults when the project has none; measuring release artifacts, not dev builds, is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any store app: AAB, release-mode measurement, no unused heavy SDKs, fonts and images sized |
| Standard | Production app: size and startup numbers recorded per release, CI fails on budget, deferred SDK init, font subsets |
| Advanced | Low-end market focus or large app: per-module size report, startup traces in CI on a real device, dynamic downloads for rare features |

## Rules

### Minimum — always, never cut

- Ship an Android App Bundle (Play splits by ABI, density and language); a universal APK for direct download is built separately and is expected to be bigger.
- Measure size from release artifacts: `bundletool get-size total` on the AAB for Android, App Store Connect's size report (App Thinning) for iOS; never the debug build or the uploaded file size.
- Release builds: Hermes bytecode on, R8 minification and resource shrinking on (Expo: `expo-build-properties` with `enableMinifyInReleaseBuilds` and `enableShrinkResourcesInReleaseBuilds`), source maps uploaded to the crash tracker and not shipped (`mobile/crash-reporting.md`).
- No library is added for a few lines; before adding a native SDK, record its size cost from a test build. Remove native modules no screen uses (each Expo module adds native code even if never imported).
- Images are WebP or compressed PNG at the largest density shown; no 4 MB onboarding PNGs, no full-resolution photos in `assets/`; large media is downloaded on demand and cached (`mobile/image-caching.md`).
- Before the first screen, only these run: restore session, resolve language, load that language's catalog; analytics, crash breadcrumbs beyond init, remote config, chat SDKs and prefetches start after it.

### Standard — adds

- Fonts are embedded at build time (`expo-font` config plugin) instead of loaded at runtime, limited to the weights used (default two per family), and Arabic fonts are subset to Arabic and Latin ranges when the licence allows (`quality/performance/font-loading.md`).
- Catalogs per language are separate files; only the active one is parsed at start (`mobile/rtl-localisation-mobile.md`).
- Large static data (cities, products for offline use) is not bundled as JSON in JS; it is downloaded or shipped as a SQLite asset and read lazily.
- Imports with side effects at module load (SDK `init` on import, big constant tables) are moved behind functions called after the first screen; `requestIdleCallback` runs deferred tasks.
- CI records per release: Android download size (AAB, typical device spec), iOS download size, JS bundle size, OTA update size; the pipeline fails when a budget is exceeded or the size grows more than 10% versus the previous release without an approved note.
- Cold start measured on the team's low-end Android with `adb shell am start -W` (TotalTime) three times, median recorded; iOS with Xcode's App Launch template; the crash tracker's app start metric watches the field.
- OTA updates: assets that rarely change stay in the store build; an update that adds large assets ships as a store release instead (`mobile/force-update.md`).

### Advanced — adds

- Per-dependency size report (Android Studio APK Analyzer, `source-map-explorer` on the JS bundle) reviewed when the budget moves.
- Startup trace on a real device in CI per release; a 20% regression blocks the release.
- Rare heavy features (document scanner, AR, video editor) behind on-demand download or a web fallback, not in the base install.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Developer adds a PDF + charts + maps SDK in one feature, AAB download grows 30 → 52 MB | CI size step fails with the per-release diff; the feature lazy-loads, or the owner approves a new budget in writing |
| Universal APK for users without Play (`mobile/huawei-no-gms.md`) is 70 MB | Expected for a universal build; ABI-split APKs (arm64-v8a for most phones) are offered on the download page |
| Splash waits for 8 font files and remote config on 3G | Fonts embedded at build time, remote config read from last cached value; splash hides after session and language only |
| A JSON of 30,000 products bundled in JS | Bundle size and parse time jump; moved to a downloaded SQLite file read by query |
| OTA update includes a 6 MB new onboarding video | Update rejected by the size check; the video ships in the next store build or streams on demand |
| Attacker inspects the smaller, minified bundle | Minification is not protection; still no secrets in the bundle (`mobile/device-integrity-root.md`); the server checks everything |
| Old builds: users on a 95 MB release from last year | Next release is smaller; `MinBuild` is not raised for size alone |
| Data at 100×: the app grows to 300 screens and 120 dependencies | Size budget per release and per-dependency report keep growth visible; screens load lazily; startup still does only session, language and catalog |
| Twice / parallel: deferred tasks and a user action both initialise the same SDK | Each SDK init is a single-flight function (`Init ??= Start()`), so it runs once whoever calls first |

## Example — Standard, Expo startup and CI size check

```ts
import * as SplashScreen from "expo-splash-screen"

void SplashScreen.preventAutoHideAsync()

export async function Boot() {
  const Started = Date.now()
  const Lang = await ResolveLanguage()
  await Promise.all([LoadCatalog(Lang), RestoreSession()])
  return Date.now() - Started
}

export function OnFirstScreenReady(BootMs: number, Report: (Name: string, Ms: number) => void) {
  void SplashScreen.hideAsync()
  Report("Startup.BootMs", BootMs)
  requestIdleCallback(() => {
    for (const Task of Deferred) void Promise.resolve().then(Task).catch(() => undefined)
  })
}
```

```bash
bundletool build-apks --bundle=app-release.aab --output=app.apks --device-spec=ci/device-spec-arm64.json
SIZE=$(bundletool get-size total --apks=app.apks | awk -F, 'NR==2 {print $2}')
echo "Android download size: $SIZE bytes"
test "$SIZE" -le $((30 * 1024 * 1024)) || { echo "Size budget exceeded"; exit 1; }
```

The TypeScript part is typechecked with Expo SDK 54 (`expo-splash-screen` 31; `requestIdleCallback` is a React Native global). `ResolveLanguage` comes from `mobile/rtl-localisation-mobile.md`; `LoadCatalog` and `RestoreSession` are the app's own; `Deferred` lists analytics flush, remote config refresh and SDK inits, each a single-flight function. `OnFirstScreenReady` is called by the first screen's layout effect. `ci/device-spec-arm64.json` describes a typical arm64 phone (`supportedAbis`, `screenDensity`, `supportedLocales`, `sdkVersion`); `get-size total` prints a `MIN,MAX` CSV and the script reads the maximum. The bundletool commands were not run here.

Other stacks: Flutter `flutter build appbundle --analyze-size` and `--split-debug-info`; native Android Baseline Profiles for startup.

## Verify

- [ ] `[M]` The release AAB's download size from `bundletool get-size total` is recorded and within the budget.
- [ ] `[M]` Before the splash hides, a startup trace shows only session restore, language and catalog work.
- [ ] `[S]` CI fails a pull request that pushes the size over budget (tested once with a large dummy asset).
- [ ] `[S]` Cold start median on the low-end test phone is recorded for this release next to the previous one.
- [ ] `[A]` The startup trace in CI flags a 20% regression.

## Pitfalls

- **Measuring the debug APK** → numbers several times too big or too small → release AAB with bundletool.
- **SDK `init` at import** → every SDK slows the first frame → init after the first screen.
- **Bundling data as JSON** → bigger download and seconds of parse on cheap phones → downloaded SQLite or paged API.
- **Shipping big assets by OTA** → every user downloads megabytes on mobile data → store build for assets.

## Related

`quality/performance/mobile-app-performance.md` · `quality/performance/font-loading.md` · `mobile/image-caching.md` · `mobile/crash-reporting.md` · `mobile/force-update.md` · `mobile/rtl-localisation-mobile.md` · `mobile/expo-project-structure.md`
