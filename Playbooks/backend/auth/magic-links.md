# Sign-in by email link (magic links)

- **Situation:** "sign in without a password", "email me a login link", passwordless sign-up, the link opened on the phone while the laptop asked for it, Outlook "Safe Links" using up the link, links that expire too fast or never.
- **Skip when:** auth is a managed service with email links (Supabase, Clerk, Auth.js email provider): configure it and check the rules below against it. Password reset and email verification links: `backend/auth/password-reset.md` (same token mechanics; this file adds what sign-in needs).
- **Decision:** a magic link is the reset-token design (32 random bytes, SHA-256 stored, consumed once by a conditional update, generic response) with three additions: 15-minute lifetime, the page POSTs the token so scanners consume nothing, and the link is bound to the browser that asked for it: opened elsewhere, it asks the user to confirm the masked email before signing in, so an attacker cannot sign a victim into the attacker's account. The project's existing auth convention (lifetimes, error codes) wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Email link as the only or an extra sign-in method |
| Standard | Public sign-up by link, cross-device confirmation, a 6-digit code in the same email, throttling |
| Advanced | Accounts with 2FA, sensitive data: second factor after the link, new-device alert, link only for known devices |

## Rules

### Minimum — always, never cut

- Token: 32 bytes from a CSPRNG, base64url, stored as SHA-256 in `MagicLinks` (`TenantId`, `Email`, `TokenHash` unique, `BrowserBindingHash`, `NextPath`, `ExpiresAt`, `UsedAt`); one row per `(TenantId, Email)`, replaced on each request, so only the newest link works.
- Lifetime 15 minutes from `SystemSettings`; expiry compared with the database's `now()`.
- `GET /auth/link?t=…` serves a page and changes nothing; the page `POST`s the token. Mail scanners and previews that open links never sign anyone in.
- Consume with one `UPDATE … SET "UsedAt" = now() WHERE "TokenHash" = $1 AND "UsedAt" IS NULL AND "ExpiresAt" > now() RETURNING`; no row means `401 LINK_INVALID`, one message for every reason.
- The request endpoint answers the same `200` for known and unknown emails and sends the email from a queued job, so timing reveals nothing.
- `NextPath` is a relative path checked against an allow-list pattern at request time (`security/open-redirect.md`), never a full URL.
- The page sets `Referrer-Policy: no-referrer` and removes the token from the address bar (`history.replaceState`) before any third-party script loads; the token never reaches logs or analytics.
- Consuming a link marks the email verified; a disabled or deleted user gets no session (the lookup after the consume joins on an active user and answers `401 LINK_INVALID`).

### Standard — adds

- Browser binding: the request sets a random `LinkBinding` cookie (`httpOnly`, `SameSite=Lax`, 15 min) whose hash is stored. A POST carrying the matching cookie signs in directly; without it the page shows "Sign in as `a***@gmail.com` on this device?" and the POST must carry `Confirm: true`.
- The same email carries a 6-digit code for the requesting device (typed on the laptop when the link is opened on the phone), verified with the `backend/auth/otp.md` rules: HMAC, 5 attempts, same expiry; using either the link or the code consumes both.
- Sign-up by link: an unknown email gets the same response; the account is created only when the link is consumed, and only if sign-up is open for that tenant.
- Throttling per email (3 per 15 minutes, 10 per day) and per IP (`backend/reliability/rate-limit.md`); CAPTCHA after the first resend.
- New sessions from a link carry `Amr: ["email"]`: one factor; step-up rules treat it like a password (`backend/auth/step-up-auth.md`).

### Advanced — adds

