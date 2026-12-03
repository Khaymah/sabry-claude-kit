# Custom domains and their certificates

- **Situation:** "the client wants the portal on `portal.clinic.com`", custom domain stuck on "pending", HTTPS not working on the client's domain, apex domains (`clinic.com` without `www`), Let's Encrypt `too many certificates`, a client left but their domain still points at us, "another company added our domain in their account".
- **Skip when:** tenants only get subdomains of our own wildcard (`acme.ourapp.com`, one wildcard certificate, `devops/cert-renewal.md`). Host-to-tenant resolution, branding and host-only cookies: `domains/saas/white-label.md`; dangling records in our own zones: `security/dns-subdomain-takeover.md`.
- **Decision:** a custom domain is a claim row in `TenantDomains` with its own random TXT token; it becomes `verified` only when `_ourapp-challenge.<host>` holds that token, the TLS layer (Caddy on-demand `ask`, or the edge provider's custom-hostname API, as in `white-label.md`) is allowed to request a certificate only for `verified` or `active` hosts, and the TXT proof is re-checked daily, so DNS pointing at us is never proof of ownership. Only a verified or active claim owns a host (partial unique index), so a pending claim can never squat a domain. Record names, intervals and codes are defaults when the project has none; DNS proof before any certificate, per-claim tokens and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few clients with a custom domain, set up by staff with the same claim and proof rules |
| Standard | Self-serve custom domains, automatic certificates, daily re-verification, plan limit on domains |
| Advanced | Thousands of domains: issuance queue under CA rate limits, edge provider for SaaS hostnames, apex support with fixed anycast IPs |

## Rules

### Minimum — always, never cut

- Columns added to `white-label.md`'s `TenantDomains`: `VerifiedAt`, `LastCheckedAt`, `FailedChecks`, `FailureReason`. Statuses stay `pending | verified | active | failed`.
- Ownership: unique `Host WHERE "Status" IN ('verified', 'active')` plus unique `(TenantId, Host)`. This replaces a plain unique `Host`, which lets any tenant block `portal.bank.com` by adding it first.
- Each claim gets a new 32-byte random token; re-adding a host after removal issues a new token, so an old TXT record left by a previous tenant proves nothing.
- Host input: lower-cased, punycode, no port, no trailing dot, at most 253 chars and 63 per label, at least two labels, not an IP literal → else `400 VALIDATION_FAILED`; our own zones, reserved names and brand look-alikes → `400 VALIDATION_FAILED` with `Details: [{ Field: "Host", Code: "reserved" }]`.
- The TLS `ask` endpoint answers `200` only for `verified` or `active` hosts, is reachable only from the TLS proxy, and is rate-limited; unknown hosts are cached negatively.
- DNS lookups and certificate requests run in jobs after commit, never inside a request transaction (`backend/reliability/background-jobs.md`).

### Standard — adds

- Adding a domain takes a unit of `MaxCustomDomains` through `TakeUnit` (`domains/saas/plans-limits.md`); removing it releases the unit in the same transaction.
- Verification job retries with backoff for 72 h, then `failed` with the reason shown ("TXT not found", "CNAME points elsewhere", "CAA forbids our CA").
- Before activation, the job reads CAA records; a CAA set that excludes our CA (`letsencrypt.org` by default) fails fast with that reason instead of burning CA validation attempts.
- Subdomain hosts use a CNAME to our target; apex hosts use our fixed A/AAAA addresses or the DNS provider's ALIAS/flattening, because a CNAME is not allowed at an apex.
- `verified → active` happens after the first successful TLS handshake and HTTP check on the host; only `active` hosts appear in links and emails.
- Daily re-check of the TXT token for `verified`/`active` rows, spread over the day by `LastCheckedAt`; 3 consecutive misses → `failed`, host removed from the TLS layer, sessions on it end, tenant admins emailed at the first miss.
- Tenant offboarding or domain removal: status `failed` (removed), certificate deleted from the TLS store or the edge hostname deleted, host free for a new claim.
- No `includeSubDomains` or `preload` HSTS on tenant hosts; we do not own their other subdomains.
- Domain adds, verifications, removals and failures write audit rows (`backend/data/audit-log.md`).

### Advanced — adds

- Issuance goes through a queue that respects the CA's limits (Let's Encrypt: new orders per account per 3 hours, certificates per registered domain per week, failed validations per host per hour; read the current numbers from their docs); a failed host backs off for hours, not seconds.
- Edge provider custom hostnames (Cloudflare for SaaS or similar) when the domain count or DDoS exposure outgrows one Caddy fleet; the claim and proof rules stay ours.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Former client's CNAME still points at us; another tenant adds that host | Claim stays `pending`: the new tenant cannot publish the TXT token; no certificate is ever requested |
| Tenant A adds `portal.bank.com` it does not own, before the bank's tenant | A's row is `pending` and owns nothing; the bank's tenant adds, proves TXT and becomes `verified`; A can never publish the TXT token, so its claim ends `failed` ("TXT not found") after 72 h |
| Two tenants prove the same host in the same minute | Partial unique index lets one `pending → verified` update win; the other is set `failed` with `DOMAIN_TAKEN` |
| `Portal.Clinic.COM.`, `portal.clinic.com:443`, `10.0.0.5`, a 300-char host | First two normalise to `portal.clinic.com`; the IP and the long host → `400 VALIDATION_FAILED` |
| `clinic.com` (apex) | Instructions show A/AAAA or ALIAS, not CNAME; TXT proof is the same |
| CAA record allows only another CA | `failed` with "CAA forbids our CA" before any ACME order |
| Random SNI names from scanners hit the TLS port, 1,000/s | `ask` refuses from the negative cache; no ACME orders; rate limit on `ask` |
| TXT record deleted by the client's IT after go-live | Misses on 3 daily checks → `failed`, certificate removed, admin emailed at the first miss |
| Tenant B calls `DELETE /domains/<A's DomainId>` | `ForTenant` matches nothing: `404`; A's domain untouched |
| Data at 100×: 50k custom domains | A job every minute re-checks the 500 oldest due rows (50k a day is about 35 a minute) through a partial index on `LastCheckedAt` `WHERE Status IN ('verified','active')`; certificates renewed by the TLS layer, not one timer per domain |
| Twice / parallel: verification job runs twice for one claim | Guarded `WHERE "Status" = 'pending'` update succeeds once and returns `false` to the second; the activation job is enqueued once, in the winner's transaction, with `DedupeKey` `Domain.Activate:<Id>` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HasToken = async (Host: string, Token: string) => {
  const Records = await resolveTxt(`_ourapp-challenge.${Host}`).catch(() => [] as string[][])
  return Records.some((Parts) => Parts.join("") === `ourapp-verify=${Token}`)
}

