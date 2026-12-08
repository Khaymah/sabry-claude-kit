# End-to-end tests for the mobile app

- **Situation:** "test the app on a real phone before release", Maestro or Detox for React Native / Expo, the login → order → pay journey breaking after an update, flaky UI tests, tests that pass in English and break in Arabic, testing push taps, offline and permissions, running mobile tests in CI or EAS.
- **Skip when:** the journey can be covered by API integration tests and component tests (`quality/testability/integration-db.md`, `quality/testability/component-tests-frontend.md`); web E2E (`quality/testability/e2e.md` owns the general rules: few journeys, seeded data, no sleeps).
- **Decision:** 5–10 Maestro flows for the journeys that make or lose money (sign-in, browse → order → pay, the app's core job, offline submit and sync, a push-tap open), run on a release-like build (`preview` profile, not a dev client) against a test backend with per-run seeded data, selecting elements by `testID` that never changes with language; the smoke subset runs on an Android emulator on every pull request, the full set on one low-end Android and one iPhone before each store release, in Arabic and English. Detox replaces Maestro only when the project already uses it. Flow names and counts are defaults; no real accounts, no production backend and no secrets in flow files are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A manual release checklist on two real phones; 1–3 Maestro flows run locally before release |
| Standard | Production app: 5–10 flows, seeded per run, CI on pull requests (smoke) and before release (full), Arabic and English |
| Advanced | Frequent releases or OTA updates: device farm or EAS Workflows on real devices, offline and push flows, release blocked on failure |

## Rules

### Minimum — always, never cut

- Tests run against a test backend (`APP_ENV=test` or a staging copy with fake data), never production; the build's API URL is the test one by variant (`mobile/expo-project-structure.md`).
- Test accounts and keys come from CI secrets passed as Maestro `--env` values (`E2E_PHONE`, `E2E_OTP`); flow files and the repo hold no credentials (`devops/ci-secrets.md`).
- Seed endpoints exist only when `APP_ENV=test` and also require `X-Test-Seed-Key` (compared in constant time), exactly as `quality/testability/e2e.md` sets for the web; a production build of the API never mounts them.
- Elements are selected by `testID` (`id:` in Maestro); visible text is asserted only for messages that matter to the user, in the language the run sets.
- No fixed sleeps: `extendedWaitUntil` with a timeout on a visible element.
- One security flow: user B opens user A's order by deep link and sees "not available" (the API answers `404`).

### Standard — adds

- Every run creates its own tenant or user through the seed endpoint with a run id (`E2E-<CI run>-<shard>`), so parallel runs and reruns never share state; a nightly job deletes test tenants older than a day.
- `launchApp: clearState: true` at the start of each flow; permissions set explicitly in `launchApp` so a system dialog never blocks a flow by surprise, plus one flow that denies a permission and checks the fallback.
- Language is set per run (device locale or the app's saved language) and the same flows run in Arabic (RTL) and English.
- OTP in tests: the test backend accepts a fixed test OTP only for numbers in a reserved test range, only when `APP_ENV=test` (`backend/auth/otp.md`); never a bypass flag in the app.
- Flows reuse subflows (`runFlow: subflows/sign-in.yaml`) so a login change is fixed once.
- On failure, CI keeps the screenshot, the Maestro report and the device log as artifacts for 14 days; a flaky flow is quarantined and fixed within a week (`quality/testability/flaky-tests.md`).
- Payments use the provider's test mode and test cards; the flow asserts our result screen and the order status from the API, not the provider's page layout.

### Advanced — adds

- Real devices before release (device farm, Maestro Cloud or EAS Workflows), including a 3 GB RAM Android and the oldest supported iOS.
- Offline flow: airplane mode on, submit, airplane mode off, the record appears once on the server (`mobile/offline-sync.md`).
- Push flow: the test backend sends a push to the test device; tapping it opens the right screen (`mobile/push-deep-links.md`).
- An OTA update is tested on the store build it targets (same `runtimeVersion`) before it is published to production.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two CI runs at once against the same test backend | Each seeds its own tenant with its run id; no flow sees the other's orders |
| A flow fails after creating an order | Next run starts from a fresh tenant; the leftover is removed by the nightly cleanup |
| Arabic run, button text changed from "اطلب" to "اطلب الآن" | Flow still passes: it taps by `testID`; only user-facing messages are asserted as text |
| Typing Arabic text into a field on Android | Maestro 2.7.0 and later type Arabic with `inputText` (older versions fail with "Unicode character input is not supported"); pin the CLI version in CI, and a text field must be focused first |
| Notification permission dialog on first launch | Permission set in `launchApp`; the deny flow asserts the in-app fallback banner |
| Attacker finds the seed endpoint on the staging URL | Not mounted unless `APP_ENV=test`; without the correct `X-Test-Seed-Key` it answers `404`; the staging data is fake |
| User B opens user A's order link | "Not available" screen; the API logs a `404` |
| Slow emulator in CI: checkout takes 12 s | `extendedWaitUntil` with a 20 s timeout passes; no sleep was added |
| Data at 100×: the suite grows to 60 flows and takes 50 minutes | Smoke tag (8 flows) on pull requests, the rest sharded across devices before release; each flow under 3 minutes |
| Twice / parallel: the "place order" tap is sent twice by a slow device | Exactly one order exists (asserted through the API by the flow's run id), proving the idempotency key works |

## Example — Standard, Maestro flow and CI steps

```yaml
appId: ${APP_ID}
tags:
  - smoke
---
- launchApp:
    clearState: true
    permissions:
      notifications: deny
- runFlow:
    file: subflows/sign-in.yaml
    env:
      PHONE: ${E2E_PHONE}
      OTP: ${E2E_OTP}
- tapOn:
    id: "Home.Search"
- inputText: ${E2E_SKU}
- tapOn:
    id: "Product.AddToCart"
- tapOn:
    id: "Cart.Checkout"
- extendedWaitUntil:
    visible:
      id: "Checkout.PlaceOrder"
    timeout: 20000
- tapOn:
    id: "Checkout.PlaceOrder"
- extendedWaitUntil:
    visible:
      id: "Order.Confirmation"
    timeout: 20000
```

```bash
RUN_ID="E2E-${GITHUB_RUN_ID}-${SHARD:-0}"
SEED=$(curl -fsS -X POST "$E2E_API_URL/test/seed" -H "X-Test-Seed-Key: $E2E_SEED_KEY" -H "Content-Type: application/json" -d "{\"RunId\":\"$RUN_ID\",\"Scenario\":\"Shop\"}")
maestro test e2e/flows --include-tags smoke --format junit --output e2e-report.xml \
  --env APP_ID="$APP_ID" --env E2E_PHONE="$(echo "$SEED" | jq -r .Data.Phone)" \
  --env E2E_OTP="$(echo "$SEED" | jq -r .Data.Otp)" --env E2E_SKU="$(echo "$SEED" | jq -r .Data.Sku)"
```

The seed endpoint returns a fresh test user in the reserved test-number range, its fixed test OTP and a seeded product for this run. `E2E_SEED_KEY` and `E2E_API_URL` are CI secrets. Element ids are the `testID` props in the app. Syntax follows Maestro's documented commands (`launchApp` with `clearState` and `permissions`, `runFlow` with `env`, `extendedWaitUntil`); it was not executed in this environment, so run it once locally against your Maestro version before relying on it.

Other stacks: Detox (gray-box, waits for the JS thread to be idle) with the same seeding and `testID` rules; Flutter `integration_test` or Patrol (handles native permission dialogs).

## Verify

- [ ] `[M]` `grep -rnE "password|otp:|token" e2e/` finds only `${...}` references.
- [ ] `[M]` The seed endpoint returns `404` on staging without the key and is absent from the production build.
- [ ] `[S]` The smoke flows pass on a pull request in both Arabic and English.
- [ ] `[S]` Two pipelines run at the same time without one failing because of the other's data.
- [ ] `[A]` The release pipeline blocks the store submission when the full suite fails on the real-device run.

## Pitfalls

- **Testing a dev client build** → passes in CI, crashes in release (Hermes, minification, env) → test the `preview` build.
- **Selecting by visible text** → every copy edit or language switch breaks the suite → `testID`.
- **Shared test user across runs** → order counts and carts collide → seed per run.
- **A "skip OTP" flag compiled into the app** → a backdoor in production → a test OTP accepted only by the test backend.

## Related

`quality/testability/e2e.md` · `quality/testability/flaky-tests.md` · `quality/testability/test-data.md` · `mobile/expo-project-structure.md` · `mobile/offline-sync.md` · `mobile/push-deep-links.md` · `backend/auth/otp.md` · `devops/ci-secrets.md`
