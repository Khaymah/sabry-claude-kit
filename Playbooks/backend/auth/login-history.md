# Sign-in history for the user ("recent activity")

- **Situation:** a "recent sign-ins" or "login activity" page in account settings, "where am I logged in", "was this you?" with a "this wasn't me" button, showing city and device for each sign-in, failed attempts on my account, a customer asking "who logged in to my account yesterday?".
- **Skip when:** only security staff or tenant admins need the data (`security/security-events.md` already defines the events, storage, alerts and the tenant-admin view). Live sessions with revoke: `backend/auth/sessions.md`; remembered devices: `backend/auth/trusted-devices.md`.
- **Decision:** the user's history is a read model over the existing `SecurityEvents` rows (no second table), enriched at write time with a device label and a coarse location from an offline GeoIP database; the user sees only their own successful and failed sign-ins for 90 days, keyset-paginated, with a "this wasn't me" action that revokes every session and starts a password reset. The project's existing convention (retention, page size, codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Users ask "who signed in": own successful sign-ins, time in their zone, device label |
| Standard | + failed attempts against the account, coarse location, "this wasn't me", new-location highlight |
| Advanced | Export for a dispute, per-event method (password, passkey, SSO, magic link), risk score shown to support |

## Rules

### Minimum — always, never cut

