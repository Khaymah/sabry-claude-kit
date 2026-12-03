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
