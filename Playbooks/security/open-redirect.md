# Open redirects on the server

- **Situation:** "redirect back after login", `?next=` / `?returnTo=` handled on the server, OAuth `redirect_uri` and `state`, payment gateway return URLs, click-tracking links in emails and SMS (`/r?u=`), logout redirect, tenant custom domains, "the link sent people to a phishing site".
- **Skip when:** the app never redirects to a value that came from a request or a stored user field. The Next.js client side (`SafeNext` in middleware): `frontend/auth-ui.md`.
- **Decision:** a redirect target is never a raw URL from the request: it is a same-origin relative path that passes one validator, a key into a server-side allowlist, or a URL we signed ourselves; external returns (OAuth, payment) are exact URLs from config, built on the server. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any redirect after sign-in or an action: relative paths only, one validator |
| Standard | OAuth, payment returns, custom domains: exact-match config, `state` binding |
| Advanced | Email and SMS campaigns with click tracking, many tenant domains: signed links, domain verification |

## Rules

### Minimum — always, never cut

- One `SafeReturn(Value)` used by every redirect: accept only a path starting with a single `/`, with no second `/` or `\` after it, no control characters or whitespace, max 2,048 characters; anything else falls back to `/`.
- Validate on use, not only when the value was stored (invite links, saved `ReturnUrl` columns, cookies).
- Never put the target in a `Location` header and in a client-side `location.href` from the same unchecked value; `javascript:` is inert in `Location` but runs in the browser.
- Redirect responses carry no secrets in the URL (tokens, emails); a sign-in token in a redirect URL leaks through `Referer` and logs.
- A rejected target is not an error page that echoes the URL back; it silently uses the fallback.

### Standard — adds

- OAuth: `redirect_uri` is compared by exact string with the registered list (scheme, host, port, path; no prefix match, no wildcard); the post-login `returnTo` travels inside the server-stored `state`, not as a separate query parameter (`backend/auth/oauth.md`).
- Payment gateways: the return and callback URLs are built on the server from config plus our own order id; the return page shows status from our database, never from the return URL's query (`domains/payments-egypt/gateway-checkout.md`).
- Absolute targets are allowed only for hosts in a set from config (our app hosts), `https:` only, no userinfo (`user@host`).
- Tenant custom domains are allowed only when verified in the `Domains` table, matched by exact host from a cached set.

### Advanced — adds

- Click-tracking links carry an HMAC over campaign id and target, serialised unambiguously (`JSON.stringify([CampaignId, Target])`, not joined with `|`); the redirect endpoint verifies it in constant time before redirecting. Targets are validated (`https:` or `http:`) when the link is signed.
- Signing keys rotate with two valid keys (`security/secrets.md`); links in old emails keep working for the campaign's stated lifetime.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `?next=//evil.com`, `?next=/\evil.com`, `?next=/%2F%2Fevil.com` (decoded to `//evil.com`) | Fallback `/`; the validator runs on the decoded value |
| `?next=/%09/evil.com` (tab) or a newline inside | Fallback `/`; browsers strip tab and newline and would read `//evil.com` |
| `?next=https://app.example.com.evil.com` or `https://app.example.com@evil.com` | Fallback `/`: exact host set, userinfo rejected |
| `?next=javascript:alert(1)` read by a client page | Fallback `/`; the same validator runs on the client |
| `next` of 10 KB | Fallback `/` (over 2,048 characters) |
| OAuth `redirect_uri` with an extra path or query (`/callback/../x`, `/callback?a=1`) | `400`; no redirect at all, not even to send the error |
| Tampered click link (target changed, signature kept) | `400 LINK_SIGNATURE_INVALID`; no redirect, a security event recorded |
| Custom domain removed by the tenant, old emails still link to it | Not in the verified set → fallback to the main app host |
| Cross-tenant: payment return URL for another tenant's order id | The return page loads the order with the session's tenant; not found → `404` |
| Old rows: invites saved with `ReturnUrl = "https://evil.com"` before validation | Validated on use → fallback `/` |
| Data at 100×: a campaign to 1M recipients with tracked links | Stateless HMAC: no row per link; the click endpoint does one hash and enqueues the click; under 5 ms p95 |
| Twice / parallel: the same tracked link clicked twice at once | Both redirect and both clicks are enqueued; unique-click counting needs the recipient id inside the signed payload and a unique `(CampaignId, RecipientId)` |

