# Huawei phones without Google services

- **Situation:** "notifications don't arrive on Huawei", the map is blank on a Huawei phone, Google sign-in button does nothing, the app is not on Google Play for those users, publishing on AppGallery, Play Integrity or Play Billing missing, Huawei Mobile Services (HMS) Push Kit, a meaningful share of the client's Android users on Huawei (common in Egypt and the Gulf).
- **Skip when:** the owner decides Huawei devices without Google Mobile Services (GMS) are out of scope; say it in the store listing and the report. Older Huawei models with Google Play are ordinary Android phones.
- **Decision:** one Android codebase that detects at runtime whether GMS or HMS is present and picks the provider per capability (push, maps, location, integrity, sign-in, purchases), never assuming GMS; the server stores a `Provider` with each push token and sends through FCM or HMS Push Kit accordingly; every GMS-only feature has a fallback that keeps the core journey working (OTP sign-in, a non-Google map, platform location, step-up instead of Play Integrity); the app ships to AppGallery with its own store link and minimum build. Which features get an HMS equivalent and which only a fallback is the owner's choice; the core journey working without GMS is the default.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Some Huawei users: nothing crashes or blanks without GMS, OTP sign-in, AppGallery listing or APK link, update link per store |
| Standard | Huawei is a real share of users: HMS Push Kit, `Provider` on tokens, a map that works without GMS, tested on a real Huawei device per release |
| Advanced | Large Huawei base: HMS Location / Map Kit, Huawei IAP for digital goods, HMS-specific analytics and integrity, separate staged rollout on AppGallery |

## Rules

### Minimum — always, never cut

- Detect capabilities at start (`DeviceInfo.hasGms()` / `hasHms()` or the native availability checks) and keep the result in app state; never call a Google Play services API on a device without it (crashes or silent no-ops).
- Sign-in never depends on Google alone: phone OTP or email is always available (`backend/auth/otp.md`); the Google button is hidden when GMS is missing.
- Maps: `react-native-maps` with the Google provider is blank without GMS; use a provider that works without it (MapLibre with an OSM-based tile service, Huawei Map Kit, or a static map image plus "open in maps") for the screens that need a map (`mobile/maps-mobile.md` for the rest of the map rules).
- The update screen and store links follow the install's store: the AppGallery build sends `X-App-Store: AppGallery` next to `X-App-Build`, and `GET /app-config` returns the AppGallery link and its own minimum (`App.MinBuild.AndroidAppGallery`, in the same gate as `mobile/force-update.md`).
- Anything the server enforces (auth, tenant, amounts) is unchanged; a Huawei device gets no weaker checks, only different providers. Play Integrity "unavailable" maps to step-up, never Deny (`mobile/device-integrity-root.md`).
- HMS app secrets (Push Kit client secret, AppGallery Connect credentials) live on the server or in CI secrets; `agconnect-services.json` holds only public ids and is treated like `google-services.json`.

### Standard — adds

