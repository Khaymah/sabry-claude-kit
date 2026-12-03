# Token storage and session in the mobile app

- **Situation:** where the app keeps the login after sign-in, "stay logged in", refresh tokens in React Native / Expo, AsyncStorage vs SecureStore, "the user is logged out randomly", "five requests failed with 401 at once", logout on a shared phone, reinstalling the app, moving to a new phone, a stolen or rooted phone.
- **Skip when:** auth is a managed SDK (Firebase Auth, Clerk, Auth0) that stores its own tokens: use its storage and apply only the logout cleanup and logging rules. Fingerprint or Face ID sign-in: `mobile/biometric-login.md` builds on this file.
- **Decision:** the short-lived access token lives only in memory; the rotating refresh token from `backend/auth/sessions.md` lives only in `expo-secure-store` (Keychain / Keystore) with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`; one single-flight refresh serves every caller; only a `401` from the refresh endpoint ends the session (a network error never does); sign-out revokes on the server, deletes the secure item and wipes every per-user cache. The server re-validates the token, user, tenant and device on every request; nothing the app stores grants access by itself. Lifetimes and endpoint names follow the project's existing auth; the storage and cleanup rules are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any app with sign-in: secure store, memory access token, single-flight refresh, full sign-out cleanup |
| Standard | Production: rotation with reuse detection, device list and remote revoke, fresh-install wipe, pending revoke when offline |
| Advanced | Payments, wallets, health data: biometric-bound keys (`mobile/biometric-login.md`), attestation on new-device sign-in, short refresh idle timeout |

## Rules

### Minimum — always, never cut

- Refresh token only in `expo-secure-store`; never in AsyncStorage, MMKV, SQLite, Redux persist, the query cache, a file, or a URL.
- Access token only in a module variable; it is lost on restart and recreated by a refresh.
- Tokens, OTPs and passwords never appear in logs, crash reports, analytics events or error messages (`mobile/crash-reporting.md`).
- One refresh at a time: concurrent callers await the same promise; each failed request is retried once after it.
- Only `401` (or the project's "session invalid" code) from the refresh endpoint signs the user out; timeouts, offline and `5xx` keep the session and show an offline or retry state.
- Sign-out: call the revoke endpoint, delete the secure item, clear the in-memory token, the query cache, the persisted cache and the local database of that user (`quality/performance/mobile-app-performance.md`).
- The server checks every request: token signature and expiry, user active, membership in the tenant, device not revoked (`backend/auth/sessions.md`).

### Standard — adds

- Each refresh returns a new refresh token; the app saves it to the secure store before using the new access token. Server reuse detection and the 20-second grace window come from `backend/auth/sessions.md`.
- First launch after install deletes leftover secure items (iOS keeps Keychain items after uninstall); the marker is a file in the app's document directory, which uninstall removes.
- `THIS_DEVICE_ONLY` accessibility, plus the `expo-secure-store` config plugin's Android backup rules (on by default), so tokens never travel to another phone in a backup.
- Refresh is lazy: when the access token expires within 60 seconds or a request gets `401`; no timer refreshing in the background.
- Sign-out while offline: local data is wiped at once and the refresh token moves to a `PendingRevoke` secure item that is sent on the next launch with network.
- Device list in settings (name, last used) with "sign out this device" and "sign out all", backed by the refresh-token rows.

### Advanced — adds

- New-device sign-in and high-value actions carry a server-verified App Attest (iOS) or Play Integrity (Android) verdict through the per-action policy of `mobile/device-integrity-root.md`; a failed verdict leads to step-up or sign-in, never a silent pass.
- Refresh tokens expire after 7 days idle for money apps (default; the owner's policy wins).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Five queries get `401` at the same moment | One refresh call; all five retried once with the new token |
| No network when the access token expires | Session kept; cached screens with an offline banner; refresh retried when the network returns |
| App killed after the server rotated the token but before the new one was saved | Next launch sends the old token: inside the 20 s grace window it gets the same new pair; later, reuse detection revokes the chain and the user signs in again |
| App uninstalled and reinstalled on iOS | No install marker → leftover Keychain items deleted → login screen |
| Backup restored to a new phone | Token not migrated (`THIS_DEVICE_ONLY`, Android backup rules) → login on the new phone; the old device row stays until revoked or idle-expired |
| Password changed or account disabled on the web | Every refresh row revoked; the next refresh gets `401` → full sign-out cleanup |
| Attacker copies the refresh token from a rooted phone and uses it elsewhere | First use rotates it; when the real app refreshes, reuse is detected, the chain is revoked and both are signed out; event logged for the user's device list |
| Background task needs a token before the phone was unlocked after a reboot | Secure store read fails; the task skips quietly and runs next time |
| Shared phone: user A signs out (even while a refresh is in flight), user B signs in | Sign-out waits for the refresh, then A's token, caches and local database are gone before B's first request; B never sees A's data |
| Old rows: app versions that kept the token in AsyncStorage | On first launch of the new build: move it to the secure store, delete the AsyncStorage key, then refresh (which rotates it) |
| Data at 100×: 1M active devices, access token 15 min | About 1,100 refreshes/s at peak; each is one lookup on the unique `TokenHash` index, one insert and one conditional update; the app never refreshes while idle in the background |
| Twice / parallel: a background task and the foreground app refresh at the same moment | Single-flight inside one JS runtime; across runtimes the server's grace window returns the same pair, so neither is signed out |

## Example — Standard, Expo SDK 58 (`expo-secure-store`, `expo-file-system`)

```ts
import * as SecureStore from "expo-secure-store"
import { File, Paths } from "expo-file-system"
import { z } from "zod"

