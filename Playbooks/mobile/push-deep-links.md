# Deep links and opening the app from a push

- **Situation:** tapping a notification opens the right screen, links in email, SMS or WhatsApp that open the app, Universal Links / App Links, "the link opens the browser not the app", a push for an order that was deleted, opening a link while logged out or on another account.
- **Skip when:** device tokens, sending, dedupe and invalid-token cleanup: `domains/messaging/push.md`. This file covers what happens when the link is opened.
- **Decision:** every link into the app is an HTTPS URL on our own domain (`https://app.example.com/t/<tenant>/orders/<id>`) registered as Universal Links and App Links with a web fallback; the app parses it against its own route allow-list, then authenticates, switches to the link's tenant if the user belongs to it, and loads the target through the API, which enforces tenant, scope and existence. Nothing is rendered from the push or link payload.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Push taps open a screen by route; signed-out and missing-item cases handled |
| Standard | Universal Links and App Links, links from email and SMS, multi-account, web fallback |
| Advanced | Signed one-action links without login, white-label domains per tenant |

## Rules

### Minimum — always, never cut

- The app parses links with a route allow-list (path pattern plus id format); anything else opens home with a message. Never open an arbitrary URL from a payload in a webview or the browser.
- A push's `data.Link` carries the path only (`/t/<tenant>/orders/<id>`, as `domains/messaging/push.md` sends it); the app resolves it against its own host and runs the same allow-list as for a full HTTPS link.
- Links carry ids only: no tokens, personal data or amounts. Links end up in notification history, SMS logs and screenshots. Password-reset and magic links follow `backend/auth/password-reset.md`.
- On open, the target is fetched from the API with the current session; `404` and `403` show the same "no longer available" screen with a way back.
- Signed out: store the pending link (memory or secure storage, expires after 10 minutes), go to login, then open the link; discard it if a different account signs in and the API says `404`.
- With app lock or biometric lock enabled, the app unlocks first, then navigates; no content is drawn behind the lock.

### Standard — adds

- `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` are served from our domain over HTTPS with `200`, `application/json` and no redirect, listing only app routes.
- Multi-tenant apps put the tenant in the path; if the user belongs to that tenant, the app asks to switch (or switches when only one session exists); if not, it shows the same "not available" screen.
- Every linked route has a web page fallback with the same auth, for users without the app; it offers the store link.
- Taps are handled on cold start, from background and in foreground; in foreground a banner appears and the app never navigates away from a form on its own.
- Navigation builds a back stack (list → detail), so "back" stays in the app.
- Tracking parameters (`utm_*`, `src`) are allow-listed, recorded, and stripped before routing.
- Push content was authorised at send time (`domains/messaging/push.md`); the open re-checks, because roles and records change in between.

### Advanced — adds

- One-action links without login ("confirm delivery" by SMS): HMAC-signed with expiry, single use, scoped to one action on one record; they never grant a session.
- White-label tenants with their own domains get them in the associated-domains entitlement and `assetlinks.json`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tap a push for an order deleted after the push was sent | API `404`; "no longer available" screen with a link to the list |
| Link to tenant B's order while signed in to tenant A, user is a member of both | Prompt to switch to B, then the order loads in B's context |
| Same link, user is not a member of B | "Not available" screen, identical to a deleted item |
| Signed out when tapping | Login, then the order opens; pending link expired after 10 minutes → home |
| Shared phone: a push for user A shown after user B signed in | Tap runs under B's session → "not available"; A's data never shown |
| Malformed id `/orders/abc'%20OR%201=1`, or `https://app.example.com/go?to=https://evil.example` | Route parse fails; home with a message; no API call and never a redirect outside our hosts |
| App not installed | The HTTPS link opens the web fallback page with a store link |
| Cold start from a push with app lock enabled | Unlock, then navigate |
| Push arrives while the user is filling a checkout form | Banner only; navigation on tap after confirming leave if the form is dirty |
| Old rows: links in emails sent before the tenant segment existed (`/orders/<id>`) | Still routed: the app resolves the order through the API in the current tenant, else "not available" |
| Data at 100×: promo push to 1M users, most tap within minutes | The promo target is a public, CDN-cached endpoint; personal targets go through the normal API with sends spread over minutes |
| Twice / parallel: two taps on the same notification, or two pushes for one order | The router ignores a route equal to the current top screen; one screen opens |

