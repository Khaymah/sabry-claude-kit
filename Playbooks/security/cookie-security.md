# Cookie security beyond the session

- **Situation:** cookies for cart, language, theme, selected branch or tenant, A/B variant, consent, "remember this device"; a logged-in page served from the CDN cache to someone else; "Request Header Or Cookie Too Large" errors; sign-out that leaves cookies behind; an embedded widget on customers' sites that needs a cookie; a pentest says a cookie value can be edited.
- **Skip when:** the only cookie is the session cookie: its flags, rotation and scope are in `security/headers-cors-csrf.md`, `security/session-hijack-fixation.md` and `backend/auth/sessions.md`. Consent banners and their UI: `security/personal-data.md`.
- **Decision:** every cookie is declared once in a registry with its prefix, path, flags, lifetime and size, and set only through that registry; a cookie the browser holds is never trusted for authorization or prices (an opaque id to server state, or an HMAC-signed value that is still validated); responses that set cookies or depend on the session are never stored by a shared cache; and hostile cookies (tampered, oversized, malformed, duplicated) are ignored, never a `500`. Names and lifetimes are defaults when the project has none; no trust in client-held values and no shared caching of personal responses stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any site that sets a cookie: registry, flags on every cookie, no trusted values, no shared caching of cookie responses |
| Standard | Carts, tenant or branch switching, CDN in front, several cookies: signed client state, size budget, clean sign-out, old-cookie migration |
| Advanced | Embedded widgets on other sites, many subdomains, strict audits: partitioned cookies, CI check of `Set-Cookie` against the registry |

## Rules

### Minimum — always, never cut

- One registry module lists every cookie: name with `__Host-` prefix (or `__Secure-` when a narrower `Path` is needed), `Path`, `HttpOnly`, `SameSite`, `Max-Age`, purpose, and whether it is essential. Code calls the registry's setter, never `setCookie` with ad-hoc options.
- Every cookie is `Secure` and host-only (no `Domain`). `HttpOnly` unless front-end code must read it (theme, language); a cookie JS can read never holds anything an attacker could use.
- No authorization decision, price, role, discount, user id or tenant id is read from a cookie as truth. A cart cookie is an opaque random id; a "current tenant" or "current branch" cookie is a hint checked against the user's memberships on every request.
- Any response with `Set-Cookie`, or built from the session, sends `Cache-Control: private, no-store`; the CDN and Nginx are configured to bypass the cache for requests carrying the session cookie and never to cache a response with `Set-Cookie`. Do not rely on a CDN default.
- Unparseable, oversized or tampered cookies are treated as absent; the request continues as if the cookie were missing.
- Session cookies are never shared with tenant-authored content: no user HTML or scripts on subdomains of the app's domain (`domains/saas/white-label.md`).

### Standard — adds

- Client-held state that must survive without a server row (A/B variant, consent choice, "remember device" marker) is signed with HMAC (`setSignedCookie` / `getSignedCookie` in Hono) using a dedicated secret, carries its own expiry inside the value, and is still validated after the signature passes.
- Size budget: each cookie under 1 KB, all of our cookies together under 4 KB. JWTs or JSON blobs do not go into cookies; store an id.
- Every cookie has an explicit `Max-Age` (preferences 1 year, consent per the policy version, carts 30 days); none is left as a browser-session cookie by accident.
- Sign-out deletes each registry cookie with the same `Path` it was set with; a cookie set on `/api/v1/auth` is not deleted by a `Path=/` delete. `Clear-Site-Data: "cache", "storage"` may be sent; `"cookies"` clears every cookie of the whole registrable domain, including other apps on sibling subdomains, so it is used only when that is intended.
- Old cookie schemes (no prefix, `Domain=.example.com`) are listed in the registry as retired; the next response expires each with its old `Domain` and `Path`.
- Nginx keeps `large_client_header_buffers` at its default or modestly above; a `400` for oversized headers is answered with a static page telling the user how to clear cookies, and its rate is monitored.

### Advanced — adds

- A widget embedded on customers' sites that needs its own state uses `SameSite=None; Secure; Partitioned` with the `__Host-` prefix, so the cookie is kept per top-level site and cannot track users across sites.
- An end-to-end test collects every `Set-Cookie` header from the main flows and fails on any cookie or attribute not in the registry.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Logged-in dashboard response cached by the CDN, next visitor gets the first user's page and `Set-Cookie` | Prevented: the response is `private, no-store` and the CDN bypasses cache on the session cookie; a cached personal page is an incident |
| User edits `Role=admin` or `Discount=50` cookies | Ignored: those values are never read from cookies; the server's records decide |
| Signed A/B or consent cookie tampered with or expired | `getSignedCookie` returns `false` or the inner expiry has passed → treated as absent → a fresh value is issued |
| "Current tenant" cookie set to a tenant the user does not belong to | Membership check fails → the cookie is ignored and the user's default tenant is used; an API call with that tenant's resource id gets `404` |
| A sibling subdomain or an XSS sets 40 cookies of 4 KB on the parent domain (cookie bomb) | Requests exceed header limits → Nginx `400` with the clear-cookies page; prevented by keeping untrusted content off our subdomains; our own cookies stay under 4 KB |
| Malformed cookie value (`%E0%A4%A` bad percent-encoding) or two cookies with the same name | Parse failure → treated as absent, no `500`; `__Host-` names cannot be shadowed by a `Domain` cookie from a subdomain |
| Sign-out with a refresh cookie on `/api/v1/auth` and a cart cookie on `/` | Both deleted with their own paths; the refresh token is also revoked on the server (`backend/auth/sessions.md`) |
| Users still carrying an old `session` cookie with `Domain=.example.com` | The next response expires it with `Domain=.example.com; Path=/` and issues the `__Host-` cookie after sign-in |
| 100×: 5,000 requests/s | Cookie parsing and one HMAC check cost microseconds per request; the 4 KB budget keeps inbound cookie traffic under 20 MB/s instead of growing with every new feature |
| Twice / parallel: two tabs send their first request at the same moment and both assign an A/B variant | Both responses set the signed `__Host-Variant`; the browser keeps the last; the variant is derived from a hash of the visitor id and experiment, so both carry the same value and the user never flips |

