# White-label and custom domains

- **Situation:** "each client wants their own logo and colours", the app on the client's domain (`portal.clinic.com`), branded emails and PDFs, a subdomain per tenant (`acme.ourapp.com`), "the custom domain shows the wrong company".
- **Skip when:** one brand for everyone; or a separate deployment per client.
- **Decision:** the tenant is resolved from the request host through a verified `TenantDomains` table (exact match, lower-cased, one owner per verified host), never from a header or path the client controls alone; a custom domain is used only after DNS ownership is verified and a certificate is issued; branding is validated data (`TenantBranding`) rendered through escaped tokens, never raw CSS or HTML from the tenant. Names, statuses and codes below are defaults when the project has none; the owner's rules and existing code win. Host-to-tenant isolation, session scoping per host and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Logo, colours and name per tenant in the app and emails |
| Standard | Subdomains per tenant, custom domains with automatic TLS, branded emails from the tenant's name, branded PDFs |
| Advanced | Tenant sending domains for email, mobile apps per brand, fully hidden platform brand, reseller hierarchies |

## Rules

### Minimum — always, never cut

- `TenantBranding(TenantId, DisplayName, LogoFileId, PrimaryColor, AccentColor, …)`; colours validated as `#RRGGBB` and checked for contrast against text (WCAG AA, `frontend/accessibility.md`); otherwise `422`.
- Logos are uploads with type and size limits, re-encoded, served from our storage (`backend/files/uploads.md`); SVG is sanitised or refused.
- Branding renders through CSS variables and escaped text; tenants never inject raw CSS, HTML or scripts (`security/injection.md`).
- After login the session's tenant is the authority; a host that resolves to another tenant than the session → `404` or a redirect to sign in on the right host, never data of either.

### Standard — adds

- `TenantDomains(Id, Host, TenantId, StoreId, Kind = subdomain|custom, Status = pending|verified|active|failed, VerificationToken)` with partial unique `Host WHERE "Status" IN ('verified', 'active')` plus unique `(TenantId, Host)` (`domains/saas/custom-domains-ssl.md`), so a pending claim never blocks the real owner; nullable `StoreId` points a host at one store of a multi-store tenant (`domains/commerce/multi-store-multi-currency.md`), so stores need no host table of their own; hosts are lower-cased, punycode-normalised, without port or trailing dot.
- Tenant resolution per request: exact `Host` lookup among `active` rows (cached with short TTL and invalidated on change, `backend/reliability/caching.md`); unknown hosts are cached negatively too, so random `Host` headers cannot turn every request into a database read; unknown host → `404` page with no tenant data, never a default tenant.
- Custom domain flow: tenant adds host → we show a CNAME target and a TXT token → a job verifies DNS (retries for up to 72 h) → certificate issued on demand (Caddy on-demand TLS with an `ask` endpoint that only approves `verified` hosts, or the edge provider's API) → `active`.
- Cookies are host-only (no `Domain=` attribute shared across tenant subdomains), so a session on one tenant's host is not sent to another's (`backend/auth/sessions.md`, `security/headers-cors-csrf.md`). CORS and OAuth redirect URIs are checked against the tenant's active hosts.
- Reserved subdomains (`www`, `api`, `admin`, `app`, `mail`, `status`) and look-alikes of our brand are refused.
- Emails use the tenant's display name and reply-to; the `From` address stays on our verified domain until the tenant's sending domain is verified (SPF, DKIM) (`domains/messaging/email.md`).
- Links in emails, PDFs and password resets are built from the tenant's primary active host, not from the request's `Host` header (host-header injection).
- Removing or changing a custom domain: the old host stops resolving immediately; its certificate is not renewed; sessions on it end.

### Advanced — adds

- Per-tenant sending domains with DKIM keys we generate; warm-up and bounce monitoring per domain.
- Branded mobile builds from the same codebase with per-brand config.
- Resellers who brand sub-tenants, with the domain and branding inherited unless overridden.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request with `Host: Portal.Clinic.com.` | Normalised to `portal.clinic.com`; matches the active row |
| Request with a host not in the table (someone pointed their DNS at us) | `404` page, no tenant branding, no certificate issued (the `ask` endpoint refuses) |
| Tenant B adds a domain that tenant A already uses | `409 DOMAIN_TAKEN`; ownership dispute goes to support with DNS proof |
| Tenant adds `acme.ourapp.com` style host that is reserved or ours | `422 DOMAIN_RESERVED` |
| DNS CNAME added but TXT not yet propagated | Stays `pending`; verification job retries with backoff; after 72 h → `failed` with the reason shown |
| User logged in on `a.ourapp.com` opens `b.ourapp.com` | No cookie sent there (host-only); sign-in required; never sees tenant A's data |
| Password reset requested via a forged `Host` header | Link uses the tenant's stored primary host, not the request header |
| Primary colour `#FFFFFF` with white text | `422` contrast failure, or an auto-chosen text colour if the owner prefers |
| Old tenants with a slug but no `TenantDomains` row | Migration creates the subdomain row as `active`; resolution has one path |
| Data at 100×: 50k custom domains | Host lookup is a cached unique-index read; certificates issued on demand, renewed by the TLS layer, not one cron per domain |
| Twice / parallel: two tenants claim the same host at the same moment | Both pending claims insert; the partial unique index on verified/active hosts lets one verification win; the other ends `failed` with `DOMAIN_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const NormaliseHost = (Raw: string) => (Raw.length > 260 ? "" : domainToASCII(Raw.split(":")[0].replace(/\.$/, "").toLowerCase()))

export const ResolveTenant = createMiddleware(async (C, Next) => {
  const Host = NormaliseHost(C.req.header("host") ?? "")
  const Domain = await CachedActiveDomain(Host)
  if (!Domain) return C.notFound()
  const Session = C.get("Session")
  if (Session && Session.TenantId !== Domain.TenantId) return C.redirect(`https://${Domain.Host}/login`)
  C.set("TenantId", Domain.TenantId)
  await Next()
})

app.get("/internal/tls-ask", async (C) => {
  const Host = NormaliseHost(C.req.query("domain") ?? "")
  const [Row] = await db.select({ Id: TenantDomains.Id }).from(TenantDomains)
    .where(and(eq(TenantDomains.Host, Host), inArray(TenantDomains.Status, ["verified", "active"])))
  return Row ? C.body(null, 200) : C.body(null, 404)
})
```

The `tls-ask` route is reachable only from the TLS proxy (internal network or a shared secret).

## Verify

- [ ] `[M]` Branding with `<script>` in the name renders as text; invalid colours return 422.
- [ ] `[S]` An unknown host gets a 404 and no certificate.
- [ ] `[S]` A session cookie from tenant A's host is not sent to tenant B's host.
- [ ] `[S]` Reset links use the stored host even when the request `Host` is forged.
- [ ] `[A]` Emails from a tenant's verified sending domain pass SPF and DKIM.

## Pitfalls

- **Resolving the tenant from `X-Tenant` header or a query param** → any user switches tenant → verified host table plus session.
- **Wildcard certificate requests for any host** → certificate abuse and rate-limit bans → `ask` endpoint with verified hosts.
- **Cookie `Domain=.ourapp.com`** → sessions leak across tenant subdomains → host-only cookies.

## Related

`backend/data/multi-tenancy.md` · `domains/saas/tenant-onboarding.md` · `domains/messaging/email.md` · `devops/nginx-tls.md` · `backend/auth/sessions.md` · `security/headers-cors-csrf.md`
