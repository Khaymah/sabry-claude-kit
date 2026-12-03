# Email spoofing: SPF, DKIM, DMARC

- **Situation:** customers got a fake invoice "from us", a pentest says the domain is spoofable, "set up SPF/DKIM/DMARC", Gmail or Yahoo bulk-sender requirements, emails going to spam after a new provider, a "send on behalf of the user" feature, tenants sending from their own domains, domains we own but never send from.
- **Skip when:** the project owns no domain and sends no email. Sending pipeline, templates, bounces and suppressions: `domains/messaging/email.md`; tenant sending domains: `domains/saas/white-label.md`; reading inbound mail: `domains/messaging/inbound-email.md`.
- **Decision:** every domain we own publishes exactly one SPF record under 10 DNS lookups, 2048-bit DKIM for each sending service, and DMARC that starts at `p=none` with aggregate reports and reaches `p=reject` once reports show only our own aligned sources; domains that never send publish a deny-all set; and the app never puts a user's or tenant's unverified address in `From`. Selectors, report mailboxes and the rollout pace are defaults when the project has none; alignment, one SPF record and the no-spoofed-`From` rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any domain: SPF, DKIM, DMARC `p=none` with reports, deny-all on non-sending domains, safe `From` headers |
| Standard | Production email to customers: separate sending subdomains, DMARC moved to `p=reject`, bulk-sender rules met, a weekly DNS check |
| Advanced | Brand people impersonate (payments, banks, marketplaces) or tenant sending domains: lookalike-domain monitoring, BIMI, per-tenant DKIM rotation |

## Rules

### Minimum — always, never cut

