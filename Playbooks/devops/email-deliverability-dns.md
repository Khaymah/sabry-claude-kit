# Email deliverability DNS (SPF, DKIM, DMARC)

- **Situation:** "our emails go to spam", "الايميلات بتروح سبام", password reset never arrives at Gmail, a new email provider to set up, someone sends phishing as `@our-domain`, "SPF permerror", Gmail or Outlook bulk-sender rules, marketing emails hurting transactional ones.
- **Skip when:** the app side of sending (adapter, jobs, bounces, suppression list): `domains/messaging/email.md`; campaigns and unsubscribe handling: `domains/crm/email-campaigns.md`; tenant sending domains: `domains/saas/white-label.md`.
- **Decision:** never send from the VPS itself; send through a provider from dedicated subdomains (`mail.example.com` for transactional, `news.example.com` for marketing), each with the provider's DKIM key, a custom return-path so SPF aligns, and DMARC that starts at `p=none` with reports and moves to `quarantine` then `reject` once the reports show only known senders. Subdomain names are defaults when the project has none; aligned DKIM on every stream and one SPF record per name are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any app that sends email: provider, sending subdomain, DKIM, SPF, DMARC `p=none` with `rua` |
| Standard | Production: separate marketing subdomain, DMARC moved to `quarantine`/`reject`, Postmaster Tools, non-sending domains locked |
| Advanced | Bulk or per-tenant sending: dedicated IPs with warm-up, BIMI, tenant domains verified before use |

## Rules

### Minimum — always, never cut

- No SMTP from the app server: port 25 is blocked by many VPS providers and a fresh IP has no reputation. A provider (SES, Postmark, Mailgun, Brevo, Resend) sends.
- Exactly one `v=spf1` TXT record per name. Two records is a `permerror`, which receivers treat as failing.
- SPF stays within 10 DNS lookups (`include`, `a`, `mx`, `ptr`, `exists`, `redirect` each count, nested ones too). Each sending subdomain has its own short SPF instead of piling every provider onto the apex.
- DKIM signing on with the provider's selector records (2048-bit), on the same domain as the visible `From` (aligned). DKIM survives forwarding; SPF does not, so DKIM is what carries DMARC.
- `_dmarc` record on the organisational domain with `p=none` and an `rua` mailbox from the first day; without reports you cannot move to enforcement safely.
- The `From` domain is ours (`no-reply@mail.example.com`), never a customer's or a free-mail address.

### Standard — adds

