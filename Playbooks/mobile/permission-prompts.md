# Permission prompts on mobile

- **Situation:** camera, photos, location, notifications, contacts or microphone permission in a React Native / Expo app: "the user denied once and now the button does nothing", the store rejected the build for a vague purpose string, the Android build asks for microphone although the app never records, purpose strings shown in English to Arabic users, the user enabled the permission in Settings but the app still says denied, a permission that silently disappeared after months.
- **Skip when:** when in the user journey to ask (intro slides, setup steps): `mobile/onboarding-screens.md`; background location's two-step flow: `mobile/background-location.md`; push token registration: `domains/messaging/push.md`. This file covers the permission mechanics and the config.
- **Decision:** each permission has one hook that reads the current status, explains in one line, requests the OS prompt only from a user action at the moment of use, and when the OS will not ask again (`canAskAgain: false`) sends the user to `Linking.openSettings()`; status is re-read when the app returns to the foreground; the app declares only the permissions it uses (library extras blocked in config) with specific, Arabic-localised purpose strings. A granted permission proves nothing to the server: anything that matters (location for attendance, photos as proof) is validated server-side. Wording and the blocked list are defaults when the project has none; the "server never trusts permission state" rule is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any app using a device permission: ask at use, handle denial, settings route, only declared permissions |
| Standard | Production: localised purpose strings, re-check on resume, blocked library permissions, prompt analytics |
| Advanced | Regulated data or many permissions: per-permission privacy copy reviewed with the owner, store declarations kept in the repo |

## Rules

### Minimum — always, never cut

- Request a permission only from a tap on the feature that needs it, never at launch or in a loop; a denial leaves the rest of the app working.
- Before the OS prompt, one short line says why (the OS prompt can be shown only once or twice per install).
- Status `denied` with `canAskAgain: false` turns the button into "open settings" (`Linking.openSettings()`); the app never re-requests in a loop.
- Use APIs that need no permission when they exist: the system photo picker needs none on Android 13+ and iOS 14+ (`mobile/file-upload-mobile.md`); OTP autofill needs no SMS permission (`mobile/otp-autofill.md`).
- Declare only what the app uses: plugin options turn off unused purpose strings (`microphonePermission: false`, `recordAudioAndroid: false` for a scan-only camera) and `android.blockedPermissions` removes what libraries add (`RECORD_AUDIO`, `READ_SMS`, `READ_MEDIA_IMAGES` when the picker is used).
- The server never trusts the client's permission state or the data it produced: mocked locations, gallery photos sent as "camera" proof and forged timestamps are checked server-side (`mobile/device-integrity-root.md`, `domains/hr/attendance-shifts.md`).

### Standard — adds