- Accounts with 2FA pass it after the link, before the session (`backend/auth/two-factor-totp.md`).
- A sign-in from a device never seen before triggers a "new sign-in" email (`backend/auth/trusted-devices.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Outlook Safe Links or Gmail opens the link before the user | Only the GET page loads; the token is still unused |
| Attacker requests a link for their own account and sends it to a victim (login CSRF) | Victim's browser has no binding cookie: the page shows the attacker's masked email and asks to confirm; nothing signs in silently |
| Link opened on the phone, request made on the laptop | The phone shows the confirmation; or the user types the 6-digit code on the laptop |
| User clicks the first of two links | `401 LINK_INVALID`: only the newest row exists |
| `NextPath = https://evil.com` or `//evil.com` | `400 VALIDATION_FAILED` at request time; no email sent |
| Email `" Ahmed@Gmail.com "` | Trimmed and lowercased before lookup, throttle key and storage |
| Email changed after the link was sent | Changing the email deletes pending links (`backend/auth/email-phone-change.md`) |
| Tenant A's link POSTed to tenant B's sign-in route | Consume filters by the route's tenant: `401 LINK_INVALID` |
| Data at 100×: 100,000 link requests a day, 1M expired rows | Unique `TokenHash` and `(TenantId, Email)` indexes; daily batched delete of used and expired rows; sending is queued |
| Twice / parallel: the user double-clicks "Sign in" on the page, or two devices POST at once | The conditional update lets one consume; the other gets `401 LINK_INVALID`, and the UI on the same device redirects if a session now exists |

## Example — Standard, Bun + Hono + Drizzle

```ts
const LinkToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export async function ConsumeMagicLink(c: Context<AppEnv>, TenantId: string, RawToken: string, Confirm: boolean) {
  const Parsed = LinkToken.safeParse(RawToken.trim())
  if (!Parsed.success) throw new AppError("LINK_INVALID", 401)
  const Binding = getCookie(c, "LinkBinding")
  const [Row] = await db.select({ BrowserBindingHash: MagicLinks.BrowserBindingHash, Email: MagicLinks.Email })
    .from(MagicLinks)
    .where(and(eq(MagicLinks.TenantId, TenantId), eq(MagicLinks.TokenHash, Sha256(Parsed.data)), isNull(MagicLinks.UsedAt), gt(MagicLinks.ExpiresAt, sql`now()`)))
  if (!Row) throw new AppError("LINK_INVALID", 401)
  const SameBrowser = Binding !== undefined && SafeEqualBytes(Buffer.from(Sha256(Binding), "hex"), Buffer.from(Row.BrowserBindingHash, "hex"))
  if (!SameBrowser && !Confirm) return { NeedsConfirm: true, MaskedEmail: MaskEmail(Row.Email) }
  const [Used] = await db.update(MagicLinks).set({ UsedAt: sql`now()` })
    .where(and(eq(MagicLinks.TenantId, TenantId), eq(MagicLinks.TokenHash, Sha256(Parsed.data)), isNull(MagicLinks.UsedAt), gt(MagicLinks.ExpiresAt, sql`now()`)))
    .returning({ Email: MagicLinks.Email })
  if (!Used) throw new AppError("LINK_INVALID", 401)
  deleteCookie(c, "LinkBinding", { path: "/api/v1/auth" })
  const UserId = await SignInOrSignUpByEmail(TenantId, Used.Email)
  await IssueSession(c, UserId, { Amr: ["email"] })
  return { NeedsConfirm: false }
}
```

The first read only decides whether to ask for confirmation and changes nothing; the conditional update is the only thing that consumes, so a scanner, a refresh or a second tab cannot spend the link. `SignInOrSignUpByEmail` joins on an active user, creates one only when the tenant allows sign-up, and sets `EmailVerifiedAt`. `MaskEmail` keeps the first character and the domain.

Other stacks: Auth.js email provider consumes on GET by default: put a confirm page in front of its callback URL. Laravel: a signed route plus the same stored-hash row.

## Verify

- [ ] `[M]` A GET on the link changes no row; only the POST signs in.
- [ ] `[M]` Known and unknown emails get the same status, body and similar timing.
- [ ] `[M]` The older of two links fails; a used link fails.
- [ ] `[S]` Opening the link in a browser without the binding cookie shows the confirmation with a masked email.
- [ ] `[S]` The 6-digit code from the same email signs in on the laptop and the link then fails.
- [ ] `[A]` A 2FA account gets no session until the second factor passes.

## Pitfalls

- **Consuming on GET** → link scanners burn every link, or sign the scanner in → page + POST.
- **No browser binding or confirm step** → login CSRF: the victim works inside the attacker's account → binding cookie or explicit confirmation.
- **`?next=` taken as a full URL** → open redirect from a trusted email → relative allow-listed path.
- **Week-long links "for convenience"** → an old email in a breached mailbox is a key → 15 minutes.

## Related

`backend/auth/password-reset.md` · `backend/auth/otp.md` · `backend/auth/sessions.md` · `security/open-redirect.md` · `security/timing-attacks-comparisons.md` · `backend/reliability/rate-limit.md`