- Marketing sends from `news.example.com`, transactional from `mail.example.com`: a complaint spike on a campaign never delays a password reset.
- Custom return-path (bounce domain) per subdomain, a `CNAME` the provider gives, so SPF aligns with `From` as well.
- Gmail and Yahoo rules for senders over about 5,000 messages a day (Microsoft's consumer mail follows the same): SPF and DKIM, DMARC at least `p=none`, alignment, one-click unsubscribe (`List-Unsubscribe-Post`) on marketing, spam rate under 0.3% (aim under 0.1%). Verify the domain in Google Postmaster Tools and watch it.
- Move DMARC to `p=quarantine` after two weeks of reports showing only known sources pass, then `p=reject`; `sp=` covers subdomains that do not send.
- Domains and subdomains that never send get `v=spf1 -all`, DMARC `p=reject`, and a null MX (`MX 0 .`), so nobody spoofs them.
- DMARC aggregate reports go to a dedicated mailbox or a report-parsing service; a report address on another domain needs that domain's authorisation record.

### Advanced — adds

- Dedicated sending IPs only above provider-recommended volume, warmed up over weeks; otherwise the provider's shared pool.
- BIMI (logo) after `p=quarantine` or `p=reject` is in place.
- Tenant sending domains verified through their DKIM records before any send from them (`domains/saas/white-label.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider wizard adds a second `v=spf1` record next to Google Workspace's | `permerror`; merge into one record (`v=spf1 include:_spf.google.com include:… ~all`) and re-check |
| Apex SPF has Workspace, CRM, helpdesk and two providers: 12 lookups | `permerror` at receivers that count; move each provider to its own sending subdomain with its own SPF |
| Customer forwards our email from their work address to Gmail | SPF fails at Gmail (forwarder's IP), aligned DKIM still passes, DMARC passes |
| Attacker sends phishing as `billing@example.com` | With `p=reject`, Gmail and Outlook reject it; aggregate reports show the unknown source IPs |
| DMARC set to `reject` on day one; the CRM sends as `@example.com` without DKIM | CRM email disappears; that is why `p=none` reports come first and every sender is listed before enforcing |
| Data at 100×: campaign to 50,000 recipients from a new subdomain | Ramp volume over days, send to engaged recipients first, spam rate in Postmaster under 0.1%, transactional stream unaffected on its own subdomain |
| Twice / parallel: two people change DNS for the same provider | The record list in `ops/dns.txt` is the source (`devops/dns-management.md`); a second SPF or DKIM change without the file change is reverted |
| A dormant parked domain of the client | `v=spf1 -all`, DMARC `p=reject`, null MX: spoofed mail from it is rejected |
| Password reset lands in spam only at Outlook | Check DKIM alignment and Microsoft's sender requirements for the stream; never "fix" it by adding more includes to SPF |
| Tenant asks to send as `@their-company.com` before verifying | Refused; sends use our domain with their name and `Reply-To` until their DKIM is verified |

## Example — Standard, records for `mail.example.com` with a provider

```text
mail.example.com.                 TXT    "v=spf1 include:spf.provider.example -all"
sel1._domainkey.mail.example.com. CNAME  sel1.dkim.provider.example.
bounce.mail.example.com.          CNAME  bounces.provider.example.
news.example.com.                 TXT    "v=spf1 include:spf.campaigns.example -all"
_dmarc.news.example.com.          TXT    "v=DMARC1; p=none; rua=mailto:dmarc@example.com"
_dmarc.example.com.               TXT    "v=DMARC1; p=none; sp=reject; rua=mailto:dmarc@example.com; adkim=r; aspf=r"
_dmarc.mail.example.com.          TXT    "v=DMARC1; p=none; rua=mailto:dmarc@example.com"
old-brand.example.                TXT    "v=spf1 -all"
old-brand.example.                MX 0   .
_dmarc.old-brand.example.         TXT    "v=DMARC1; p=reject"
```

```bash
set -euo pipefail
Domain="${1:?domain}"
[[ "$Domain" =~ ^[a-z0-9.-]{1,253}$ ]] || { echo "bad domain"; exit 2; }
Spf=$(dig +short TXT "$Domain" | grep -c '"v=spf1' || true)
[ "$Spf" = "1" ] || echo "FAIL: $Domain has $Spf SPF records"
dig +short TXT "_dmarc.$Domain" | grep -q 'v=DMARC1' || echo "FAIL: no DMARC on $Domain"
Lookups=$(dig +short TXT "$Domain" | grep '"v=spf1' | tr -d '"' | tr ' ' '\n' | grep -cE '^[+~?-]?(include:|a$|a[:/]|mx$|mx[:/]|ptr|exists:|redirect=)' || true)
echo "$Domain: $Lookups top-level SPF lookups (nested includes count too; keep the total under 10)"
```

Selector names and `include:` hosts come from the chosen provider's setup page; copy them exactly. `sp=reject` on the apex protects subdomains that have no DMARC of their own while `mail.` and `news.` run their own `p=none` during the reporting phase; a sending subdomain without its own `_dmarc` record would fall under `sp=reject` on day one. Move each policy step in `ops/dns.txt` with the date. Other stacks: Google Workspace for staff mail keeps its own SPF include on the apex; app mail stays on the subdomains.

## Verify

- [ ] `[M]` A test email to a Gmail inbox shows `spf=pass`, `dkim=pass` with `d=mail.example.com` and `dmarc=pass` in "Show original".
- [ ] `[M]` The check script prints no `FAIL` for each sending subdomain and the apex.
- [ ] `[S]` Postmaster Tools shows the domain verified and spam rate under 0.1%.
- [ ] `[S]` A month of DMARC reports lists only known sources before the policy moves to `quarantine`.
- [ ] `[A]` Mail from the parked domain sent through an open test relay is rejected by Gmail.

## Pitfalls

- **Sending from the VPS with Postfix** → spam folder or blocked port 25 → a provider.
- **Two SPF records** → `permerror`, every message fails SPF → merge.
- **DMARC `reject` before reading reports** → legitimate senders silently dropped → `p=none` first.
- **Marketing and password resets on one domain** → one bad campaign blocks logins → separate subdomains.

## Related

`domains/messaging/email.md` · `domains/crm/email-campaigns.md` · `domains/saas/white-label.md` · `devops/dns-management.md`
