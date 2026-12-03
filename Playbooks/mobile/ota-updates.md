# Over-the-air updates (EAS Update)

- **Situation:** "fix this bug today without waiting for store review", Expo `expo-updates` and EAS Update, channels and branches, runtime versions, "the update crashed the app on open", rolling an update back, an update that needs a native module, updates applied in the middle of checkout, how fast users get a fix, CodePush replacements.
- **Skip when:** the change touches native code, permissions, the app icon or config plugins (store build: `mobile/store-release.md`); forcing users off an old binary (`mobile/force-update.md`); crash symbols for updates (`mobile/crash-reporting.md`).
- **Decision:** EAS Update with `runtimeVersion: { policy: "fingerprint" }`, so an update reaches only binaries with the same native code; one channel per build profile (`development`, `preview`, `production`); updates carry JavaScript and asset fixes and small changes in line with the reviewed app, never a new native capability or a change of the app's purpose; every production update is published from CI after running on the preview channel, starts at a 10% rollout widened while crash-free sessions hold, and is undone by republishing the previous update group; the app downloads in the background and applies on the next cold start, reloading earlier only at a safe point when a fix is marked critical. Percentages and timings are defaults when the project has none; fingerprint runtime matching and "never reload mid-payment" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Bug fixes over the air: fingerprint runtime, channels per profile, publish from CI, rollback command written down |
| Standard | Production: preview first, percentage rollouts gated on crash-free rate, background check on resume, safe-point reload for critical fixes |
| Advanced | Code signing of updates, several brands or tenants on separate channels, update-size budget in CI |

## Rules

### Minimum — always, never cut

- `runtimeVersion: { policy: "fingerprint" }`; a native change produces a new runtime, so old binaries never receive JavaScript that calls code they lack.
- Each EAS build profile sets its `channel` (`mobile/store-release.md`); production updates go only to the `production` channel, from CI, with `--environment production` (required by EAS for SDK 55+).
- Only JavaScript and assets ship over the air; native modules, permissions, icons and config plugin changes need a store build.
- Store rules still apply: an update may fix bugs and adjust existing features, but a new feature that changes what the app is for ships in a reviewed binary (behind a feature flag if needed).
- `checkAutomatically: "ON_LOAD"` with `fallbackToCacheTimeout: 0`: launch never waits for the network; a downloaded update applies on the next cold start.
- The app never calls `reloadAsync()` during checkout, payment, a dirty form or an active upload.
- Every update is tagged in crash reports (update id, channel, runtime) and its source maps are uploaded in the same CI job (`mobile/crash-reporting.md`).
- An update is a new client: the backend it calls is deployed first and stays compatible with every build and update in use (`backend/api/versioning.md`).

### Standard — adds

- Flow: publish to `preview`, test on preview builds, then `eas update --channel production --rollout-percentage 10`; widen with `eas update:edit --rollout-percentage 50` and `100` only while the update's crash-free sessions stay at or above the previous update's.
- Rollback: while a rollout is in progress, `eas update:revert-update-rollout --channel production`; after it, `eas update:republish --group <previous group id> --destination-channel production`, or `eas update:roll-back-to-embedded` when no earlier update is good; the commands and the last good group id are in the release note.
- The app also checks on resume, at most every 4 hours: `checkForUpdateAsync` then `fetchUpdateAsync`; the new code applies at the next cold start.
- A critical fix is flagged in `/app-config` (`mobile/force-update.md`); the app shows "restart to apply" and reloads on the user's tap or at the next safe point.
- `Updates.isEmergencyLaunch` (the embedded bundle was used because an update failed) is reported as an error with `emergencyLaunchReason`.
- Update size stays within the budget of `mobile/app-size-startup.md`; large assets ship with the binary.

### Advanced — adds

- Code signing (`updates.codeSigningCertificate` in the app, `--private-key-path` from a CI secret file when publishing) so the app refuses updates not signed by us; the private key never sits in the repo.
- White-label brands or tenants on their own channels; one CI job publishes the same commit per channel.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A fix also adds a native module | Fingerprint changes; the update targets the new runtime only; installed binaries stay on their last update until the store build reaches them |
| New update crashes on open for 4% of users at a 10% rollout | Rollout not widened, then reverted (`eas update:revert-update-rollout`), so the 10% get the previous update back on their next launch; `isEmergencyLaunch` events show who fell back to the embedded bundle |
| Update downloaded while the user is paying | Nothing reloads; it applies at the next cold start; the payment status flow is untouched |
| Phone offline at launch | Runs the last downloaded update immediately; checks again when online |
| A new update is published while an earlier one is still rolling out | Decide explicitly: finish or end the earlier rollout; `--force-end-active-rollout` ends it so the new update supersedes it, never two overlapping rollouts on one runtime |
| Attacker on public Wi-Fi tries to serve a modified bundle | HTTPS to the update service; with code signing, an unsigned or wrongly signed manifest is rejected and the app keeps its current code |
| Update calls `/v2/orders`, not yet deployed | Prevented by order: backend first; if it happens, the update is rolled back, not the backend forward-hacked |
| Old rows: binaries built under the `appVersion` runtime policy before the switch to fingerprint | They keep their runtime string; fixes for them are published from a maintenance branch to that runtime, or they are moved off with `MinBuild` |
| Data at 100×: 1M devices check for updates within an hour of a broadcast push | Checks hit the update service's CDN; only changed assets download (content-hashed); the JS update stays within the size budget |
| Twice / parallel: two developers publish to `production` at once | Only CI holds the production publishing token; the CI concurrency group runs one publish per channel |

