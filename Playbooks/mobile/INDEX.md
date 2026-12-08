# Mobile playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. Device tokens and sending push: `domains/messaging/push.md`. Minimum API version (`426`): `backend/api/versioning.md`.

| Situation | File |
|---|---|
| The app must work without internet and sync later; conflicts between devices | `offline-sync.md` |
| Tapping a push or link opens the right screen; deleted items; logged out or wrong account | `push-deep-links.md` |
| Force users to update; minimum app version; old builds breaking | `force-update.md` |
| Login with fingerprint or Face ID; revoke a lost phone | `biometric-login.md` |
| Sell subscriptions or credits through Apple or Google; restore; refunds | `in-app-purchases.md` |
| Track drivers or couriers in the background; battery; customer live tracking | `background-location.md` |
| Make the mobile app usable with TalkBack/VoiceOver, large fonts and reduce motion; labels, tap targets, announced errors | `accessibility-mobile.md` |
| Track what users do in the mobile app: events, screen views, offline queue, consent, ATT and store privacy forms | `analytics-mobile.md` |
| How the app calls the API: timeouts, auth refresh, duplicate orders after a timeout, error codes, 426/503 | `api-client-mobile.md` |
| The app is too big or slow to open: size budget from release artifacts, fonts and assets, what may run before the first screen | `app-size-startup.md` |
| Run sync or uploads while the app is closed; background job never runs on iPhone or Xiaomi; ran twice or after logout | `background-tasks.md` |
| Print receipts or kitchen tickets from a phone or tablet to a Bluetooth thermal printer; iPhone support, pairing, duplicates, paper out | `bluetooth-printers.md` |
| Scanning barcodes or QR codes with the phone camera: counted twice, strange QR links, dark storeroom, handheld scanners | `camera-barcode-scan.md` |
| The mobile app crashes or freezes and we can't see why; Sentry or Crashlytics setup, unreadable traces, crashes after an OTA update | `crash-reporting.md` |
| Block or step up rooted, emulated or patched clients on high-value actions; Play Integrity and App Attest verified on the server | `device-integrity-root.md` |
| The app our drivers use: job list, status buttons offline, proof, cash, navigation handoff, customer data privacy | `driver-app.md` |
| Starting an Expo app: folders, app.config, dev/preview/production builds side by side, no secrets in EXPO_PUBLIC | `expo-project-structure.md` |
| Uploading photos or documents from the app: big iPhone photos, GPS in EXIF, background upload, app killed mid-upload | `file-upload-mobile.md` |
| Structure a Flutter app: feature folders, Riverpod or Bloc, go_router, dio auth refresh, secure tokens, flavors without secrets | `flutter-architecture.md` |
| A form in the app: keyboard hiding fields or Save, Next between fields, Arabic digits, double submit, server errors | `forms-keyboard.md` |
| Card payment through the gateway page inside the app: 3-D Secure, closing after OTP, return URL, paid but shown failed | `gateway-payments-webview.md` |
| Support Huawei phones without Google services: HMS Push Kit, maps, sign-in and integrity fallbacks, AppGallery links | `huawei-no-gms.md` |
| Showing and caching images in the app: old photo after change, expiring signed URLs, private images after logout | `image-caching.md` |
| Kiosks and shared tablets: device enrolment instead of staff login, lock-down, idle reset, staff PIN, revoking a stolen tablet | `kiosk-tablets.md` |
| Long lists in the app: FlashList, wrong row state after scrolling, duplicates, pull-to-refresh, search typing | `list-performance.md` |
| On-device reminders for appointments, deliveries or habits: cancelled items still reminding, wrong time after travel, logout cleanup | `local-notifications.md` |
| A map in the app: pick delivery location, branches near me, blank map in store build, navigation to customer, key costs | `maps-mobile.md` |
| End-to-end tests for the mobile app with Maestro or Detox: money journeys, seeded data, Arabic and English, CI and release devices | `mobile-e2e-tests.md` |
| Screens, tabs and login gate in the app; Back after logout; route params; leaving a half-filled form | `navigation.md` |
| First-run intro slides, required setup steps (terms, phone, branch) enforced by the server, permissions asked in context | `onboarding-screens.md` |
| Shipping a JS fix without store review: EAS Update channels, runtime versions, rollout and rollback of an update | `ota-updates.md` |
| The code entry screen: SMS autofill on iOS and Android, app hash, pasting the code, Arabic digits, resend timer | `otp-autofill.md` |
| Camera, location, photos or notification permission: denied forever, settings, store rejection for purpose text, extra permissions | `permission-prompts.md` |
| The app on 3G, tunnels and café Wi-Fi: honest offline/slow states, keep input, cancel stale requests, small payloads, jittered reconnect | `poor-network-handling.md` |
| Arabic RTL in the React Native app: layout not flipping, language switch, numbers and phone codes scrambled, plurals, push language | `rtl-localisation-mobile.md` |
| Releasing the app to Google Play and the App Store: build numbers, signing keys, review rejection, staged rollout | `store-release.md` |
| Where the app keeps the login, refresh tokens, random logouts, logout on a shared phone, reinstall | `token-storage-auth.md` |