const IsUniqueViolation = (E: unknown) => ((E as { cause?: { code?: string } })?.cause?.code ?? (E as { code?: string })?.code) === "23505"

export async function VerifyClaim(TenantId: string, DomainId: string) {
  const Mine = and(eq(TenantDomains.Id, DomainId), eq(TenantDomains.TenantId, TenantId), eq(TenantDomains.Status, "pending"))
  const [Claim] = await db.select({ Id: TenantDomains.Id, Host: TenantDomains.Host, Token: TenantDomains.VerificationToken }).from(TenantDomains).where(Mine)
  if (!Claim || !(await HasToken(Claim.Host, Claim.Token))) return false
  try {
    return await db.transaction(async (Tx) => {
      const Won = await Tx.update(TenantDomains).set({ Status: "verified", VerifiedAt: sql`now()`, LastCheckedAt: sql`now()` })
        .where(Mine).returning({ Id: TenantDomains.Id })
      if (Won.length) await EnqueueMany(Tx, TenantId, [{ Name: "Domain.Activate", Data: { DomainId }, DedupeKey: `Domain.Activate:${DomainId}` }])
      return Won.length > 0
    })
  } catch (E) {
    if (!IsUniqueViolation(E)) throw E
    await db.update(TenantDomains).set({ Status: "failed", FailureReason: "DOMAIN_TAKEN" }).where(Mine)
    return false
  }
}

export async function RecheckBatch() {
  const Due = await db.select({ Id: TenantDomains.Id, TenantId: TenantDomains.TenantId, Host: TenantDomains.Host, Token: TenantDomains.VerificationToken })
    .from(TenantDomains)
    .where(and(inArray(TenantDomains.Status, ["verified", "active"]), lt(TenantDomains.LastCheckedAt, sql`now() - interval '1 day'`)))
    .orderBy(TenantDomains.LastCheckedAt).limit(500)
  for (const D of Due) {
    const Ok = await HasToken(D.Host, D.Token)
    await db.transaction(async (Tx) => {
      const [Row] = await Tx.update(TenantDomains).set(Ok
        ? { LastCheckedAt: sql`now()`, FailedChecks: 0 }
        : { LastCheckedAt: sql`now()`, FailedChecks: sql`"FailedChecks" + 1`, Status: sql`CASE WHEN "FailedChecks" + 1 >= 3 THEN 'failed' ELSE "Status" END` })
        .where(and(eq(TenantDomains.Id, D.Id), eq(TenantDomains.TenantId, D.TenantId), inArray(TenantDomains.Status, ["verified", "active"])))
        .returning({ Status: TenantDomains.Status })
      if (Row?.Status === "failed") await EnqueueMany(Tx, D.TenantId, [{ Name: "Domain.Remove", Data: { DomainId: D.Id }, DedupeKey: `Domain.Remove:${D.Id}` }])
    })
  }
}
```

`resolveTxt` is from `node:dns/promises` (works in Bun); every DNS call happens before its transaction. The status update and its Outbox row commit together, so a crash never leaves a verified claim without its activation job; `Domain.Remove` deletes the certificate from the TLS store and invalidates the host cache. drizzle-orm 0.44+ puts SQLSTATE `23505` on `err.cause.code`; never log the raw error (its message holds the SQL and parameters). Both DedupeKeys name one claim row, and a re-added host is a new row, so they never block a later run. The ownership index is the one deliberately global unique key: a host belongs to one tenant platform-wide.

## Verify

- [ ] `[M]` A host with our CNAME but no TXT token never reaches `verified`, and `ask` returns 404 for it.
- [ ] `[M]` A pending claim by tenant A does not stop tenant B from verifying the same host.
- [ ] `[S]` Removing the TXT record leads to `failed` after 3 daily checks and the certificate is gone.
- [ ] `[S]` Adding a domain past `MaxCustomDomains` returns `402 PLAN_LIMIT_REACHED`.
- [ ] `[A]` A burst of 1,000 new domains is issued without hitting the CA's rate limit errors.

## Pitfalls

- **"CNAME points at us" as the ownership check** → anyone claims a former client's dangling domain → per-claim TXT token.
- **Plain unique `Host` on all rows** → pending claims squat other companies' domains → partial unique index on owned statuses.
- **`ask` approving every host the proxy sees** → certificates for attackers and CA rate-limit bans → verified hosts only.
- **Verification inside the request** → slow API and DNS timeouts as 500s → job with retries.

## Related

`domains/saas/white-label.md` · `security/dns-subdomain-takeover.md` · `devops/cert-renewal.md` · `devops/nginx-tls.md` · `domains/saas/plans-limits.md` · `domains/saas/tenant-offboarding.md`
