# DNS and domain management

- **Situation:** "move the site to a new server without downtime", the domain expired, "who owns the client's domain", DNS change not showing, a forgotten subdomain pointing at a deleted service, adding records for email or a verification TXT, "transfer the domain to us", DNSSEC broke the site after changing DNS provider.
- **Skip when:** email authentication records (SPF, DKIM, DMARC): `devops/email-deliverability-dns.md`; tenant custom domains in the app: `domains/saas/white-label.md`; Cloudflare proxy and WAF: `devops/cloudflare-ddos-waf.md`.
- **Decision:** the client owns the domain at a registrar in their company's name, with registrar lock, auto-renew and 2FA, and a contact email on a different domain; DNS is hosted at one provider (Cloudflare by default) with per-person logins and zone-scoped API tokens; every record is listed with its purpose in the repo (`ops/dns.txt`), TTLs are lowered a full old-TTL before any move, and a record is deleted in the same change that retires the thing it points to. Provider and file names are defaults when the project has none; ownership by the client and no dangling records are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production domain: client owns it, lock + auto-renew + 2FA, record list in the repo, TTL plan for moves |
| Standard | Paying client: per-person DNS logins, zone-scoped tokens, CAA, weekly expiry and dangling-record check, DNSSEC where the registrar supports it |
| Advanced | Many domains or a team: records as code (OctoDNS or Terraform) applied from CI, secondary DNS provider |

## Rules

### Minimum — always, never cut

- The registrant is the client's company; we get a user or delegated access. Never register a client's domain in a freelancer's personal account.
- Registrar lock (transfer prohibited), auto-renew on with a valid card, 2FA for every login, and the account email on a domain other than the one being renewed: when the domain lapses, its own mailbox dies with it.
- One DNS host per zone. Nameservers at the registrar point only there; records edited elsewhere do nothing.
- `ops/dns.txt` lists every record with its purpose and owner; a change to DNS is a change to that file in the same PR or ticket.
- Before a server move, lower the TTL of the moving records to 300 s and wait at least the old TTL; switch; keep the old server serving until traffic on it stops; raise the TTL back to 3600 s.
- Deleting a service (old server, S3 website, Heroku app, landing page builder) deletes its DNS record in the same change. A `CNAME` to a released name can be claimed by anyone (subdomain takeover).
- Hostnames that must reach the origin directly (`mail.`, `ssh.`) never share the web origin's IP when the web is behind Cloudflare; they reveal it.

### Standard — adds

- Per-person accounts on the DNS provider (no shared password); API tokens are scoped to one zone and one permission (`Zone:DNS:Edit` for certbot, `devops/cert-renewal.md`).
- `CAA` records name the CAs in use; wildcards (`*`) only for preview zones (`devops/preview-environments.md`), never on the apex zone, because they hide typos and help takeovers.
- A weekly script checks every `CNAME` target still resolves and every domain's expiry date (RDAP where the TLD supports it) is over 30 days away, and alerts otherwise.
- DNSSEC on when the registrar and DNS host both support it; before moving DNS providers, remove the DS record at the registrar and wait for its TTL, or the domain stops resolving for validating resolvers.
- Verification TXT records (Google, Meta, providers) carry their purpose in `ops/dns.txt` and are removed when the integration is gone.

### Advanced — adds

- Records as code (OctoDNS or Terraform) reviewed in PRs and applied from CI; manual edits in the dashboard are reverted by the next apply.
- A secondary DNS provider for clients with an SLA, kept in sync by the same tool.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server move with TTL 86400 on the `A` record | Some users hit the old IP for up to a day; lower to 300 s a day ahead, then switch; the old server keeps serving (or proxies to the new one) until its logs go quiet |
| `dig new.example.com` was run before the record existed | The NXDOMAIN is cached for the SOA negative TTL; wait it out, query authoritative servers (`dig @ns1… `) to confirm the record itself |
| `shop.example.com` still `CNAME`s to a deleted store builder | An attacker registers that name and serves content on the client's subdomain; the weekly check flags the dead target and the record is deleted |
| Attacker phishes the freelancer's registrar password | 2FA blocks the login; if a session is hijacked anyway, the transfer still needs the lock removed and the auth code, and the registrant's email (on another domain) gets the notice in time to stop it |
| Domain renewal card expired, domain in redemption | Expiry check alerts 30 days ahead; in redemption, restoring costs a fee and the site and email are down until it is paid |
| DNS provider changed with DNSSEC still on at the registrar | Validating resolvers return SERVFAIL; remove DS first, wait its TTL, change nameservers, re-enable DNSSEC at the new host |
| Apex `example.com` must point at a hostname | Use the provider's CNAME flattening or `ALIAS`; a plain `CNAME` on the apex breaks `MX` and `TXT` |
| Data at 100×: 40 client domains across 5 registrars | One inventory row per domain (registrar, owner, expiry, DNS host) and the weekly RDAP check over all of them; tenant custom domains point a `CNAME` at one target we control (`domains/saas/white-label.md`) |
| Twice / parallel: two people edit the same zone | Changes go through `ops/dns.txt` in a PR (or the Terraform lock at Advanced); dashboard edits without the file change are reverted |
| `.eg` or `.com.eg` domain | Registered through an accredited registrar with company documents and slower changes; confirm current requirements with the registrar and add a week to any plan |

