# DNS and subdomain takeover

- **Situation:** a bug-bounty report "I took over staging.example.com", an old CNAME to a deleted Vercel, Netlify, GitHub Pages or S3 site, an A record to a VPS we gave back, a delegated `dev.` zone that was deleted, tenants with custom domains (`shop.client.com`) who left, tenant subdomains reused by a new tenant.
- **Skip when:** the project has no domain of its own. Registrar ownership, `ops/dns.txt`, TTLs and the basic weekly CNAME/expiry check: `devops/dns-management.md`; tenant custom-domain claims, TXT proof and certificates: `domains/saas/custom-domains-ssl.md`. This file adds the takeover checks those miss and the blast-radius rules.
- **Decision:** every record is in `ops/dns.txt` (`devops/dns-management.md`), a resource is never deleted before the record that points to it, and the weekly check also catches the takeovers a "does it resolve" test misses: `A`/`AAAA` to an IP we no longer hold, `NS` delegations whose servers refuse the zone, and `CNAME`s whose platform answers with an "unclaimed" page; tenant hosts are served only through a verified `TenantDomains` claim (`domains/saas/custom-domains-ssl.md`), never because DNS points at us. Intervals and codes are defaults when the project has none; record-before-resource and per-claim proof stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any owned domain: record-before-resource order, no wildcard to third parties, host-only cookies, exact-host allowlists |
| Standard | Several environments or providers, or tenant hosts: weekly takeover check below, slug quarantine |
| Advanced | Thousands of tenant domains or a security-reviewed client: CAA, DNS changes from CI, certificate transparency monitoring |

## Rules

### Minimum — always, never cut

- Teardown order: remove the DNS record, wait for its TTL, then delete the app, bucket, Pages site or VPS. Never the other way round.
- When a VPS or elastic IP is released, every `A`/`AAAA` record to it is removed first: the provider hands that IP to the next customer.
- Subdomain delegations (`NS` for `dev.example.com`) are removed before the delegated zone is deleted; a dangling `NS` lets anyone who recreates that zone at the same DNS host own the whole subdomain.
- No wildcard record (`*.example.com`) pointing at a third-party platform; wildcards point only at our own servers, which answer `404` for unknown hosts.
- Blast radius stays small even after a takeover: session cookies are host-only, never `Domain=.example.com` (`security/session-hijack-fixation.md`); CORS, CSP, OAuth redirect and `postMessage` origin lists name exact hosts, never `*.example.com` (`security/headers-cors-csrf.md`).
- DNS provider accounts use 2FA and per-person logins; DNS edits are a change with a reviewer.

### Standard — adds

- The weekly check (systemd timer, `devops/cron-systemd-timers.md`) runs the example below over `ops/dns.txt` with `ops/our-ips.txt` (every IP we currently rent); any finding is high severity and fixed within one working day.
- "Unclaimed" fingerprints are fetched with a 5 s timeout, no redirects followed, and at most 64 KB read; the list of fingerprints lives in the repo and is updated when a platform changes its page.
- When more than 20% of records end `Unresolved` (timeouts, resolver or network trouble), the report starts with "check degraded" so nobody deletes records on a bad run.
- Tenant custom domains: claims, `_ourapp-challenge` TXT proof, `pending | verified | active | failed`, daily re-check and `DOMAIN_TAKEN` all follow `domains/saas/custom-domains-ssl.md`. At tenant offboarding every claim goes `failed` and its certificate is removed, so the client's CNAME still pointing at us serves nothing.
- A departed tenant's subdomain slug (`acme.app.example.com`) is quarantined 90 days: sign-up refuses a slug whose `TenantDomains` row went `failed` less than 90 days ago (`409 SLUG_TAKEN`), so stale links and emails do not land on a stranger's site.

### Advanced — adds

- `CAA` records name only the CAs we use; a platform that issues its own certificates is not stopped by it, so it is a layer, not the fix.
- Certificate transparency monitoring alerts on any new certificate for our domains, which catches a takeover that issued one.
- DNS changes go through the provider's API from CI with `ops/dns.txt` (or OctoDNS/Terraform) as the source; manual edits are reverted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `staging.example.com` CNAME to a GitHub Pages or S3 site that was deleted (the target name still resolves) | A resolve-only check passes; the fingerprint check sees "There isn't a GitHub Pages site here" / `NoSuchBucket` → `UnclaimedPlatformPage` alert; record removed the same day |
| `old.example.com` A record to an IP we released when we moved VPS | IP not in `ops/our-ips.txt` → `IpNotOurs` alert, even though a stranger's site now answers on it |
| `dev.example.com` NS delegated to a zone that was deleted at the provider | The delegated servers answer `REFUSED`/`SERVFAIL` for the zone → `Dangling:EREFUSED` alert; the NS records are removed |
| CNAME target answers with a 10 MB page or never finishes | Read stops at 64 KB and the request at 5 s; the record is reported `Unresolved`, the run continues |
| Resolver outage: 60% of records time out in one run | The report opens with "check degraded, re-run before acting"; the timeouts are listed as `Unresolved`, nothing is deleted automatically |
| Tenant A left; the client's CNAME still points at us; tenant B adds the same host | A's claims went `failed` at offboarding; B's claim stays `pending` until B publishes its own TXT token (`domains/saas/custom-domains-ssl.md`); nothing is served for the host meanwhile |
| Tenant B calls `DELETE /domains/<A's DomainId>` | The query carries B's `TenantId` and matches nothing → `404`; A's domain is untouched |
| A new tenant signs up with the slug of a tenant that left 10 days ago | `409 SLUG_TAKEN` until the 90-day quarantine ends; an admin can release it early (audited) |
| An existing wildcard `*.example.com` CNAME to a hosting platform found during the audit | Replaced by explicit records for the names in use before anything else ships |
| 100×: 2,000 records in `ops/dns.txt` | Checked 20 at a time with 5 s timeouts (about 10 minutes worst case, one run a week); nothing is held in memory beyond 64 KB per in-flight fetch |
| Twice / parallel: the timer run and a manual run overlap | Both only read DNS and HTTP; the systemd unit is `Type=oneshot`, so a second start waits for the first; at worst one duplicate alert, never a change to DNS |