- The endpoint is `GET /me/sign-ins`; the user id comes only from the session, and any `UserId` parameter is ignored. A tenant admin's view of members lives in `security/security-events.md`, filtered by the admin's tenant.
- Rows shown: `Auth.SignInSucceeded`, `Auth.SignInFailed`, `Auth.Locked`, `Auth.MfaChanged`, `Auth.PasswordChanged` where the event's subject is this user; the closed event list stays in `security/security-events.md`.
- Each row: time (rendered in the user's zone, default `Africa/Cairo`, DST-aware), outcome, device label ("Chrome on Android"), method (`Password`, `Passkey`, `Sso`, `EmailLink`), coarse location ("Giza, EG") and the IP truncated to its /24 (`196.219.12.x`) or /48 for IPv6.
- Every event about a user's account records `SubjectUserId` (an indexed column next to `ActorId`): the signed-in user on success, the matched account on a failed attempt (`ActorId` is null before sign-in), the target when an admin resets their 2FA. The page reads `SubjectUserId` only, never `ActorId`, so an admin never sees events about other people in their own history. Unknown identifiers record no subject, and the sign-in response time and body do not change either way.
- Device label and location are computed when the event is written and stored in `Details` (`DeviceLabel` ≤ 64 chars, `Country` 2 letters, `City` ≤ 64); the page never calls a geolocation API.
- Location comes from an offline database read on the server (MaxMind GeoLite2 City via the `maxmind` package, refreshed weekly by a job; its licence terms, attribution and account key are for the owner to confirm); never an external API per sign-in, which would send every user's IP to a third party.
- Keyset pagination on `(At, Id)` descending, 20 per page, at most 90 days back; no exact total count.

### Standard — adds

- "This wasn't me" on any row: revokes all refresh tokens and trusted devices, sends a password-reset link, and offers to start `backend/auth/account-recovery.md` if 2FA might be compromised; it is a `POST` needing the current session only, because it only reduces access.
- A sign-in from a country or device label not seen in the previous 90 days is marked "new" on the page and triggers the new-sign-in notice (`backend/auth/trusted-devices.md`).
- Failed attempts are grouped per hour and IP block ("5 failed attempts from Cairo, EG between 14:00 and 15:00") so a stuffing burst does not bury real rows.
- Impersonation sessions appear as "Support viewed your account" with start and end, never hidden (`backend/auth/impersonation.md`).

### Advanced — adds

- Export of the user's own history as CSV through the standard export job (`backend/reporting/large-exports.md`), for disputes and fraud claims.
- Support sees the same rows plus full IP and risk signals, behind a permission and an audited reason.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `GET /me/sign-ins?UserId=<someone else>` | Parameter ignored; the caller sees their own rows only |
| Attacker with the password but failing 2FA | Owner sees "correct password, two-factor failed" rows and gets the alert from `backend/auth/two-factor-totp.md` |
| Sign-in through a mobile carrier's NAT (many users share one IP) | Location is coarse and may show the carrier's city; the page says "approximate"; nothing is decided from it |
| GeoIP database missing or stale | Location shows "Unknown"; sign-in is unaffected; the refresh job alerts after 2 failed weeks |
| User-agent header of 10 KB or containing HTML | Parsed label truncated to 64 characters and rendered as text, never HTML |
| Account deleted and anonymised | Its events keep only ids; the history page no longer exists (`backend/data/data-retention.md`) |
| Data at 100×: 2M sign-ins a day, users with 5,000 failed attempts each | Monthly partitions, index `(SubjectUserId, At DESC, Id DESC)`, keyset pages of 20 within 90 days, failures grouped in SQL by hour and /24 |
| Twice / parallel: "this wasn't me" pressed on two rows at once | Revocation is idempotent (`RevokedAt IS NULL` condition); one reset email per 10 minutes per user |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Cursor = z.object({ At: z.string().datetime(), Id: z.string().uuid() })
const DecodeCursor = (Raw: string) => {
  try { return Raw.length <= 200 ? Cursor.safeParse(JSON.parse(Buffer.from(Raw, "base64url").toString())) : { success: false as const } } catch { return { success: false as const } }
}
const ShownEvents = ["Auth.SignInSucceeded", "Auth.SignInFailed", "Auth.Locked", "Auth.MfaChanged", "Auth.PasswordChanged"] as const

MeRoutes.get("/sign-ins", Auth, async (c) => {
  const UserId = c.get("User").Id
  const Raw = c.req.query("Cursor")
  const After = Raw ? DecodeCursor(Raw) : null
  if (After && !After.success) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Cursor", Code: "invalid" }])
  const Rows = await db.select({ Id: SecurityEvents.Id, At: SecurityEvents.At, Event: SecurityEvents.Event, Details: SecurityEvents.Details })
    .from(SecurityEvents)
    .where(and(
      eq(SecurityEvents.SubjectUserId, UserId),
      inArray(SecurityEvents.Event, [...ShownEvents]),
      gt(SecurityEvents.At, sql`now() - interval '90 days'`),
      After?.success ? sql`(${SecurityEvents.At}, ${SecurityEvents.Id}) < (${After.data.At}::timestamptz, ${After.data.Id}::uuid)` : undefined,
    ))
    .orderBy(desc(SecurityEvents.At), desc(SecurityEvents.Id))
    .limit(21)
  const Page = Rows.slice(0, 20)
  const Last = Page.at(-1)
  return c.json({
    Data: Page.map((R) => ({ At: R.At, Event: R.Event, Device: R.Details.DeviceLabel ?? null, Location: R.Details.City ? `${R.Details.City}, ${R.Details.Country}` : R.Details.Country ?? null, Ip: R.Details.IpPrefix ?? null })),
    NextCursor: Rows.length > 20 && Last ? Buffer.from(JSON.stringify({ At: Last.At.toISOString(), Id: Last.Id })).toString("base64url") : null,
  })
})
```

One index `(SubjectUserId, At DESC, Id DESC)` serves the filter, the order and the keyset, so each page reads 21 index entries per partition touched, whatever the user's history size. `IpPrefix`, `DeviceLabel`, `City` and `Country` are written by `LogSecurityEvent` at sign-in from `maxmind` (`Reader.get(Ip)`) and a user-agent parser; the full IP stays in the `Ip` column for staff only. A malformed or oversized cursor is a `400`, never a `500`. `At` is written by the app as a JS `Date` (millisecond precision), so the cursor round-trips exactly.

Other stacks: Auth0, Clerk and Supabase expose per-user log APIs: read those instead of storing a copy.

## Verify

- [ ] `[M]` A user never sees another user's rows, whatever parameters are sent.
- [ ] `[M]` Times display in Africa/Cairo for a Cairo user, correct on both sides of the DST switch.
- [ ] `[M]` No request to an external geolocation service happens during sign-in.
- [ ] `[S]` Failed attempts with the right email appear for the owner; unknown emails produce no subject and the same sign-in response.
- [ ] `[S]` "This wasn't me" revokes every refresh token and sends one reset email.
- [ ] `[A]` The CSV export contains only the requester's rows.

## Pitfalls

- **A second `LoginHistory` table written beside `SecurityEvents`** → two sources that disagree, double writes per sign-in → one event store, a read query.
- **Calling an IP-geolocation API on every sign-in** → personal data sent to a third party, slow sign-in, outages → offline database.
- **Full IPs and exact cities shown to tenant admins** → staff tracking colleagues' homes → coarse location, truncated IP.

## Related

`security/security-events.md` · `backend/auth/sessions.md` · `backend/auth/trusted-devices.md` · `backend/api/pagination.md` · `security/personal-data.md` · `backend/data/time-zones.md`
