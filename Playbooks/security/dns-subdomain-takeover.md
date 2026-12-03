# DNS and subdomain takeover

- **Situation:** a bug-bounty report "I took over staging.example.com", an old CNAME to a deleted Vercel, Netlify, GitHub Pages or S3 site, an A record to a VPS we gave back, tenants with custom domains (`shop.client.com`) who left, tenant subdomains reused by a new tenant, "who owns these DNS records?".
- **Skip when:** the project has no domain of its own (runs on the provider's default host only). Custom-domain onboarding and certificates: `domains/saas/white-label.md`; TLS on Nginx: `devops/nginx-tls.md`.
- **Decision:** every DNS record lives in one inventory in the repo with its owner and the resource it points to; a resource is never deleted before the record that points to it; a weekly job resolves every record and alerts on a target that is gone; and a tenant's custom domain is served only while a tenant-specific TXT token proves control, re-checked daily, so DNS pointing at us is never proof of ownership. Intervals and codes are defaults when the project has none; delete-record-first and per-claim TXT proof stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any owned domain: inventory, record-before-resource order, no wildcard to third parties, host-only cookies |
| Standard | Several environments or providers, or tenant custom domains: weekly dangling check, daily tenant re-verification, slug quarantine |
| Advanced | Thousands of tenant domains or a security-reviewed client: CAA records, DNS change audit, monitoring of certificate transparency logs |

## Rules

### Minimum — always, never cut

- One inventory file (`infra/dns.ts` or the provider's zone exported to the repo): name, type, target, owner, purpose, and the resource id it points to. A record not in the inventory is a finding.
- Teardown order: remove the DNS record, wait for its TTL, then delete the app, bucket, Pages site or VPS. Never the other way round.
- No wildcard record (`*.example.com`) pointing at a third-party platform; wildcards point only at our own servers, which answer `404` for unknown hosts.
- When a VPS or elastic IP is released, every `A`/`AAAA` record to it is removed first: the provider hands that IP to the next customer.
- Subdomain delegations (`NS` for `dev.example.com`) are removed before the delegated zone is deleted; a dangling `NS` lets anyone who recreates that zone own the whole subdomain.
- Blast radius stays small even after a takeover: session cookies are host-only (`security/session-hijack-fixation.md`), CORS, CSP and OAuth redirect lists name exact hosts, never `*.example.com` (`security/headers-cors-csrf.md`).
- DNS provider accounts use 2FA, and only named people hold access; DNS edits are a change with a reviewer.

### Standard — adds

- A weekly job resolves each inventory record: `CNAME` targets that return `NXDOMAIN`, `NS` that answer `SERVFAIL` or `REFUSED`, `A` records to IPs not in our provider's list, and HTTP fingerprints of unclaimed platform pages ("NoSuchBucket", "There isn't a GitHub Pages site here") alert as high severity; the record is fixed within one working day.
- Tenant custom domains: each claim gets its own random TXT token at `_verify.<host>`; the domain goes `Active` only after the TXT matches and the host resolves to us. A daily job re-checks; three failed days in a row → `Inactive`, the certificate `ask` endpoint refuses it, and the tenant is emailed.
- A host can be `Verified` or `Active` for only one tenant (partial unique index). A new claim never inherits an old tenant's verification.
- Tenant subdomain slugs (`acme.app.example.com`) of a departed tenant are quarantined 90 days and then reissued only by an admin, so phishing on a trusted name or stale links into a new tenant's site do not happen.
- Host input is validated at the edge: lowercase, punycode (IDN converted with `domainToASCII`), at most 253 characters, labels of 1–63 characters, no IP literals, not one of our own apex domains.

### Advanced — adds

- `CAA` records name only the certificate authorities we use; it does not stop a takeover by a platform that issues its own certificates, so it is a layer, not the fix.
- Certificate transparency monitoring (an alert on any new certificate for our domains) catches a takeover that issued a certificate.
- DNS changes go through the provider's API from CI with the inventory as the source, and the diff is reviewed like code.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `staging.example.com` CNAME to a Vercel project that was deleted last month | Weekly job sees the platform's unclaimed fingerprint → alert; record removed the same day; a postmortem item for the teardown order |
| `old.example.com` A record to an IP we released when we moved VPS | The IP is not in our provider list → alert; record removed before anyone else's site answers on it |
| `dev.example.com` NS delegated to a DNS zone that was deleted at the provider | `SERVFAIL`/`REFUSED` from the delegated servers → alert; the NS records are removed |
| Tenant A verified `shop.client.com`, cancelled; the client's CNAME still points to us; tenant B adds the same host | B gets its own TXT token; without it the host stays `Pending` for B and serves nothing; A's verification does not carry over |
| A tenant's custom domain now points elsewhere | After three daily failures → `Inactive`; no certificate renewal, requests for that host get our generic `404` page |
| Tenant B calls `DELETE /domains/{id}` with tenant A's domain id | The query carries B's `TenantId`, matches nothing → `404`; A's domain is untouched |
| Host input `shop.client.com.` , `SHOP.client.com`, `xn--` forms, a 300-character name, `127.0.0.1`, or our own `app.example.com` | Trailing dot removed and lowercased; IDN stored as punycode; the rest → `400 VALIDATION_FAILED` with `Details` on `Host` |
| An existing wildcard `*.example.com` CNAME to a hosting platform found during the audit | Replaced by explicit records for the names in use before anything else ships |
| 100×: 20,000 tenant domains re-checked daily | Keyset batches of 500 by `Id`, 20 DNS lookups in parallel with a 5 s timeout, spread across the day; one `UPDATE` per batch for statuses; a provider DNS outage (over 20% failing) pauses the job instead of deactivating everyone |
| Twice / parallel: two tenants verify the same host at the same moment (the owner added both TXT values) | The partial unique index on `Host` for `Verified`/`Active` lets one win; the other gets `409 DOMAIN_TAKEN` |

## Example — Standard, Bun + Drizzle

```ts
import { Resolver } from "node:dns/promises"
import { domainToASCII } from "node:url"

const Dns = new Resolver({ timeout: 5_000, tries: 2 })

export function ParseHost(Raw: string) {
  const Host = domainToASCII(Raw.trim().replace(/\.$/, "").toLowerCase())
  const Labels = Host.split(".")
  const Ok = Host.length > 0 && Host.length <= 253 && Labels.length >= 2
    && Labels.every((L) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(L))
    && !/^\d+$/.test(Labels.at(-1)!) && !OwnApexDomains.some((D) => Host === D || Host.endsWith(`.${D}`))
  if (!Ok) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Host", Code: "invalid_host" }])
  return Host
}

export async function VerifyClaim(TenantId: string, DomainId: string) {
  const [Claim] = await db.select().from(TenantDomains)
    .where(and(eq(TenantDomains.TenantId, TenantId), eq(TenantDomains.Id, DomainId)))
  if (!Claim) throw new AppError("DOMAIN_NOT_FOUND", 404)
  const Txt = (await Dns.resolveTxt(`_verify.${Claim.Host}`).catch(() => [])).map((Chunks) => Chunks.join(""))
  if (!Txt.includes(Claim.VerifyToken)) return { Status: "Pending" as const }
  try {
    await db.update(TenantDomains).set({ Status: "Verified", VerifiedAt: sql`now()`, FailedChecks: 0 })
      .where(and(eq(TenantDomains.TenantId, TenantId), eq(TenantDomains.Id, DomainId), eq(TenantDomains.Status, "Pending")))
  } catch (Err) {
    if (IsUniqueViolation(Err)) throw new AppError("DOMAIN_TAKEN", 409)
    throw Err
  }
  return { Status: "Verified" as const }
}

export const TenantDomains = pgTable("TenantDomains", {
  ...BaseColumns,
  TenantId: uuid("TenantId").notNull(),
  Host: text("Host").notNull(),
  VerifyToken: text("VerifyToken").notNull(),
  Status: text("Status").notNull().default("Pending"),
  FailedChecks: integer("FailedChecks").notNull().default(0),
  VerifiedAt: timestamp("VerifiedAt", { withTimezone: true }),
}, (T) => [
  uniqueIndex("TenantDomainsOwnedHost").on(T.Host).where(sql`${T.Status} IN ('Verified', 'Active')`),
  index("TenantDomainsTenant").on(T.TenantId, T.Host),
])
```

`VerifyToken` is 32 random bytes in base64url, made per claim. The daily re-check uses the same TXT lookup, increments `FailedChecks`, and moves a domain to `Inactive` at 3. The weekly dangling check for our own records loops over the inventory with `resolveCname`, `resolve4` and `resolveNs` plus one HTTPS `GET` per web host.

Other stacks: Cloudflare for SaaS custom hostnames uses its own TXT/HTTP validation; keep the per-tenant claim and the daily re-check on our side anyway.

## Verify

- [ ] `[M]` Every record in the live zone is in the inventory, and every inventory row resolves (a script diff prints nothing).
- [ ] `[M]` No wildcard record points at a third-party host.
- [ ] `[S]` A test CNAME to a non-existent bucket triggers the weekly alert.
- [ ] `[S]` A second tenant adding a host verified by another tenant cannot reach `Verified` without its own TXT token; parallel verifications produce one `Verified` and one 409.
- [ ] `[S]` Removing the TXT record moves the domain to `Inactive` after three daily runs.
- [ ] `[A]` A certificate issued for a test subdomain raises a CT alert.

## Pitfalls

- **Deleting the app first, "DNS later"** → a window where anyone can claim the host → record first, resource after.
- **Treating "the host resolves to us" as ownership** → any tenant can serve a victim's abandoned subdomain → per-claim TXT token.
- **`*.example.com` in the CORS or CSP allowlist** → one taken-over subdomain reads user data → exact hosts.
- **Reissuing a departed tenant's slug at once** → old emails and bookmarks land on a stranger's site → 90-day quarantine.

## Related

`domains/saas/white-label.md` · `security/session-hijack-fixation.md` · `security/headers-cors-csrf.md` · `devops/nginx-tls.md` · `devops/cloudflare-ddos-waf.md` · `domains/saas/tenant-offboarding.md`
