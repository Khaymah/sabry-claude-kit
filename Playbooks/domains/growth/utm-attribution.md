# UTM and signup attribution

- **Situation:** "which campaign brought this customer", UTM links in ads and WhatsApp broadcasts, first touch vs last touch, the source lost after "Sign in with Google" or Apple, the verification email opened on another phone, every order showing "paymob.com" as its source, gclid and fbclid for Google and Meta conversions, "the ads dashboard says 300 signups, we have 180".
- **Skip when:** a lead form on a landing page is the only conversion (`frontend/landing-pages.md` already captures first touch into the lead), or an attribution tool (AppsFlyer, Branch, GA4 alone) owns it and nothing in our database reads the source. Paying anyone for a referral: `domains/growth/referrals-affiliates.md`, never UTM.
- **Decision:** middleware reads allow-listed campaign parameters only from the landing URL of a visit that comes from an external, non-excluded referrer, keeps the first touch (`Attribution` cookie, never overwritten) and the last touch (`AttributionLast`) as `HttpOnly` first-party cookies in the format `frontend/landing-pages.md` already reads, and the server copies them into an immutable snapshot on the user, tenant or order at the moment the conversion starts (signup form submit or OAuth start, checkout); OAuth and verification flows carry a server-side reference, never the values. Attribution is self-reported reporting data: it never moves money or grants rewards. Cookie names, lifetimes and the excluded-host list are defaults when the project has none; the project's existing capture in `frontend/landing-pages.md` wins and is extended, not duplicated. Server-side capture, allow-listed values and "no money from UTM" are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Know the first-touch source and campaign of each signup |
| Standard | First and last touch on signups and orders, OAuth sign-in, payment redirects, click ids |
| Advanced | Server-side conversion APIs to ad platforms, app-install attribution, multi-touch reporting |

## Rules

### Minimum — always, never cut

- Captured keys: `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `gclid`, `fbclid`, `ttclid`, plus the landing path without its query string; each value at most 100 characters of letters, digits, `_ . -`, the cookie at most 1 KB. Anything else is dropped, not escaped (`frontend/landing-pages.md`).
- `utm_source` and `utm_medium` are lowercased and trimmed, so `Facebook` and `facebook` are one source.
- Values come only from the URL the server received; signup and checkout bodies have no attribution fields, and a schema that sees one strips it.
- The snapshot is written once, at conversion start, with `COALESCE` on the column so a retried or double-submitted signup never overwrites it; it is never edited afterwards.
- UTM never decides a reward, commission or discount: anyone can type `?utm_source=partner`. Paid attribution uses signed referral or affiliate codes.
- Attribution columns are tenant-owned like the rows they sit on; reports group them with the tenant filter.

### Standard — adds

- A touch is recorded only when the request has campaign parameters or a click id and its `Referer` host is not ours and not in the excluded list: payment gateways (Paymob, Fawry, Kashier and the card 3-D Secure pages), sign-in providers (`accounts.google.com`, `appleid.apple.com`) and our own domains; hosts are compared by name or parent domain, never with paths. Never exclude `facebook.com` or `l.facebook.com`: Meta ad clicks arrive from them. A UTM on our own internal link is ignored.
- First touch: set if absent, 30 days (the landing-page default). Last touch: overwritten by each new external touch, 30 days; a direct visit never overwrites it ("last non-direct").
- OAuth: the "Continue with Google/Apple" endpoint snapshots both cookies into the `AuthStates` row it creates for the `state` value; the callback reads attribution from that row. Apple's `form_post` callback is a cross-site `POST` on which `SameSite=Lax` cookies are not sent, so the cookies cannot be relied on there.
- Email or phone verification: the pending signup row already holds the snapshot from the form submit; the link carries only its token, so opening it on another device keeps the source.
- Orders take the last touch at checkout start; revenue by campaign is computed from `Orders` and refunds, never from ad-platform numbers.
- Snapshots are `jsonb` plus extracted columns `FirstSource`, `FirstCampaign`, `LastSource`, `LastCampaign` for indexed grouping by Cairo day (`backend/data/time-zones.md`).

### Advanced — adds

- Server-side conversions (Meta Conversions API, Google Ads offline conversions) are sent from the outbox after the business fact commits, only for users with marketing consent (`frontend/cookie-consent-ui.md`), with the same `event_id` as any browser pixel event so the platform deduplicates, and with email or phone normalised and SHA-256 hashed, never in clear.
- App installs: the install referrer the app reports is client-supplied, stored with `Source = AppInstallReferrer` and `Verified = false`, reporting only.
- Multi-touch: an `AttributionTouches` table per anonymous id (capped at 20 touches) when the owner wants position-based reports.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ad click, leaves, returns by typing the address a week later, signs up | First touch and last touch are both the ad; the direct visit changed nothing |
| Customer pays on Paymob and returns to `/payment/return` | Referrer is an excluded host: no touch; the order keeps the touch from checkout start |
| Signup with Sign in with Apple (`form_post` callback) | Attribution read from the `AuthStates` row created at the start; the missing cookie on the callback does not matter |
| Verification link opened on a different phone the next day | The pending signup row already has the snapshot; the user's source is the original campaign |
| Signup body contains `"utm_source": "partner"` | Stripped by the schema; the snapshot comes only from the server's cookies |
| Someone shares `?utm_source=affiliate_x` links to claim a commission | Reported as that source; no money moves, because commissions come only from referral codes |
| `?utm_campaign=<script>alert(1)</script>` | Fails the character rule; not stored; the page renders normally |
| Marketing button on our own homepage links to `/pricing?utm_source=home` | Referrer is our domain: ignored; the visitor's real last touch stays |
| Visitor declined marketing cookies | Our own first-party attribution follows the consent rule the lawyer chose; no Conversions API event is sent |
| Signup on tenant B's white-label site with a cookie set on tenant A's domain | Cookies are per site domain, so A's cookie never reaches B; the snapshot is stored under B only |
| Data at 100×: 1M signups and 5M orders a year | Reports group the extracted columns with indexes `(TenantId, FirstSource, CreatedAt)`; daily rollups feed the dashboard, never a live scan of `jsonb` |
| Twice / parallel: signup submitted twice in one second | The idempotent signup creates one user; the snapshot is written with `COALESCE`, so the first value stays |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { getCookie, setCookie } from "hono/cookie"
import type { Context } from "hono"

const Keys = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "gclid", "fbclid", "ttclid"] as const
const SafeValue = /^[A-Za-z0-9_.\-]{1,100}$/

export function ParseTouch(Url: URL, Referer: string | undefined, OwnHosts: string[], ExcludedHosts: string[], Now: Date) {
  const RefHost = Referer ? URL.canParse(Referer) ? new URL(Referer).hostname : "" : ""
  if (RefHost && [...OwnHosts, ...ExcludedHosts].some((H) => RefHost === H || RefHost.endsWith(`.${H}`))) return null
  const Touch: Record<string, string> = {}
  for (const K of Keys) {
    const V = Url.searchParams.get(K)?.trim()
    if (V && SafeValue.test(V)) Touch[K] = K === "utm_source" || K === "utm_medium" ? V.toLowerCase() : V
  }
  if (Object.keys(Touch).length === 0) return null
  return { ...Touch, Path: Url.pathname.slice(0, 200), At: Now.toISOString() }
}

export const CaptureTouch = async (C: Context, Next: () => Promise<void>) => {
  const Touch = ParseTouch(new URL(C.req.url), C.req.header("referer"), GetSetting<string[]>("Site.Hosts"), GetSetting<string[]>("Attribution.ExcludedHosts"), new Date())
  if (Touch) {
    const Value = JSON.stringify(Touch)
    const Options = { httpOnly: true, secure: true, sameSite: "Lax" as const, path: "/" }
    if (!getCookie(C, "Attribution")) setCookie(C, "Attribution", Value, { ...Options, maxAge: 30 * 86_400 })
    setCookie(C, "AttributionLast", Value, { ...Options, maxAge: 30 * 86_400 })
  }
  await Next()
}

const TouchSchema = z.record(z.string().max(20), z.string().max(200))

export function ReadAttribution(C: Context) {
  const Parse = (V: string | undefined) => { try { return V ? TouchSchema.parse(JSON.parse(V)) : null } catch { return null } }
  return { First: Parse(getCookie(C, "Attribution")), Last: Parse(getCookie(C, "AttributionLast")) }
}

export async function StartOAuth(C: Context, TenantId: string, Provider: "google" | "apple") {
  const State = randomBytes(32).toString("base64url")
  const Attribution = ReadAttribution(C)
  await Db.insert(AuthStates).values({ TenantId, StateHash: createHash("sha256").update(State).digest("hex"), Provider, Attribution, ExpiresAt: new Date(Date.now() + 600_000) })
  return C.redirect(OAuthUrl(Provider, State))
}

export const SnapshotOnUser = (Tx: TTx, TenantId: string, UserId: string, A: { First: Record<string, string> | null; Last: Record<string, string> | null }) =>
  Tx.update(Users).set({
    Attribution: sql`COALESCE(${Users.Attribution}, ${JSON.stringify(A)}::jsonb)`,
    FirstSource: sql`COALESCE(${Users.FirstSource}, ${A.First?.utm_source ?? null})`,
    FirstCampaign: sql`COALESCE(${Users.FirstCampaign}, ${A.First?.utm_campaign ?? null})`,
  }).where(and(eq(Users.TenantId, TenantId), eq(Users.Id, UserId)))
```