- Push: HMS Push Kit on devices without GMS. The app registers its token with `Provider: "Hms"` (the `DeviceTokens` table of `domains/messaging/push.md` gains a `Provider` column, `Fcm` default for old rows); the sender groups a user's devices by provider and calls FCM or Push Kit, deleting tokens Push Kit reports invalid.
- Notification taps carry the same `Link` path and go through `mobile/push-deep-links.md`; payloads hold ids only.
- Location: on devices without GMS, use the platform location provider (or HMS Location Kit); test background tracking on a real Huawei phone, whose battery manager also stops background work (`mobile/background-location.md`).
- Expo: HMS needs native modules (Huawei's React Native plugins or a small Expo module) added through a config plugin in a development build; Expo Go cannot test it. Check the plugins' maintenance status before adopting.
- Release checklist: one real Huawei device without GMS runs sign-in, push tap, map screen and checkout before each AppGallery release (`mobile/mobile-e2e-tests.md`).
- Crash reporting with Sentry works without GMS (`mobile/crash-reporting.md`); Firebase-only tools are checked one by one.

### Advanced — adds

- Digital goods bought in the app use Huawei IAP on AppGallery builds where the store requires it, verified on the server like other store receipts (`mobile/in-app-purchases.md`).
- HMS Safety Detect or other integrity signals feed the same policy table as Play Integrity, never a separate weaker path.
- AppGallery staged rollout with its own crash-free gate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Huawei P40 (no GMS) installs the APK from our site | App starts; Google features hidden; OTP sign-in; map screen uses the non-Google provider |
| Push sent to a user with one Pixel and one Huawei | Two sends: FCM for the Pixel, Push Kit for the Huawei; one notification each, deduped per device |
| Push Kit reports a token invalid (app uninstalled) | Token row deleted, scoped by tenant, as for FCM's `UNREGISTERED` |
| Push Kit OAuth token expired during a fan-out | The first `401` clears the cached token; one refresh shared by all senders (single-flight); sends retried once; no per-message token request |
| Old rows: device tokens registered before `Provider` existed | Treated as `Fcm`; a Huawei app on its next start re-registers with `Hms`, replacing the row by token |
| Huawei user taps "update" | Opens the AppGallery page, never a dead Play link |
| Attacker registers a token with `Provider: "Hms"` for another user's id | User and tenant come from the session; the body only carries `Token` (1–4096 chars) and `Provider` from the allow-list, else `400 VALIDATION_FAILED` |
| Attacker on a no-GMS device tries to skip Play Integrity on a withdrawal | Attestation unavailable → OTP step-up; amounts and limits checked by the server as usual |
| Data at 100×: a promo push to 1M users, 15% on Huawei | Tokens read in pages by `(TenantId, Provider, Id)`; each provider's sender batches to its own limits from a job (`backend/reliability/background-jobs.md`); one OAuth token reused |
| Twice / parallel: the app registers its HMS token twice on start | Upsert by token; one row, `LastSeenAt` updated |

## Example — Standard, Bun (HMS Push Kit sender used by `SendPush`)

```ts
let Cached: { Token: string; ExpiresAt: number } | null = null
let Pending: Promise<string> | null = null

async function HmsAccessToken() {
  if (Cached && Cached.ExpiresAt > Date.now() + 60_000) return Cached.Token
  Pending ??= (async () => {
    const Res = await fetch("https://oauth-login.cloud.huawei.com/oauth2/v3/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: Config.HmsClientId, client_secret: Env.HMS_CLIENT_SECRET }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!Res.ok) throw new Error(`HMS_AUTH_${Res.status}`)
    const Json = (await Res.json()) as { access_token: string; expires_in: number }
    Cached = { Token: Json.access_token, ExpiresAt: Date.now() + Json.expires_in * 1000 }
    return Json.access_token
  })().finally(() => { Pending = null })
  return Pending
}

export async function HmsSendOne(DeviceToken: string, Message: PushMessage): Promise<TSendResult> {
  const Res = await fetch(`https://push-api.cloud.huawei.com/v1/${encodeURIComponent(Config.HmsAppId)}/messages:send`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await HmsAccessToken()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      message: {
        token: [DeviceToken],
        data: JSON.stringify({ Link: Message.Link }),
        android: { notification: { title: Message.Title, body: Message.Body, tag: Message.DedupeKey.slice(0, 64), click_action: { type: 3 } } },
      },
    }),
    signal: AbortSignal.timeout(10_000),
  })
  if (Res.status === 401) Cached = null
  if (Res.status === 401 || Res.status === 429 || Res.status >= 500) return { Ok: false, Code: "RETRY" }
  const Json = (await Res.json().catch(() => ({}))) as { code?: string }
  if (Json.code === "80000000") return { Ok: true }
  if (Json.code === "80300007") return { Ok: false, Code: "UNREGISTERED" }
  return { Ok: false, Code: "REJECTED" }
}
```

Typechecked as plain TypeScript (`Config` holds the public app and client ids from `SystemSettings`; `Env.HMS_CLIENT_SECRET` is validated at boot and never logged). The endpoints and result codes (`80000000` success, `80300007` invalid token) follow Huawei's Push Kit server API as documented when written: confirm them against the current docs before shipping, and map any further invalid-token codes to `UNREGISTERED`. `SendPush` from `domains/messaging/push.md` groups claimed devices by `Provider` and calls `Fcm.SendEach` or `HmsSendOne` per token, then applies the same Sent / Failed / delete-dead logic. The call runs in a job, never inside a database transaction.

Other stacks: Flutter with Huawei's `huawei_push` and `huawei_map` plugins behind the same capability check; native Android with `HmsInstanceId` and `HmsMessageService`.

## Verify

- [ ] `[M]` On a Huawei device without GMS: sign-in, home, the map screen and checkout work, with no crash in the tracker.
- [ ] `[M]` The update prompt on that device opens AppGallery.
- [ ] `[S]` A push to a user with an FCM and an HMS device arrives on both, and its tap opens the right screen.
- [ ] `[S]` Uninstalling the app on the Huawei device leads to its token row being deleted after the next send.
- [ ] `[A]` A withdrawal on that device asks for OTP step-up instead of failing.

## Pitfalls

- **Assuming FCM reaches every Android** → Huawei users never get order updates → `Provider` per token and Push Kit.
- **Google provider in `react-native-maps` everywhere** → blank map on Huawei → a map provider that works without GMS.
- **Google-only sign-in** → Huawei users cannot log in → OTP or email always available.
- **Denying on missing Play Integrity** → every Huawei user blocked from payouts → step-up.

## Related

`domains/messaging/push.md` · `mobile/push-deep-links.md` · `mobile/force-update.md` · `mobile/device-integrity-root.md` · `mobile/background-location.md` · `mobile/in-app-purchases.md` · `mobile/crash-reporting.md` · `mobile/maps-mobile.md`