- One `TXT` record starting `v=spf1` per name. Two SPF records make SPF fail (`permerror`) for every message.
- SPF stays under 10 DNS-querying terms (`include`, `a`, `mx`, `exists`, `redirect`, nested ones count); never `ptr`, never `+all`. End with `~all` while DMARC is at `none`, `-all` once the source list is known.
- DKIM is signed by every service that sends as our domain (transactional provider, marketing tool, helpdesk, Google Workspace) with a 2048-bit key under its own selector.
- DMARC at `_dmarc.<domain>`: `v=DMARC1; p=none; rua=mailto:dmarc@<domain>` at first. A message passes only when SPF or DKIM passes **and** its domain aligns with the `From` domain; a provider's own bounce domain passing SPF does not help.
- A domain or subdomain that sends no mail gets `v=spf1 -all`, `v=DMARC1; p=reject` and a null MX (`MX 0 .`). Attackers prefer the domains nobody watches.
- `From` is always our verified address (or a tenant's verified domain). A user's own address goes in `Reply-To`, never in `From` ("Ahmed via Acme" `<notifications@mail.example.com>`).
- Display names and every header value built from user input are stripped of CR, LF, quotes, `<`, `>` and `@`, capped at 64 characters, and encoded by the mail library, never concatenated into raw headers (header injection).

### Standard — adds

- Separate subdomains per stream (`mail.example.com` transactional, `news.example.com` marketing), each with its own SPF, DKIM and DMARC, so a marketing complaint spike does not hurt password-reset mail.
- Rollout: `p=none` until two weeks of aggregate reports show only known, aligned sources; then `p=quarantine; pct=25`, then 100, then `p=reject`. Set `sp=reject` for unused subdomains.
- Every new sending service is a change with an owner: its SPF include or DKIM CNAMEs are added and the next reports checked before it goes live.
- Marketing email to Gmail and Yahoo at volume (their threshold, about 5,000 a day, confirm the current rule) carries aligned SPF and DKIM, DMARC of at least `p=none`, a one-click unsubscribe (`List-Unsubscribe` plus `List-Unsubscribe-Post: List-Unsubscribe=One-Click`), and stays under a 0.3% spam rate.
- A weekly job reads our SPF, DKIM selectors and DMARC from DNS and alerts on: more than one SPF record, an SPF lookup count over 9, a missing selector, or a DMARC policy weaker than the recorded target.
- Aggregate reports go to a parsing service or a mailbox someone reads weekly; reports sent to another domain need that domain's authorisation record (`<our-domain>._report._dmarc.<their-domain>`).

### Advanced — adds

- Lookalike-domain monitoring (typos, `-eg`, other TLDs) with takedown steps written down; the most likely ones registered and parked with the deny-all set.
- DKIM keys rotated yearly: publish a new selector, switch signing, remove the old selector after a week.
- BIMI only after `p=quarantine` or `p=reject` at 100%; Gmail also needs a mark certificate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Marketing tool added with its own SPF `include`, pushing the count to 11 | The weekly check alerts before go-live; flatten by moving that tool to its own subdomain, never by deleting another include |
| A second `v=spf1` record added by a new provider's setup wizard | Merged into the one record the same day; the check alerts on two records |
| Provider sends with its own bounce domain (`bounces.provider.com`) and signs DKIM `d=provider.com` | DMARC fails alignment; configure a custom return-path or DKIM on our domain before sending real mail |
| Moving DMARC to `p=reject` while the helpdesk still sends unsigned mail | Reports show the helpdesk source failing; it is signed first, then the policy moves |
| User sets display name `"PayPal Support" <x@evil.com>\r\nBcc: …` | CR, LF, quotes, brackets and `@` become spaces, the name is capped at 64 chars and sent as "PayPal Support x evil.com Bcc: … via Acme" from our address: one header, no injected `Bcc` |
| Tenant asks to send as `billing@tenant.com` before verifying that domain | Sent from our domain with the tenant name and `Reply-To: billing@tenant.com`; their `From` is used only after DKIM verification |
| Tenant B tries to use tenant A's verified sending domain id | The domain lookup carries B's `TenantId` → `404`; A's domain is never used for B |
| Forwarded mail (mailing list, university forwarder) breaks SPF | DKIM still aligns, so DMARC passes; this is why DKIM is required, not optional |
| `example.org` we bought for the brand but never use, spoofed in a phishing wave | Already has `-all`, `p=reject` and null MX, so receivers reject the spoof |
| 100×: one million emails a day across three providers | DNS answers are cached by receivers, so volume adds no lookups; per-stream subdomains keep each provider's reputation separate; the weekly check is a handful of DNS queries |
| Twice / parallel: two people edit the same DNS record set from different tools | DNS changes go through one owner or CI from the inventory (`security/dns-subdomain-takeover.md`); the weekly check catches a lost edit |

## Example — Standard, DNS records and Bun

```txt
mail.example.com.                      TXT   "v=spf1 include:amazonses.com -all"
s2026._domainkey.mail.example.com.     CNAME s2026.dkim.provider.example.
_dmarc.mail.example.com.               TXT   "v=DMARC1; p=reject; rua=mailto:dmarc@example.com; adkim=r; aspf=r"
_dmarc.example.com.                    TXT   "v=DMARC1; p=reject; sp=reject; rua=mailto:dmarc@example.com"
parked-brand.org.                      TXT   "v=spf1 -all"
_dmarc.parked-brand.org.               TXT   "v=DMARC1; p=reject"
parked-brand.org.                      MX    0 .
```

```ts
import { resolveTxt } from "node:dns/promises"

export function SafeDisplayName(Raw: string) {
  return Raw.replace(/[\r\n"<>@\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64)
}

export const BuildSender = (UserName: string, UserEmail: string) => ({
  From: { Name: `${SafeDisplayName(UserName)} via Acme`, Address: GetSetting("Email.FromAddress") as string },
  ReplyTo: UserEmail,
})

export async function CheckMailDns(Domain: string, Selectors: string[]) {
  const Txt = async (Name: string) => (await resolveTxt(Name).catch(() => [])).map((C) => C.join(""))
  const Problems: string[] = []
  const Spf = (await Txt(Domain)).filter((R) => R.toLowerCase().startsWith("v=spf1"))
  if (Spf.length !== 1) Problems.push(`SPF records: ${Spf.length}`)
  const Dmarc = (await Txt(`_dmarc.${Domain}`)).find((R) => R.startsWith("v=DMARC1"))
  const Policy = /;\s*p=(none|quarantine|reject)/i.exec(Dmarc ?? "")?.[1]
  if (Policy !== GetSetting(`Email.DmarcTarget.${Domain}`)) Problems.push(`DMARC policy: ${Policy ?? "missing"}`)
  for (const S of Selectors) if ((await Txt(`${S}._domainkey.${Domain}`)).length === 0) Problems.push(`DKIM selector missing: ${S}`)
  return Problems
}
```

`UserEmail` comes from the signed-in user's verified address, not from the request body. The weekly job also counts SPF lookups by expanding each `include` recursively (a small resolver loop or a maintained library) and alerts above 9. `rua` mailboxes receive XML reports; feed them to a report parser rather than reading raw XML.

Other stacks: Google Workspace, Microsoft 365, SES, Postmark and SendGrid each document their SPF include and DKIM CNAMEs; follow theirs, keep the single-record and alignment rules.

## Verify

- [ ] `[M]` `dig TXT example.com` and each sending subdomain show exactly one `v=spf1` record; DMARC exists with `rua`.
- [ ] `[M]` A test message to a Gmail inbox shows `spf=pass`, `dkim=pass`, `dmarc=pass` in "Show original".
- [ ] `[M]` A display name containing CR/LF and `<evil@x>` produces a single clean `From` header with our address.
- [ ] `[S]` DMARC for every sending domain is `p=reject` after the rollout; non-sending domains have the deny-all set.
- [ ] `[S]` The weekly check alerts when a second SPF record is added in staging DNS.
- [ ] `[A]` A lookalike-domain alert reaches the owner within a day of registration.

## Pitfalls

- **`From: user@gmail.com` sent through our provider** → DMARC fails at Gmail, mail lost or flagged, and it teaches users to trust spoofs → our address plus `Reply-To`.
- **Staying at `p=none` forever** → reports, no protection → planned move to `reject`.
- **Adding every tool's `include` to the root domain** → over 10 lookups, SPF breaks for everything → per-stream subdomains.
- **No records on parked domains** → the easiest domain to spoof → deny-all set.

## Related

`domains/messaging/email.md` · `domains/saas/white-label.md` · `domains/messaging/inbound-email.md` · `security/dns-subdomain-takeover.md` · `domains/crm/email-campaigns.md`