## Example — Standard, Bun weekly takeover check

```ts
import { Resolver } from "node:dns/promises"

type TRecord = { Name: string; Type: string; Value: string }
const Dns = new Resolver({ timeout: 5_000, tries: 2 })
const Unclaimed = [/NoSuchBucket/, /There isn't a GitHub Pages site here/, /DEPLOYMENT_NOT_FOUND/, /Not Found - Request ID/]

async function ReadHead(Url: string) {
  const Res = await fetch(Url, { redirect: "manual", signal: AbortSignal.timeout(5_000) })
  const Reader = Res.body?.getReader()
  const Decoder = new TextDecoder()
  let Text = ""
  while (Reader && Text.length < 65_536) {
    const { done, value } = await Reader.read()
    if (done) break
    Text += Decoder.decode(value, { stream: true })
  }
  await Reader?.cancel()
  return Text
}

export async function CheckRecord(R: TRecord, OurIps: ReadonlySet<string>) {
  const Target = R.Value.replace(/\.$/, "")
  if (R.Type === "A" || R.Type === "AAAA") return OurIps.has(Target) ? null : "IpNotOurs"
  try {
    if (R.Type === "CNAME") await Dns.resolve(Target)
    if (R.Type === "NS") {
      const Delegated = new Resolver({ timeout: 5_000, tries: 1 })
      Delegated.setServers(await Dns.resolve4(Target))
      await Delegated.resolveSoa(R.Name.replace(/\.$/, ""))
    }
  } catch (Err) {
    const Code = (Err as { code?: string }).code ?? "UNKNOWN"
    return ["ENOTFOUND", "ESERVFAIL", "EREFUSED"].includes(Code) ? `Dangling:${Code}` : `Unresolved:${Code}`
  }
  if (R.Type !== "CNAME") return null
  const Body = await ReadHead(`https://${R.Name.replace(/\.$/, "")}/`).catch(() => null)
  if (Body === null) return "Unresolved:HTTP"
  return Unclaimed.some((P) => P.test(Body)) ? "UnclaimedPlatformPage" : null
}

export async function WeeklyTakeoverCheck(Records: TRecord[], OurIps: ReadonlySet<string>) {
  const Findings: string[] = []
  for (let I = 0; I < Records.length; I += 20) {
    const Batch = Records.slice(I, I + 20)
    const Results = await Promise.all(Batch.map((R) => CheckRecord(R, OurIps).catch(() => "Unresolved:CHECK")))
    Results.forEach((Problem, J) => Problem && Findings.push(`${Batch[J].Name} ${Batch[J].Type}: ${Problem}`))
  }
  const Failed = Findings.filter((F) => F.includes("Unresolved:")).length
  if (Failed > Records.length * 0.2) Findings.unshift("DNS takeover check degraded: many lookups failed, re-run before acting")
  return Findings
}
```

The runner reads `ops/dns.txt` and `ops/our-ips.txt` from the read-only `/srv/ops` checkout, calls `WeeklyTakeoverCheck`, and passes non-empty findings to `/usr/local/bin/notify` (`devops/monitoring-logs.md`). `Unresolved` findings (timeouts, TLS errors) are listed separately as "check by hand"; `Dangling`, `IpNotOurs` and `UnclaimedPlatformPage` are takeover risks.

Other stacks: tools such as `dnsReaper` or `subjack` carry larger fingerprint lists; run one alongside, keep the record-before-resource rule.

## Verify

- [ ] `[M]` No wildcard record points at a third-party host; no cookie is set with `Domain=` on a parent domain.
- [ ] `[M]` The last three teardowns removed the DNS record before the resource (ticket order).
- [ ] `[S]` A test CNAME to a deleted GitHub Pages site and a test A record to an IP outside `our-ips.txt` each produce one finding.
- [ ] `[S]` Offboarding a test tenant moves its custom domains to `failed`, and its slug is refused at sign-up with 409.
- [ ] `[A]` A certificate issued for a test subdomain raises a CT alert.

## Pitfalls

- **Deleting the app first, "DNS later"** → a window where anyone can claim the host → record first, resource after.
- **Checking only that a CNAME target resolves** → S3, GitHub Pages and many SaaS hosts still resolve after deletion → fingerprint the HTTP answer.
- **Treating "the host resolves to us" as ownership** → any tenant can serve a victim's abandoned subdomain → per-claim TXT token (`domains/saas/custom-domains-ssl.md`).
- **`*.example.com` in the CORS or CSP allowlist** → one taken-over subdomain reads user data → exact hosts.

## Related

`devops/dns-management.md` · `domains/saas/custom-domains-ssl.md` · `domains/saas/white-label.md` · `security/session-hijack-fixation.md` · `security/headers-cors-csrf.md` · `domains/saas/tenant-offboarding.md` · `devops/cron-systemd-timers.md`
