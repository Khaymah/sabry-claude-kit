# Device integrity, root and jailbreak

- **Situation:** "block rooted phones", jailbreak detection, emulators and bots calling the mobile API, a modified APK that skips checks, Play Integrity or App Attest for a wallet, withdrawals, coupons or OTP sends, "the bank asked us to detect root", users with rooted or Huawei phones locked out.
- **Skip when:** the app has no high-value action (catalogue browsing, content); then the server's normal auth and rate limits are enough. Bot defence on web sign-up: `security/captcha-bot-defence.md`.
- **Decision:** the app and the device are never trusted: local root/jailbreak/emulator checks are a hint that only changes what the app stores and shows, while high-value actions require a server-verified attestation bound to that action (Play Integrity Standard API with a `requestHash` over the action and a single-use server nonce on Android; App Attest assertions on iOS) whose verdict maps through a per-action policy table to Allow, Step-up (OTP) or Deny. Every rule the server enforces anyway (auth, tenant, limits, amounts) stays on the server whatever the verdict. Which actions need attestation and the verdict-to-outcome table are the owner's choice; server-side verification and single-use nonces are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any app with accounts: no security decision on the device, tokens in secure storage, server re-validates everything |
| Standard | Money, coupons, OTP sends or scraping-sensitive data: attestation on high-value actions, policy table, step-up fallback |
| Advanced | Wallets, lending, regulated fintech: attestation at sign-in and device binding, risk scores, monitoring of verdict rates |

## Rules

### Minimum — always, never cut

- No decision that protects money, data or another user is made in the app: prices, limits, permissions, coupon validity and OTP checks are enforced by the API (`security/business-logic-abuse.md`). A patched APK that skips every check gains nothing the API would refuse.
- Secrets never ship in the app: no provider keys, signing secrets or admin tokens in the bundle, `app.json` or `EXPO_PUBLIC_*` (they are public by definition). Tokens live in secure storage (`mobile/token-storage-auth.md`).
- Local root/jailbreak/emulator/debugger checks never block sign-in by themselves; at most they show a warning, disable storing offline secrets, and are reported as a signal with the next attested request.
- Attestation tokens are verified on our server only (Play Integrity `decodeIntegrityToken` with a service account held as a server secret; App Attest certificate chain and counter checked by our code), never "decoded" in the app.

### Standard — adds

