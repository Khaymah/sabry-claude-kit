# Route protection in middleware

- **Situation:** writing or reviewing `middleware.ts` (`proxy.ts` in Next 16): which paths it covers, what it may check, combining locale and auth redirects, API routes getting HTML redirects, redirect loops on `/login`, forwarding headers to server code, "is middleware enough to protect the admin pages", the `x-middleware-subrequest` bypass.
- **Skip when:** the app has no middleware and protects pages only with server checks (valid; add middleware only for the redirect experience). The login screens, refresh flow and role-based UI: `frontend/auth-ui.md`; this file covers the middleware itself.
- **Decision:** middleware is a fast routing filter, never the security boundary: it matches every path except static assets and an explicit public list, does an optimistic check of the session cookie with no database or network call, redirects pages to `/login?Next=` and answers API paths with `401 AUTH_REQUIRED` JSON (the auth endpoints under `/api/auth` stay public so login and refresh can run), and strips client-sent internal headers before forwarding; every page, route handler and server action re-checks the session, permission and tenant on its own. Path lists, cookie names and the error shape are defaults when the project has none; the server-side re-check, the patched Next version and header stripping stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Cookie presence check, allow-by-default matcher, public list, server re-check |
| Standard | Signed session token verified in middleware, API vs page responses, locale and auth in one chain, no redirect loops |
| Advanced | Tenant custom domains, maintenance mode, CSP nonce per request, several apps behind one host |

## Rules

### Minimum — always, never cut

- Run a Next version patched for CVE-2025-29927 (15.2.3+, 14.2.25+, 13.5.9+, 12.3.5+); Nginx also drops the header with `proxy_set_header x-middleware-subrequest "";`.
- The matcher covers everything except static files (`_next/static`, `_next/image`, `favicon.ico`, `robots.txt`); public pages are an explicit list matched by whole segment (`/login` and `/login/…`, never `/login-admin`). A new route is protected by default; never a matcher that lists the protected paths.
- No database query, no `fetch` to the auth service, no heavy work: middleware runs on every navigation, prefetch and server action call.
- Every protected page, route handler and server action calls the server check (`RequireUser`, `frontend/auth-ui.md`), whatever middleware did. Server actions are POSTs to the page's path, so a matcher gap leaves them unguarded except for that check.
- Delete inbound internal headers (`x-user-id`, `x-tenant-id`, `x-user-role`) before forwarding with `NextResponse.next({ request: { headers } })`; server code reads identity from the session cookie, never from a header a client can set.
- The `Next` target passes `SafeNext` (same-origin path only, `security/open-redirect.md`).

### Standard — adds

- A signed session token (JWT) is verified for signature, algorithm and expiry with `jose`'s `jwtVerify`, key imported once at module load; an opaque session id gets only a presence check (validating it needs the database, which belongs to the server layer).
- Paths under `/api/` answer `401 AUTH_REQUIRED` JSON in the project's error shape (`backend/api/error-format.md`, the code `backend/auth/rbac.md` uses), never a `307` to the login HTML that `fetch` silently follows. `/api/auth/*` (login, refresh, logout) is on the public list: with an expired session token the refresh call must still reach its handler.
- A signed-in user who opens `/login` goes to the home page; `/login` itself is never redirected to `/login` (no loop).
- One `middleware` function composes the steps in a fixed order: skip assets → locale (`frontend/rtl-i18n.md` allow-list) → auth → headers. Only one middleware file exists per app.
- Role checks in middleware only choose a redirect (staff opening `/admin` → `/`); the page still enforces the permission and shows the no-access state on `403`.
- Keep the code to Web APIs (`crypto`, `TextEncoder`, `jose`): `middleware.ts` runs on the Edge runtime unless it opts into Node (stable from 15.5); Next 16 renames it `proxy.ts`, which runs on Node only (a `runtime` option there throws). Follow the project's version.

### Advanced — adds