- Purpose strings are specific ("to scan product barcodes", not "camera access") and localised: Arabic through `locales.ar` with the iOS keys (`NSCameraUsageDescription`, `NSLocationWhenInUseUsageDescription`, `NSPhotoLibraryUsageDescription`).
- Status is re-read when `AppState` turns `active`, so a permission granted in Settings works without restarting the app.
- Location: "while using" by default; reduced accuracy (iOS) or coarse (Android) is handled as a valid state with a lower-precision UI, never treated as denied.
- Android 13+ notifications need the runtime `POST_NOTIFICATIONS` prompt (through `expo-notifications`), asked when the user turns on a notification feature (`mobile/local-notifications.md`).
- One analytics event per prompt outcome (`PermissionPrompted`, `Granted`, `Denied`, `Blocked`), without personal data (`mobile/analytics-mobile.md`).
- Store declarations (Play Data safety, App Store privacy labels, Play's photo and video permission form) match the declared permissions (`mobile/store-release.md`).

### Advanced — adds

- A permissions table in the repo (permission, feature, purpose string per language, declared in stores) reviewed at each release; a new permission needs the owner's approval.
- Health, contacts or always-on location: privacy copy reviewed with the owner's lawyer; data minimised and deletable (`security/privacy-law-egypt.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Android user denied the camera twice | `canAskAgain: false`; the scan button reads "allow camera in settings" and opens the app's settings page |
| User grants the permission in Settings and switches back | Status re-read on `active`; the feature works at once |
| iOS user picks "Allow Once" for location | Works for this session; at the next use the status is read again and the one-line reason is shown before asking |
| Android auto-resets permissions of an app unused for months | Next use reads the status, finds it reset, and asks again from the user's tap |
| A new library adds `RECORD_AUDIO` to the manifest | `blockedPermissions` strips it; the release check of the merged manifest fails if a new permission appears |
| Purpose strings shown in English on an Arabic iPhone | `locales.ar` provides them; checked on a device set to Arabic before release |
| iOS precise location off | Approximate fix accepted; the pin picker asks for a manual pin (`mobile/maps-mobile.md`) |
| Attacker grants location and feeds a mock location to clock in from home | The server validates the point, its accuracy and the device's integrity verdict; the client's "granted" means nothing |
| Old rows: users who denied at launch in an older build that asked for everything at start | `canAskAgain` is often false for them; the settings route is the only path; no repeated prompts |
| Data at 100×: a screen lists 200 items, each with a "scan" button | Status is read once per screen focus and on resume, held in one hook, never per row or per render |
| Twice / parallel: user taps "use my location" twice quickly | One request promise shared by both taps; one OS prompt |

## Example — Standard, Expo SDK 58

```tsx
import { useCallback, useEffect, useRef, useState } from "react"
import { AppState, Linking } from "react-native"
import type { PermissionResponse } from "expo"
import * as Location from "expo-location"
import { Camera } from "expo-camera"

type TPermission = { Get: () => Promise<PermissionResponse>; Request: () => Promise<PermissionResponse>; Name: string }

export const CAMERA: TPermission = { Get: Camera.getCameraPermissionsAsync, Request: Camera.requestCameraPermissionsAsync, Name: "Camera" }
export const LOCATION: TPermission = { Get: Location.getForegroundPermissionsAsync, Request: Location.requestForegroundPermissionsAsync, Name: "Location" }

export function UsePermission(P: TPermission) {
  const [Status, SetStatus] = useState<PermissionResponse | null>(null)
  const Pending = useRef<Promise<PermissionResponse> | null>(null)

  useEffect(() => {
    void P.Get().then(SetStatus)
    const Sub = AppState.addEventListener("change", (S) => { if (S === "active") void P.Get().then(SetStatus) })
    return () => Sub.remove()
  }, [P])

  const Ask = useCallback(async () => {
    const Current = await P.Get()
    if (Current.granted) {
      SetStatus(Current)
      return true
    }
    if (!Current.canAskAgain) {
      Track("PermissionBlocked", { Name: P.Name })
      await Linking.openSettings()
      return false
    }
    Pending.current ??= P.Request().finally(() => { Pending.current = null })
    const Result = await Pending.current
    SetStatus(Result)
    Track(Result.granted ? "PermissionGranted" : "PermissionDenied", { Name: P.Name })
    return Result.granted
  }, [P])

  return { Granted: Status?.granted ?? false, Blocked: Status ? !Status.granted && !Status.canAskAgain : false, Ask }
}
```

Config, in `app.config.ts` (`mobile/expo-project-structure.md`):

```ts
import type { ExpoConfig } from "expo/config"

export const PermissionConfig: Partial<ExpoConfig> = {
  locales: { ar: "./locales/ar.json", en: "./locales/en.json" },
  android: { blockedPermissions: ["android.permission.RECORD_AUDIO", "android.permission.READ_SMS", "android.permission.READ_MEDIA_IMAGES"] },
  plugins: [
    ["expo-camera", { cameraPermission: "Allow $(PRODUCT_NAME) to use the camera to scan product barcodes.", microphonePermission: false, recordAudioAndroid: false }],
    ["expo-location", { locationWhenInUsePermission: "Allow $(PRODUCT_NAME) to use your location to set the delivery address." }],
    ["expo-image-picker", { photosPermission: false, cameraPermission: "Allow $(PRODUCT_NAME) to take photos of deliveries." }],
  ],
}
```

`locales/ar.json` holds `{ "ios": { "NSCameraUsageDescription": "…", "NSLocationWhenInUseUsageDescription": "…" } }` with the Arabic text; the English strings in the plugins are the base language. The screen shows the one-line reason, then calls `Ask()` from the button's `onPress`. `Track` is the analytics function of `mobile/analytics-mobile.md`. Typechecked with `tsc --strict` against Expo SDK 58 (`PermissionResponse` with `canAskAgain`, `Camera.getCameraPermissionsAsync`, `Location.requestForegroundPermissionsAsync`); the plugin option names were read from the `expo-camera`, `expo-location` and `expo-image-picker` 58 config plugin types.

Other stacks: Flutter `permission_handler` (`isPermanentlyDenied` → `openAppSettings()`), with the same rules.

## Verify

- [ ] `[M]` Fresh install: no permission prompt before the user taps a feature that needs one.
- [ ] `[M]` Deny twice on Android: the button opens Settings; granting there and returning enables the feature.
- [ ] `[M]` The merged Android manifest of the release build lists only the permissions in the repo's table.
- [ ] `[S]` iPhone set to Arabic shows Arabic purpose strings in every OS prompt.
- [ ] `[S]` Prompt outcome events arrive with the permission name and no personal data.
- [ ] `[A]` The store privacy declarations match the permissions table for this release.

## Pitfalls

- **Asking for everything on the first screen** → most users deny, and the OS will not ask again → ask at use.
- **Requesting again after a permanent denial** → nothing happens and the button looks broken → open Settings.
- **Library-added permissions left in the manifest** → store rejection or a scary install prompt → block them.
- **Trusting "location granted" as proof of presence** → attendance fraud with mock GPS → server-side validation.

## Related

`mobile/onboarding-screens.md` · `mobile/background-location.md` · `mobile/camera-barcode-scan.md` · `mobile/file-upload-mobile.md` · `mobile/maps-mobile.md` · `mobile/local-notifications.md` · `mobile/store-release.md` · `mobile/device-integrity-root.md` · `security/privacy-law-egypt.md`