- `IntegrityChallenges (Id, TenantId, UserId, Action, Nonce, ExpiresAt, UsedAt)`: the server issues a 32-byte nonce for one action, valid 5 minutes, claimed with one conditional `UPDATE … WHERE "UsedAt" IS NULL AND "ExpiresAt" > now()` scoped by tenant and user; an unknown, foreign, used or expired challenge is `404 CHALLENGE_NOT_FOUND`.
- Android: `requestHash = SHA-256(Action | key fields | Nonce)` (for a withdrawal: wallet id and amount in minor units); the server recomputes it and checks package name, signing-certificate digest, `appRecognitionVerdict = PLAY_RECOGNIZED`, token age under 5 minutes, then reads `deviceRecognitionVerdict`.
- iOS: an App Attest key is attested once per install (server verifies Apple's chain, app id and stores the public key); each protected action sends an assertion over the same hash with the counter strictly greater than the stored one.
- Policy per action in a table (`IntegrityPolicies`): for example withdrawal → device integrity required, else step-up; coupon redeem → app recognised required; browse → none. Outcomes: Allow, `403 STEP_UP_REQUIRED` (OTP, `backend/auth/step-up-auth.md`), `403 INTEGRITY_FAILED`.
- Attestation unavailable (Huawei without Google services, old Android, iOS without App Attest support) is its own outcome, mapped to step-up, never to Deny by default (`mobile/huawei-no-gms.md`).
- The provider call runs with no database transaction open and a 5 s timeout; provider `5xx`, `429` or timeout is "unavailable": step-up for actions that allow it, else `503 OVERLOADED` with `Retry-After`.
- Verdicts are logged per action (`security/security-events.md`) without the raw token; a sudden rise in failures by build or region is an alert.

### Advanced — adds

- Attestation at sign-in and at device registration, binding the session to the attested key (`backend/auth/trusted-devices.md`); a session used from a different key is revoked.
- Daily quota of the Play Integrity API watched: the documented default was 10,000 token requests and 10,000 decryptions a day per Cloud project when checked (Dec 2026; confirm in Play Console), and an increase needs the project linked in Play Console and can take a week. Low-risk verdicts cached per device for up to an hour, never for money actions.
- Code obfuscation (R8, Hermes bytecode) and certificate pinning are friction for attackers, not controls; they never replace server checks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Rooted Android user opens the app to browse and order | Works; warning shown once; withdrawal or wallet transfer asks for OTP step-up per policy |
| Patched APK (re-signed) sends a withdrawal | `appRecognitionVerdict` not `PLAY_RECOGNIZED` or digest mismatch → `403 INTEGRITY_FAILED`; nothing written |
| Emulator farm requests 10,000 coupon redemptions | No device integrity → policy denies or steps up; per-user and per-device rate limits return `429` anyway |
| Integrity token captured and replayed for a second withdrawal | Challenge already used → `404 CHALLENGE_NOT_FOUND`; the hash would not match a different amount either |
| Attacker uses another tenant's or user's `ChallengeId` | Claim is scoped by tenant and user → `404 CHALLENGE_NOT_FOUND` |
| Token sent for 100 EGP but the request asks to withdraw 10,000 EGP | Recomputed hash differs → `403 INTEGRITY_FAILED` |
| Huawei phone without Google Play services | Attestation unavailable → step-up by OTP; never a silent deny |
| Google API times out | No database transaction is open; step-up where allowed, else `503 OVERLOADED` with `Retry-After` |
| Body with a 2 MB token or a malformed `ChallengeId` | `400 VALIDATION_FAILED`: token length capped (8,000 chars), id must be a UUID |
| Data at 100×: 50,000 withdrawals a day | Over the default Play Integrity quota (10,000 decodes a day when checked), so the increase is requested before launch; one attestation per money action only; challenges looked up by primary key `Id` and purged daily in batches of 10,000 rows older than a day |
| Twice / parallel: the same token and challenge submitted twice at once | The conditional `UPDATE` lets one claim win; the other gets `404 CHALLENGE_NOT_FOUND`; the withdrawal itself is also idempotent by key |

## Example — Standard, Bun + Hono + Drizzle (Android verdict)

```ts
const Decoded = z.object({
  tokenPayloadExternal: z.object({
    requestDetails: z.object({ requestPackageName: z.string(), requestHash: z.string().optional(), timestampMillis: z.string() }),
    appIntegrity: z.object({ appRecognitionVerdict: z.string(), certificateSha256Digest: z.array(z.string()).optional() }),
    deviceIntegrity: z.object({ deviceRecognitionVerdict: z.array(z.string()).optional() }),
  }),
})
const GoogleAuthClient = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/playintegrity"] })

export const RequestHash = (Action: string, Fields: string[], Nonce: string) =>
  createHash("sha256").update([Action, ...Fields, Nonce].join("|")).digest("hex")

export async function VerifyAndroid(User: TUser, Action: string, Fields: string[], ChallengeId: string, Token: string): Promise<TVerdict> {
  const [Claimed] = await db.update(IntegrityChallenges)
    .set({ UsedAt: sql`now()` })
    .where(and(
      eq(IntegrityChallenges.Id, ChallengeId), eq(IntegrityChallenges.TenantId, User.TenantId),
      eq(IntegrityChallenges.UserId, User.Id), eq(IntegrityChallenges.Action, Action),
      isNull(IntegrityChallenges.UsedAt), gt(IntegrityChallenges.ExpiresAt, sql`now()`),
    ))
    .returning({ Nonce: IntegrityChallenges.Nonce })
  if (!Claimed) throw new AppError("CHALLENGE_NOT_FOUND", 404)

  const AccessToken = await GoogleAuthClient.getAccessToken().catch(() => null)
  if (!AccessToken) return "Unavailable"
  const Res = await fetch(`https://playintegrity.googleapis.com/v1/${encodeURIComponent(Config.AndroidPackage)}:decodeIntegrityToken`, {
    method: "POST",
    headers: { Authorization: `Bearer ${AccessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ integrityToken: Token }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => null)
  if (!Res || Res.status === 429 || Res.status >= 500) return "Unavailable"
  if (!Res.ok) return "Deny"
  const Parsed = Decoded.safeParse(await Res.json().catch(() => null))
  if (!Parsed.success) return "Deny"
  const P = Parsed.data.tokenPayloadExternal
  const AgeMs = Date.now() - Number(P.requestDetails.timestampMillis)
  if (P.requestDetails.requestPackageName !== Config.AndroidPackage) return "Deny"
  if (P.requestDetails.requestHash !== RequestHash(Action, Fields, Claimed.Nonce)) return "Deny"
  if (!(AgeMs >= -60_000 && AgeMs < 5 * 60_000)) return "Deny"
  if (P.appIntegrity.appRecognitionVerdict !== "PLAY_RECOGNIZED") return "Deny"
  if (!P.appIntegrity.certificateSha256Digest?.some((D) => Config.PlaySigningCertDigests.includes(D))) return "Deny"
  return (P.deviceIntegrity.deviceRecognitionVerdict ?? []).includes("MEETS_DEVICE_INTEGRITY") ? "Allow" : "StepUp"
}
```

Typechecked with `drizzle-orm` 0.45, `zod` 4 and `google-auth-library` 10 (`db`, `Config`, `AppError`, `TUser`, `TVerdict` and the `IntegrityChallenges` table are the project's own). The service account comes from `GOOGLE_APPLICATION_CREDENTIALS` on the server, never the app. `Config.PlaySigningCertDigests` holds the Play app-signing certificate's SHA-256 in the format Play returns (URL-safe base64, per Google's verdict docs); copy it from a decoded verdict of a release build rather than from the hex fingerprint in Play Console. `TVerdict` is `"Allow" | "StepUp" | "Deny" | "Unavailable"`. The route maps `Deny` to `403 INTEGRITY_FAILED`, `StepUp` through the action's row in `IntegrityPolicies`, and `Unavailable` (Google timeout, `429` or `5xx`) to step-up where the action allows it, else `503 OVERLOADED` with `Retry-After`; a consumed challenge is not reused, the app asks for a new one; the claim is its own short statement, and the provider call runs with no transaction open. The app gets the token from a native module (Play Integrity Standard API) with `requestHash` computed the same way.

Other stacks: iOS App Attest verification follows Apple's "Validating apps that connect to your server" steps; Flutter uses a platform channel or a maintained plugin for both APIs with the same server code.

## Verify

- [ ] `[M]` A patched build with all client checks removed cannot do anything the API refuses for a normal client.
- [ ] `[M]` `grep -rn "EXPO_PUBLIC_" .env* app.config.*` lists no secret.
- [ ] `[S]` Reusing a challenge returns `404`; a token for a different amount returns `403 INTEGRITY_FAILED`.
- [ ] `[S]` A Huawei or emulator device reaches step-up, not a dead end.
- [ ] `[A]` A dashboard shows verdict rates per action, build and day.

## Pitfalls

- **Root check in JS that blocks the app** → bypassed in minutes, honest users locked out → server attestation, step-up policy.
- **Nonce created on the device** → replayable tokens → server nonce, single use, bound to the action.
- **Decoding verdicts in the app** → the attacker writes the verdict → verify on the server.
- **Deny on "attestation unavailable"** → every Huawei user blocked → step-up.

## Related

`mobile/token-storage-auth.md` · `mobile/biometric-login.md` · `mobile/huawei-no-gms.md` · `backend/auth/step-up-auth.md` · `backend/auth/trusted-devices.md` · `security/business-logic-abuse.md` · `security/security-events.md` · `security/promo-coupon-abuse.md`