## Example — Standard, Expo SDK 58 (`expo-updates`)

```ts
import * as Updates from "expo-updates"
import { useEffect, useRef } from "react"
import { AppState } from "react-native"

export const UpdatesConfig = {
  runtimeVersion: { policy: "fingerprint" as const },
  updates: { url: "https://u.expo.dev/<project-id>", checkAutomatically: "ON_LOAD" as const, fallbackToCacheTimeout: 0 },
}

export function UseUpdateChecks(IsSafePoint: () => boolean, IsCritical: () => boolean) {
  const LastCheck = useRef(0)
  useEffect(() => {
    if (Updates.isEmergencyLaunch) ReportError(new Error("OTA emergency launch"), { Reason: Updates.emergencyLaunchReason, UpdateId: Updates.updateId })
    const Check = async () => {
      if (!Updates.isEnabled || Date.now() - LastCheck.current < 4 * 3_600_000) return
      LastCheck.current = Date.now()
      try {
        const Result = await Updates.checkForUpdateAsync()
        if (!Result.isAvailable) return
        await Updates.fetchUpdateAsync()
        if (IsCritical()) ShowRestartBanner(async () => { if (IsSafePoint()) await Updates.reloadAsync() })
      } catch (E) {
        ReportError(E, { Channel: Updates.channel, Runtime: Updates.runtimeVersion })
      }
    }
    void Check()
    const Sub = AppState.addEventListener("change", (S) => { if (S === "active") void Check() })
    return () => Sub.remove()
  }, [IsSafePoint, IsCritical])
}
```

```bash
eas update --channel preview --environment preview --message "Fix Arabic total wrapping" --non-interactive
eas update --channel production --environment production --rollout-percentage 10 --message "Fix Arabic total wrapping" --non-interactive
eas update:edit <group-id> --rollout-percentage 50 --non-interactive
eas update:republish --group <previous-group-id> --destination-channel production --non-interactive
```

`UpdatesConfig` is spread into `app.config.ts` (`mobile/expo-project-structure.md`). `IsSafePoint` returns false while a checkout, payment, upload or dirty form is active; `IsCritical` reads the flag from the cached `/app-config`. `ShowRestartBanner` asks the user, and the reload runs only if the tap lands at a safe point; otherwise the update applies at the next cold start. `ReportError` is the crash tracker's capture (`mobile/crash-reporting.md`). The CI job that publishes also uploads source maps, using an `EXPO_TOKEN` from the CI secret store. Typechecked with `tsc --strict` against `expo-updates` 58.0 (`checkForUpdateAsync`, `fetchUpdateAsync`, `reloadAsync`, `isEmergencyLaunch`, `emergencyLaunchReason`, `channel`, `runtimeVersion`) and the `expo/config` types for `runtimeVersion.policy` and `updates`; the commands were checked against EAS CLI 27.11 `--help`.

Other stacks: self-hosted update server implementing the Expo Updates protocol with code signing; Flutter uses Shorebird for code push with the same staged-rollout and rollback rules.

## Verify

- [ ] `[M]` Add a native module in a branch: `npx expo-updates fingerprint:generate --platform android` (or `eas fingerprint:compare`) shows a different runtime than the store build.
- [ ] `[M]` Airplane mode at launch: the app opens without waiting.
- [ ] `[M]` The production publish runs only in CI; developer tokens cannot publish to `production`.
- [ ] `[S]` Republishing the previous group brings test devices back to it on the next launch.
- [ ] `[S]` An update fetched during checkout applies only after the app is restarted.
- [ ] `[A]` A manifest signed with a different key is rejected by a production build.

## Pitfalls

- **`appVersion` runtime policy and forgetting to bump on a native change** → JS calling missing native code, crash on open → fingerprint policy.
- **`reloadAsync()` as soon as an update downloads** → users thrown out of payment and forms → next cold start or a safe point.
- **Publishing to production from a laptop** → untested code to every user, no source maps → CI only, preview first.
- **Using OTA to ship a new feature the reviewers never saw** → store policy risk → binary release behind a flag.

## Related

`mobile/store-release.md` · `mobile/force-update.md` · `mobile/crash-reporting.md` · `mobile/app-size-startup.md` · `mobile/expo-project-structure.md` · `practices/release-rollback.md` · `backend/api/versioning.md` · `domains/saas/feature-flags.md`
