# Releasing the app to Google Play and the App Store

- **Situation:** publishing a React Native / Expo app, EAS Build and Submit, version and build numbers, signing keys, TestFlight and Play internal testing, staged rollout, "Apple rejected the build", the demo account for review, "the new version crashes, go back", privacy forms, account deletion requirement, a release that needs a backend change.
- **Skip when:** shipping a JavaScript-only fix to installed builds (`mobile/ota-updates.md`); forcing users off old builds (`mobile/force-update.md`); the server release process (`practices/release-rollback.md`). Huawei AppGallery specifics: `mobile/huawei-no-gms.md`.
- **Decision:** every store build is made by EAS Build in CI from a tagged commit, with the marketing version in `app.config.ts` and integer build numbers kept remotely by EAS (`appVersionSource: "remote"`, `autoIncrement`); signing credentials live only in EAS (Play App Signing on, the upload key backed up in the owner's password manager), never in git; each build goes to internal testing / TestFlight first, then to production through a staged rollout (Play) or phased release (iOS) that is widened only while crash-free sessions hold, and halted, not rolled back, when they drop: a store cannot return to an older binary, so a fix ships as a higher build. Percentages and thresholds are defaults when the project has none; credentials out of git and the backend-first order are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | First releases: EAS Build and Submit, remote build numbers, credentials in EAS, internal track and TestFlight before production |
| Standard | Production app: staged rollout gated on crash-free rate, review notes with a demo tenant, privacy forms kept in the repo, release checklist |
| Advanced | Several apps or brands, AppGallery, scheduled releases, automated store metadata and screenshots per language |

## Rules

### Minimum — always, never cut

- Builds come from CI (`eas build --profile production --non-interactive`) on a tagged commit; never from a laptop.
- `version` (`2.4.0`, what users see) changes per release in `app.config.ts`; build numbers (`versionCode`, `buildNumber`) come from EAS remote auto-increment, so two branches can never produce the same number.
- Keystores, `.p8` keys, Play service-account JSON and the App Store Connect API key are stored in EAS credentials or CI secrets (`EXPO_TOKEN` in the CI secret store, `devops/ci-secrets.md`); none in git, build logs or the app bundle.
- Play App Signing is on; the upload key is backed up outside CI so a lost key can be reset through Play Console.
- Every build goes to internal testing (Play) and TestFlight first and passes the release checklist before production.
- A release that needs a backend change ships the backend first, compatible with the builds still in use (`backend/api/versioning.md`); the app never assumes the server is newer than it.
- Apps that let users create an account offer account deletion inside the app (`backend/auth/account-deletion.md`); both stores check it.

### Standard — adds

- Android production uses a staged rollout (`releaseStatus: "inProgress"`, `rollout: 0.1`), widened to 50% and 100% only while crash-free sessions for the new build stay at or above the previous build's (`mobile/crash-reporting.md`); iOS uses phased release with the same gate.
- A regression halts the rollout (Play `halted`, iOS pause) and a fixed build with a higher number follows; `MinBuild` is raised only after a build reaches 100% (`mobile/force-update.md`).
- Review notes carry a demo account on a demo tenant with fake data, reset nightly; its password comes from the owner's password manager at submission time and is rotated after review, never committed.
- Store forms (Play Data safety, App Store privacy labels, permission declarations) live as a file in the repo and are updated in the same pull request as the feature that changes them (`mobile/permission-prompts.md`).
- Release checklist: upgrade tested from the two previous store builds with real local data (offline queue, drafts), Arabic and English store notes, purpose strings checked in Arabic, crash symbols uploaded, backend already live, rollback plan for the backend part.
- Target SDK and toolchain requirements of each store change yearly; staying within the two latest Expo SDKs keeps the defaults current. Confirm the current deadlines in Play Console and App Store Connect news before planning a release.

### Advanced — adds

- Store listings, screenshots and release notes per language generated and uploaded from the repo (fastlane `deliver` / `supply` or the store APIs).
- White-label brands each have their own store app and EAS profile; one release pipeline loops over brands (`mobile/expo-project-structure.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two branches both produce build 57 | Impossible: EAS assigns the next number remotely; the second build gets 58 |
| Crash-free sessions drop from 99.6% to 97% at a 10% rollout | Rollout halted the same day; fix in build N+1; users on build N updated by the next rollout or by `MinBuild` once N+1 is at 100% |
| Apple rejects: "unable to sign in to review" | Demo account on the demo tenant in the review notes; resubmitted without a new build |
| Apple or Google rejects: account deletion missing | In-app deletion request flow added (with the server-side retention rules), new build |
| Upload keystore deleted from a laptop | Nothing lost: credentials live in EAS and the backed-up upload key; if both are gone, Play Console's upload key reset |
| Attacker finds a Play service-account JSON in an old CI log | Key revoked in Google Cloud at once, CI log masking fixed, a new key stored as a secret; the service account has release permissions for this app only |
| New build migrates the local database | Upgrade from the previous two store builds tested with a populated offline queue; nothing pending is lost |
| Old rows: users on builds from two years ago | They keep working inside the compatibility window, then get `426` and the update screen (`mobile/force-update.md`) |
| Data at 100×: 1M users on the app | The staged rollout limits a bad build to 10% of users for the first days; crash-free rate is read per build before each widening |
| Twice / parallel: CI starts two production submits for the same build | The CI concurrency group allows one per platform; the store rejects an already-used build number for the second |

## Example — Standard, `eas.json` (EAS CLI 27)

```json
{
  "cli": { "version": ">= 27.0.0", "appVersionSource": "remote" },
  "build": {
    "development": { "developmentClient": true, "distribution": "internal", "environment": "development", "channel": "development", "env": { "APP_VARIANT": "development" } },
    "preview": { "distribution": "internal", "environment": "preview", "channel": "preview", "env": { "APP_VARIANT": "preview" } },
    "production": { "environment": "production", "channel": "production", "autoIncrement": true, "env": { "APP_VARIANT": "production" } }
  },
  "submit": {
    "production": {
      "android": { "track": "production", "releaseStatus": "inProgress", "rollout": 0.1 },
      "ios": { "ascAppId": "1234567890" }
    }
  }
}
```

```bash
eas env:set production --name GOOGLE_MAPS_ANDROID_KEY --value "$MAPS_KEY_FROM_SECRET_STORE" --visibility sensitive
eas build --profile production --platform all --non-interactive --auto-submit
```

The Play service account and App Store Connect API key are uploaded once with `eas credentials` and stay on EAS, so the submit profile names no key file. `APP_VARIANT` selects the bundle id and name in `app.config.ts` (`mobile/expo-project-structure.md`); `channel` ties each build to its OTA channel (`mobile/ota-updates.md`). Widening the rollout and halting it are done in Play Console (or the Play Developer API) after reading the crash-free rate. The `eas.json` above was validated against the `@expo/eas-json` schema shipped with EAS CLI 27.11 (build profiles, `appVersionSource`, submit `releaseStatus` with a required `rollout` between 0 and 1), and both commands against that CLI's `--help`.

Other stacks: Flutter with fastlane (`supply` with `rollout`, `pilot` for TestFlight) and `--build-number` from the CI run number; the same gates.

## Verify

- [ ] `[M]` `git log -p | grep -iE "keystore|BEGIN PRIVATE KEY|service_account"` finds nothing.
- [ ] `[M]` The production build in Play internal testing and TestFlight installs over the previous store build without losing local data.
- [ ] `[M]` The app offers account deletion from its settings.
- [ ] `[S]` The rollout was widened only after reading the build's crash-free rate (recorded in the release note).
- [ ] `[S]` The Data safety / privacy file in the repo matches the permissions and SDKs of this build.
- [ ] `[A]` Store screenshots and notes for Arabic and English were uploaded from the repo.

## Pitfalls

- **Building on a laptop with a local keystore** → lost key, unreproducible builds → CI plus EAS credentials.
- **100% release on day one** → every user gets the crash → staged rollout gated on crash-free rate.
- **Raising `MinBuild` at release time** → users outside the rollout are told to update to a build they cannot get → raise after 100%.
- **App released before its backend** → new screens call endpoints that do not exist → backend first, compatible both ways.

## Related

`mobile/ota-updates.md` · `mobile/force-update.md` · `mobile/crash-reporting.md` · `mobile/expo-project-structure.md` · `mobile/permission-prompts.md` · `practices/release-rollback.md` · `devops/ci-secrets.md` · `backend/auth/account-deletion.md`