## Example — Standard, record list and weekly check

```text
example.com.          3600  A      203.0.113.10        web origin (proxied)
www.example.com.      3600  CNAME  example.com.        web
example.com.          3600  MX 10  mx1.mailprovider.example.  inbound mail
example.com.          3600  CAA    0 issue "letsencrypt.org"  cert issuance
app.example.com.      3600  CNAME  example.com.        app UI, owner: dev team
```

```bash
set -euo pipefail
Alerts=""
while read -r Name Ttl Type Value _; do
  [ "$Type" = "CNAME" ] || continue
  Value="${Value%.}"
  if ! { dig +short "$Value" A; dig +short "$Value" AAAA; } | grep -qE '^([0-9]+\.){3}[0-9]+$|:'; then Alerts+="$Name -> $Value has no address; "; fi
done < <(grep -vE '^\s*($|#)' /srv/ops/dns.txt)

while read -r Domain; do
  Expiry=$(curl -fsSL -m 15 "https://rdap.org/domain/$Domain" | jq -r '.events[] | select(.eventAction=="expiration") | .eventDate' || true)
  [ -n "$Expiry" ] || { Alerts+="$Domain expiry unknown; "; continue; }
  Days=$(( ($(date -d "$Expiry" +%s) - $(date +%s)) / 86400 ))
  [ "$Days" -ge 30 ] || Alerts+="$Domain expires in $Days days; "
done < /srv/ops/domains.txt

[ -z "$Alerts" ] || /usr/local/bin/notify "DNS check: $Alerts"
```

`/srv/ops` is a read-only checkout of the repo's `ops/` folder (`dns.txt`, and `domains.txt` with one domain per line). Run weekly from a systemd timer (`devops/cron-systemd-timers.md`) on any box; `notify` is the sender from `devops/monitoring-logs.md`. `rdap.org` redirects to the TLD's RDAP server, hence `-L`. A `CNAME` chain that ends without an IP is flagged; a target that still resolves but shows the provider's "no such app/bucket" page needs an HTTP check too. A TLD with no RDAP reports "expiry unknown" and is then tracked by hand in the inventory with its date. Other stacks: OctoDNS or Terraform's Cloudflare provider replace `ops/dns.txt` at Advanced with the same review rule.

## Verify

- [ ] `[M]` The registrar shows the client's company as registrant, lock on, auto-renew on, 2FA on.
- [ ] `[M]` Every record in the DNS dashboard appears in `ops/dns.txt` and the reverse.
- [ ] `[S]` The weekly check alerts when a test `CNAME` to a non-existent name is added.
- [ ] `[S]` `dig +dnssec example.com` validates (`ad` flag from a validating resolver) where DNSSEC is on.
- [ ] `[A]` A dashboard-only edit is reverted by the next CI apply.

## Pitfalls

- **Domain in the developer's personal account** → hostage situation when the relationship ends → registrant is the client.
- **Registrar email on the same domain** → renewal notices go to a dead mailbox → contact on another domain.
- **Retiring a service but keeping its `CNAME`** → subdomain takeover → delete in the same change.
- **Changing nameservers with DNSSEC on** → domain dark for hours → remove DS first.

## Related

`devops/email-deliverability-dns.md` · `devops/cert-renewal.md` · `devops/cloudflare-ddos-waf.md` · `domains/saas/white-label.md` · `devops/disaster-recovery-drill.md`