## Example — Standard, Bun + Hono

```ts
const AppHosts = new Set(Config.AppHosts)
const RelativePath = /^\/(?![/\\])[^\s\u0000-\u001f\u007f\\]*$/

export function SafeReturn(Value: string | undefined | null, Fallback = "/") {
  if (!Value || Value.length > 2048) return Fallback
  if (RelativePath.test(Value)) return Value
  if (!URL.canParse(Value)) return Fallback
  const Target = new URL(Value)
  const Ok = Target.protocol === "https:" && AppHosts.has(Target.host) && !Target.username && !Target.password
  return Ok ? Target.toString() : Fallback
}

AuthRoutes.post("/sign-in", zValidator("json", SignInBody), async (C) => {
  const Body = C.req.valid("json")
  await SignIn(C, Body)
  return C.json({ RedirectTo: SafeReturn(C.req.query("next")) })
})

const SignLink = (CampaignId: string, Target: string) =>
  createHmac("sha256", Config.LinkSigningKey).update(JSON.stringify([CampaignId, Target])).digest("base64url")

export function TrackedLink(CampaignId: string, Target: string) {
  const Url = new URL(Target)
  if (Url.protocol !== "https:" && Url.protocol !== "http:") throw new AppError("LINK_TARGET_INVALID", 400)
  const Query = new URLSearchParams({ c: CampaignId, u: Url.toString(), s: SignLink(CampaignId, Url.toString()) })
  return `${Config.PublicUrl}/r?${Query}`
}

PublicRoutes.get("/r", async (C) => {
  const CampaignId = C.req.query("c") ?? ""
  const Target = C.req.query("u") ?? ""
  const Given = Buffer.from(C.req.query("s") ?? "", "base64url")
  const Expected = Buffer.from(SignLink(CampaignId, Target), "base64url")
  if (Target.length > 2048 || Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) {
    await LogSecurityEvent(C, "Link.SignatureInvalid", { CampaignId: CampaignId.slice(0, 64) })
    throw new AppError("LINK_SIGNATURE_INVALID", 400)
  }
  await Boss.send("Campaigns.RecordClick", { CampaignId, At: new Date().toISOString() })
  return C.redirect(Target, 302)
})
```

The regex mirrors `SafeNext` in `frontend/auth-ui.md`; keep one copy shared by server and client where the repository allows it.

Other stacks: Laravel `redirect()->intended()` trusts the session value only if it was set from a validated path; Django `url_has_allowed_host_and_scheme` with `require_https=True`; Next.js server actions call the same `SafeReturn` before `redirect()`.

## Verify

- [ ] `[M]` Every `C.redirect(` and `redirect(` in the code takes a value from `SafeReturn`, a constant, or a signed link (`grep`).
- [ ] `[M]` The ten payloads in the edge table land on `/`.
- [ ] `[S]` An OAuth callback with a `redirect_uri` that differs by one character returns 400.
- [ ] `[S]` The payment return page for a failed payment shows "failed" even when the query says `success=true`.
- [ ] `[A]` A tracked link with one character changed in `u` returns 400 and writes a security event.

## Pitfalls

- **`startsWith("/")`** → `//evil.com` passes → reject a second `/` or `\`.
- **`Target.includes(Config.Host)` or `endsWith`** → `example.com.evil.com` passes → exact host set.
- **Validating the encoded value** → `%2F%2F` passes, then decodes → validate what the browser will see.
- **Prefix match on OAuth `redirect_uri`** → code leaks to an attacker path → exact match.

## Related

`frontend/auth-ui.md` · `backend/auth/oauth.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/crm/email-campaigns.md` · `security/timing-attacks-comparisons.md`