const REFRESH_KEY = "RefreshToken"
const PENDING_REVOKE_KEY = "PendingRevoke"
const OPTS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }
const RefreshResponse = z.object({ AccessToken: z.string().min(20), RefreshToken: z.string().min(20), ExpiresInSeconds: z.number().int().positive() })

let Access: { Value: string; ExpiresAt: number } | null = null
let Refreshing: Promise<string | null> | null = null

export async function WipeIfFreshInstall() {
  const Marker = new File(Paths.document, "install-marker")
  if (Marker.exists) return
  await Promise.all([REFRESH_KEY, PENDING_REVOKE_KEY].map((K) => SecureStore.deleteItemAsync(K, OPTS)))
  Marker.create()
}

export async function GetAccessToken() {
  if (Access && Access.ExpiresAt - Date.now() > 60_000) return Access.Value
  return RefreshOnce()
}

export function RefreshOnce() {
  Refreshing ??= DoRefresh().finally(() => { Refreshing = null })
  return Refreshing
}

async function DoRefresh(): Promise<string | null> {
  const Stored = await SecureStore.getItemAsync(REFRESH_KEY, OPTS)
  if (!Stored) return null
  const Res = await fetch(`${Config.ApiUrl}/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Device-Id": await GetDeviceId() },
    body: JSON.stringify({ RefreshToken: Stored }),
    signal: TimeoutSignal(10_000),
  })
  if (Res.status === 401) {
    await ClearLocalSession()
    return null
  }
  if (!Res.ok) throw new ApiError(Res.status, "REFRESH_FAILED")
  const Body = RefreshResponse.parse(await Res.json())
  await SecureStore.setItemAsync(REFRESH_KEY, Body.RefreshToken, OPTS)
  Access = { Value: Body.AccessToken, ExpiresAt: Date.now() + Body.ExpiresInSeconds * 1000 }
  return Body.AccessToken
}

export async function SignOut() {
  await Refreshing?.catch(() => null)
  const Stored = await SecureStore.getItemAsync(REFRESH_KEY, OPTS)
  await ClearLocalSession()
  if (!Stored) return
  const Revoked = await fetch(`${Config.ApiUrl}/auth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ RefreshToken: Stored }),
    signal: TimeoutSignal(5_000),
  }).then((R) => R.ok || R.status === 401, () => false)
  if (!Revoked) await SecureStore.setItemAsync(PENDING_REVOKE_KEY, Stored, OPTS)
}

async function ClearLocalSession() {
  Access = null
  await SecureStore.deleteItemAsync(REFRESH_KEY, OPTS)
  await WipeUserData()
  SessionEvents.Emit("SignedOut")
}

function TimeoutSignal(Ms: number) {
  const C = new AbortController()
  setTimeout(() => C.abort(), Ms)
  return C.signal
}
```

A network failure in `DoRefresh` rejects (fetch throws) and the session survives; only `401` calls `ClearLocalSession`. `SignOut` waits for an in-flight refresh first, so a rotation finishing late cannot write a new token after the wipe. `WipeUserData` clears the query cache, its persister and the user's local database. `SessionEvents` flips the navigation guard (`mobile/navigation.md`). The pending revoke is sent and deleted on the next launch with network. Typechecked with `tsc --strict` against `expo-secure-store` 58.0 (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`) and the `expo-file-system` 58 `File`/`Paths` API; `Config`, `GetDeviceId`, `ApiError`, `WipeUserData` and `SessionEvents` are the app's own modules.

Other stacks: Flutter `flutter_secure_storage` with `KeychainAccessibility.first_unlock_this_device` and Android encrypted storage; bare React Native `react-native-keychain`.

## Verify

- [ ] `[M]` `grep -rn "AsyncStorage.setItem\|MMKV" src/ | grep -i token` finds nothing.
- [ ] `[M]` Airplane mode for 20 minutes, then back online: still signed in.
- [ ] `[M]` Sign out then sign in as another user: no previous data on any screen; the old refresh token gets `401`.
- [ ] `[S]` Fire 10 requests with an expired access token: the server log shows one refresh.
- [ ] `[S]` Reinstall on an iOS device: the login screen appears.
- [ ] `[A]` A new-device sign-in without a valid attestation verdict gets step-up, never a session.

## Pitfalls

- **Logging out on any refresh error** → users lose their session in every tunnel → only `401` ends it.
- **Each request refreshing on its own** → rotation reuse detection signs the user out → single-flight.
- **Token in AsyncStorage "because SecureStore is slow"** → readable from backups and rooted phones → secure store, read once into memory.
- **Wiping the token but not the caches** → next user sees the previous user's orders → wipe all per-user stores.

## Related

`backend/auth/sessions.md` · `mobile/biometric-login.md` · `mobile/api-client-mobile.md` · `mobile/navigation.md` · `security/session-hijack-fixation.md` · `backend/auth/trusted-devices.md` · `quality/performance/mobile-app-performance.md`