## Example — Standard, Bun + Hono

```ts
import { setCookie, deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie"

type TCookieSpec = { Name: string; Path: string; HttpOnly: boolean; MaxAge: number; Signed: boolean }

export const Cookies = {
  Cart: { Name: "__Host-Cart", Path: "/", HttpOnly: true, MaxAge: 30 * 86_400, Signed: false },
  Locale: { Name: "__Host-Locale", Path: "/", HttpOnly: false, MaxAge: 365 * 86_400, Signed: false },
  Variant: { Name: "__Host-Variant", Path: "/", HttpOnly: true, MaxAge: 90 * 86_400, Signed: true },
} satisfies Record<string, TCookieSpec>

const Retired = [{ Name: "session", Domain: ".example.com", Path: "/" }, { Name: "cart", Domain: ".example.com", Path: "/" }]

const Options = (S: TCookieSpec) => ({ path: S.Path, httpOnly: S.HttpOnly, secure: true, sameSite: "Lax" as const, maxAge: S.MaxAge })

export async function SetRegistered(C: Context, S: TCookieSpec, Value: string) {
  if (Value.length > 1_000) throw new Error(`cookie ${S.Name} over budget`)
  if (S.Signed) return setSignedCookie(C, S.Name, `${Value}.${Date.now() + S.MaxAge * 1000}`, Config.CookieSigningSecret, Options(S))
  setCookie(C, S.Name, Value, Options(S))
}

export async function ReadSigned(C: Context, S: TCookieSpec) {
  const Raw = await getSignedCookie(C, Config.CookieSigningSecret, S.Name).catch(() => false)
  if (!Raw) return null
  const Cut = Raw.lastIndexOf(".")
  const Expires = Number(Raw.slice(Cut + 1))
  return Cut > 0 && Number.isFinite(Expires) && Expires > Date.now() ? Raw.slice(0, Cut) : null
}

export const NoSharedCache = createMiddleware(async (C, Next) => {
  await Next()
  if (C.res.headers.has("Set-Cookie") || C.get("UserId")) C.header("Cache-Control", "private, no-store")
})

export function SignOutCookies(C: Context) {
  for (const S of Object.values(Cookies)) deleteCookie(C, S.Name, { path: S.Path, secure: true })
  for (const R of Retired) deleteCookie(C, R.Name, { path: R.Path, domain: R.Domain, secure: true })
}
```

`Variant` values are validated against the experiment's list after `ReadSigned`; an unknown variant is treated as absent. `CookieSigningSecret` is its own secret, not the JWT key (`security/secrets.md`). The cart id is a random 128-bit value; the cart row also carries `UserId` and `TenantId` once the user signs in, and every read filters by them. Nginx does not cache a proxied response with `Set-Cookie` unless `proxy_ignore_headers Set-Cookie` is set, so never set it; to bypass the cache for signed-in requests, use `map $http_cookie $SkipCache { default 0; "~__Host-Session=" 1; }` with `proxy_cache_bypass $SkipCache; proxy_no_cache $SkipCache;` (Nginx variable names cannot contain `-`, so `$cookie___Host-Session` does not work).

Other stacks: Express `cookie-parser` with a secret and `res.cookie(…, { signed: true })`; Laravel encrypts cookies by default (`EncryptCookies`), which still does not make them trusted for prices or roles.

## Verify

- [ ] `[M]` Every `Set-Cookie` in a full sign-in, browse, cart and sign-out run has `Secure`, no `Domain`, and a name from the registry.
- [ ] `[M]` A response with `Set-Cookie` never comes back with a CDN cache `HIT` header.
- [ ] `[M]` Sending `Cookie: __Host-Cart=%E0%A4%A` returns a normal page, not 500.
- [ ] `[S]` Editing one character of the signed variant cookie yields a fresh variant.
- [ ] `[S]` After sign-out, no registry cookie remains in DevTools, including path-scoped ones.
- [ ] `[A]` The E2E cookie check fails when a cookie not in the registry is added.

## Pitfalls

- **`Cache-Control: public` on HTML that greets the user by name** → strangers see each other's pages and sessions → `private, no-store` and CDN bypass.
- **Price or role in a cookie "because it's signed"** → a signed old value replays a stale price or role → server state.
- **Deleting a cookie without its original `Path`/`Domain`** → it survives sign-out → delete with the same attributes.
- **`Clear-Site-Data: "cookies"` on sign-out** → logs the user out of every app on the domain → clear only what you own.

## Related

`security/headers-cors-csrf.md` · `security/session-hijack-fixation.md` · `backend/auth/sessions.md` · `security/personal-data.md` · `devops/cloudflare-ddos-waf.md` · `devops/nginx-tls.md` · `domains/saas/white-label.md`