## Example — Standard, Bun + Hono (server) and TypeScript (app)

```ts
App.get("/.well-known/apple-app-site-association", (C) => C.json({
  applinks: { details: [{ appIDs: [`${Config.AppleTeamId}.${Config.BundleId}`], components: [{ "/": "/t/*/orders/*" }, { "/": "/t/*/invoices/*" }, { "/": "/orders/*" }] }] },
}))

App.get("/.well-known/assetlinks.json", (C) => C.json([{
  relation: ["delegate_permission/common.handle_all_urls"],
  target: { namespace: "android_app", package_name: Config.AndroidPackage, sha256_cert_fingerprints: Config.AndroidCertSha256 },
}]))

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
const ROUTES = [
  { Pattern: new RegExp(`^(?:/t/([a-z0-9-]{1,40}))?/orders/(${UUID})$`), Screen: "Order" },
  { Pattern: new RegExp(`^/t/([a-z0-9-]{1,40})/invoices/(${UUID})$`), Screen: "Invoice" },
] as const

export function ParseLink(Url: string) {
  let Parsed: URL
  try { Parsed = new URL(Url, `https://${Config.AppHosts[0]}`) } catch { return null }
  if (Parsed.protocol !== "https:" || !Config.AppHosts.includes(Parsed.host)) return null
  for (const R of ROUTES) {
    const M = R.Pattern.exec(Parsed.pathname)
    if (M) return { Screen: R.Screen, TenantSlug: M[1], Id: M[2] }
  }
  return null
}

export async function OpenLink(Url: string) {
  const Link = ParseLink(Url)
  if (!Link) return Navigate("Home", { Notice: "LinkNotSupported" })
  if (!Session.Current) return PendingLinks.Save(Url, 10 * 60_000).then(() => Navigate("Login"))
  if (Link.TenantSlug && Link.TenantSlug !== Session.Current.TenantSlug && !(await Session.SwitchTo(Link.TenantSlug))) return Navigate("NotAvailable")
  NavigateUnique(Link.Screen, { Id: Link.Id })
}
```

The detail screen loads its data through the API; a `404` or `403` renders `NotAvailable`. The base URL in `ParseLink` lets a path-only push link (`/t/acme/orders/<id>`) go through the same host and route checks; a full URL to another host still fails. Legacy `/orders/<id>` links (no tenant segment) match the optional group and load in the current tenant, where the API answers `404` if the order is not there. `NavigateUnique` skips the push when the same screen and id are already on top.

Other stacks: Expo Router and React Navigation `linking` config with the same allow-list; Flutter `go_router` with `redirect` for auth.

## Verify

- [ ] `[M]` A push for a deleted order opens "no longer available", not a crash or blank screen.
- [ ] `[M]` A link tapped while signed out opens its target after login.
- [ ] `[M]` An unknown path or foreign host opens home; nothing loads in a webview.
- [ ] `[S]` `curl -I https://<domain>/.well-known/apple-app-site-association` returns `200`, `application/json`, no redirect.
- [ ] `[S]` A link to another tenant the user belongs to switches context; a non-member sees "not available".
- [ ] `[A]` A signed one-action link works once and fails after expiry or reuse.

## Pitfalls

- **Custom scheme only (`myapp://`)** → any app can claim it, and email clients block it → HTTPS Universal Links and App Links.
- **Rendering from the push payload** → stale or another user's data on screen → fetch through the API.
- **Dropping the link at login** → users land on home and give up → pending link with expiry.
- **Different messages for "deleted" and "forbidden"** → confirms that records exist → one screen.

## Related

`domains/messaging/push.md` · `domains/messaging/notifications.md` · `backend/auth/rbac.md` · `backend/data/multi-tenancy.md` · `mobile/biometric-login.md` · `mobile/force-update.md`