Cookies are re-validated with `TouchSchema` when read, because the browser can send anything; even valid values are only what the visitor's URL said, which is why UTM never pays. Hono's `setCookie` URI-encodes the JSON, the same format the landing-page action decodes. The OAuth callback loads the `AuthStates` row by the hashed `state`, checks expiry, deletes it, and passes its `Attribution` to `SnapshotOnUser` inside the signup transaction. `ParseTouch` was run in Bun 1.4: a Facebook ad URL with `utm_campaign=<script>` keeps `utm_source=facebook` and `gclid` and drops the campaign; a Paymob return and our own homepage link give `null`; a WhatsApp link with no `Referer` is a touch.

## Verify

- [ ] `[M]` A signup request body with UTM fields stores none of them.
- [ ] `[M]` Visiting with UTM, then signing up a week later, stores the original campaign.
- [ ] `[S]` Returning from the payment gateway does not change the order's attribution.
- [ ] `[S]` An Apple sign-in signup keeps its campaign although the callback carries no cookie.
- [ ] `[S]` A second signup submit does not change the stored snapshot.
- [ ] `[A]` A Conversions API event is sent once per order, with the pixel's `event_id`, and only for consenting users.

## Pitfalls

- **UTM in hidden form fields** → anyone edits their own source, reports lie → cookies set by the server.
- **Every request overwrites the touch** → payment gateways and Google sign-in become the top "sources" → excluded referrers, last non-direct.
- **Reading cookies on the OAuth callback** → Apple's form post drops them → snapshot at OAuth start.
- **Commission by `utm_source`** → anyone claims the partner's money → referral codes only.

## Related

`frontend/landing-pages.md` · `domains/growth/referrals-affiliates.md` · `frontend/cookie-consent-ui.md` · `backend/reporting/funnels.md` · `backend/reporting/event-tracking.md` · `security/personal-data.md`