- Custom tenant domains: `Host` is looked up in an allow-list held in memory and refreshed at most every 60 s; an unknown host gets `404`; the resolved tenant is forwarded as a hint that the server compares with the session's tenant.
- Per-request CSP nonce generated in middleware and passed through a request header (`security/headers-cors-csrf.md`).
- Maintenance mode from a flag read by the same cached refresh, returning `503` with `Retry-After` for non-admin paths.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker sends `x-middleware-subrequest: middleware` to skip middleware | Patched Next ignores it and Nginx strips it; even if skipped, the page's `RequireUser` redirects and no data is rendered |
| Attacker sends `x-tenant-id: <other tenant>` with a valid session | Header deleted in middleware; server uses the session tenant; another tenant's order id → `404` |
| New page `/reports/vat` added without touching middleware | Protected: allow-by-default matcher; anonymous request → `/login?Next=%2Freports%2Fvat` |
| `/LOGIN`, `/login-admin`, `/login/../admin` | Not on the public list as whole segments → treated as protected (fails closed); `/admin` still needs the server check |
| `fetch("/api/orders")` with an expired session | `401` JSON with `AUTH_REQUIRED`; the client runs its single `RefreshOnce()` (`POST /api/auth/refresh`, public, so middleware lets it through) and retries once (`frontend/auth-ui.md`), never parses a login page |
| Expired session token on a full page load (tab idle past the token lifetime) | Treated as signed out: `307` to `/login?Next=…`; the login page may call `RefreshOnce()` first and go straight to `SafeNext(Next)` when the refresh cookie is still valid |
| `SESSION_JWT_SECRET` missing in production | Module load throws; the app fails to start instead of verifying against the string `"undefined"` |
| Token signed with `alg: none` or HS256 forged with a public key | `jwtVerify` with `algorithms: ["HS256"]` rejects it; treated as signed out |
| Data at 100×: 2,000 requests/s including prefetches | Assets excluded by the matcher; one in-memory HMAC check per request (well under 1 ms), no I/O; p95 overhead stays under 5 ms |
| Twice / parallel: 10 tabs reopen with an expired session | Each redirects once to `/login?Next=…`; `/login` is public, so no loop; after login each tab returns to its own `Next` |
| Server action called directly by `curl` without a cookie | Middleware redirect does not matter to `curl`; the action's own check returns `{ Ok: false, Code: "UNAUTHENTICATED" }` and writes nothing |

## Example — Standard, Next.js middleware + jose

```ts
import { NextResponse, type NextRequest } from "next/server"
import { jwtVerify, type JWTPayload } from "jose"

const PublicPaths = ["/login", "/forgot-password", "/reset-password", "/api/auth"]
const InternalHeaders = ["x-user-id", "x-tenant-id", "x-user-role"]
const Secret = process.env.SESSION_JWT_SECRET
if (!Secret || Secret.length < 32) throw new Error("SESSION_JWT_SECRET missing or short")
const SessionKey = new TextEncoder().encode(Secret)

const IsPublic = (Path: string) => PublicPaths.some((P) => Path === P || Path.startsWith(P + "/"))

async function ReadSession(Token: string | undefined): Promise<JWTPayload | null> {
  if (!Token) return null
  try {
    const { payload } = await jwtVerify(Token, SessionKey, { algorithms: ["HS256"] })
    return payload
  } catch {
    return null
  }
}

export async function middleware(Request: NextRequest) {
  const Path = Request.nextUrl.pathname
  const Forwarded = new Headers(Request.headers)
  for (const Name of InternalHeaders) Forwarded.delete(Name)
  const Session = await ReadSession(Request.cookies.get("Session")?.value)
  if (!Session && !IsPublic(Path)) {
    if (Path.startsWith("/api/")) {
      return NextResponse.json({ Success: false, Error: { Code: "AUTH_REQUIRED", Message: "Sign in required" } }, { status: 401 })
    }
    const Url = new URL("/login", Request.url)
    Url.searchParams.set("Next", Path + Request.nextUrl.search)
    return NextResponse.redirect(Url)
  }
  if (Session && Path === "/login") return NextResponse.redirect(new URL("/", Request.url))
  return NextResponse.next({ request: { headers: Forwarded } })
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml).*)"] }
```

The `Message` comes from the API's catalog in a real project; clients switch on `Code`. In Next 16 rename the file to `proxy.ts` and the function to `proxy`. Public API endpoints (webhooks, health) are added to `PublicPaths` explicitly. Other stacks: SvelteKit `hooks.server.ts` and Remix loaders play the same role; the re-check per handler is unchanged.

## Verify

- [ ] `[M]` `curl -H "x-middleware-subrequest: middleware" /admin` with no cookie: redirect or 401, no data.
- [ ] `[M]` Add a dummy page: it is protected without editing middleware.
- [ ] `[M]` Every protected page, route handler and server action calls the server check (grep `RequireUser`).
- [ ] `[S]` `fetch("/api/…")` without a session returns JSON `401`, not HTML.
- [ ] `[S]` A tampered or `alg: none` token is treated as signed out.
- [ ] `[S]` Signed in, `/login` goes home; signed out, no redirect loop.
- [ ] `[A]` Unknown `Host` gets `404`; a maintenance flag returns `503` with `Retry-After`.

## Pitfalls

- **Middleware as the only guard** → matcher gaps, direct action calls and the subrequest bypass expose data → server re-check.
- **Matcher listing protected paths** → every new route starts public → allow-by-default with a public list.
- **Database or auth API call in middleware** → latency on every asset and prefetch, outages take the whole site down → signed token or presence check.
- **Trusting forwarded identity headers** → a client sets them itself → delete inbound, read the session.

## Related

`frontend/auth-ui.md` · `frontend/nextjs-app-router-structure.md` · `security/open-redirect.md` · `security/headers-cors-csrf.md` · `security/jwt-pitfalls.md` · `backend/auth/sessions.md`
