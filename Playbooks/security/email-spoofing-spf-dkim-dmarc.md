# Email spoofing: SPF, DKIM, DMARC

- **Situation:** customers got a fake invoice "from us", a pentest says the domain is spoofable, a "send on behalf of the user" or "invite from Ahmed" feature, tenants who want to send as their own domain, domains we own but never send from, lookalike domains phishing our customers.
- **Skip when:** the project owns no domain and sends no email. Publishing SPF, DKIM, DMARC, the `p=none → reject` rollout, sending subdomains and Gmail/Yahoo bulk-sender rules: `devops/email-deliverability-dns.md`; the sending pipeline, bounces and suppressions: `domains/messaging/email.md`; tenant sending domains: `domains/saas/white-label.md`. This file adds the anti-spoofing side those leave out.
- **Decision:** records and rollout follow `devops/email-deliverability-dns.md`; on top, the app never puts a user's or tenant's unverified address in `From` (it goes in `Reply-To`), every header value built from user input is sanitised and handed to the mail library as data, every domain we own that sends nothing publishes the deny-all set, and a weekly check alerts when any of these protections disappears from DNS. Selectors, mailboxes and settings names are defaults when the project has none; aligned DKIM, one SPF record and the no-spoofed-`From` rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any domain: records per the devops file, deny-all on non-sending domains, safe `From` and header values |
| Standard | Production email to customers: DMARC at `p=reject`, weekly protection check, every new sending tool reviewed |
| Advanced | Brand people impersonate (payments, banks, marketplaces) or tenant sending domains: lookalike monitoring, DKIM rotation, BIMI |

## Rules

### Minimum — always, never cut

- One `v=spf1` record per name, under 10 DNS lookups, aligned DKIM (2048-bit) for every service that sends as us, DMARC with `rua` from day one: exactly as `devops/email-deliverability-dns.md`.
- Every domain or subdomain that sends no mail, including brand domains bought only to park, gets `v=spf1 -all`, `v=DMARC1; p=reject` and a null MX (`MX 0 .`). Attackers prefer the domains nobody watches.
- `From` is always our verified address, or a tenant's domain once its DKIM is verified. A user's address goes in `Reply-To`, never in `From`: `"Ahmed via Acme" <notifications@mail.example.com>`.
- The `Reply-To` address of "send on behalf" mail is the signed-in user's verified email, read from the database, never from the request body.
- Display names and every other header value built from user input have CR, LF, quotes, `<`, `>`, `@` and `\` replaced by spaces, are capped at 64 characters, and are passed as structured fields to the mail library, never concatenated into raw headers (header injection).
- A tenant's sending domain is looked up with the tenant filter; another tenant's domain id is `404`.

### Standard — adds

- Target DMARC policy per domain lives in `SystemSettings` (`Email.DmarcTarget.<domain>`, normally `reject`); the rollout itself follows the devops file.
- A weekly job (systemd timer) runs `CheckMailDns` below for every domain in `ops/dns.txt` and alerts on: not exactly one SPF record, more than 9 SPF lookups counted recursively, a missing DKIM selector, or a DMARC policy weaker than the target.
- Every new sending service (CRM, helpdesk, invoicing tool) is a change with an owner: its SPF include or DKIM records go in `ops/dns.txt`, and the next aggregate reports are checked before it sends as us.
- An unknown source in DMARC aggregate reports sending as our domain in volume is a security event, not a deliverability note (`security/security-events.md`).

### Advanced — adds

- Lookalike-domain monitoring (typos, `-eg`, other TLDs, Arabic transliterations) with takedown steps written down; the most likely ones registered and parked with the deny-all set.
- DKIM keys rotated yearly: publish a new selector, switch signing, remove the old selector after a week.
- BIMI only after `p=quarantine` or `p=reject` at 100%; Gmail also needs a mark certificate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User sets display name `"PayPal Support" <x@evil.com>\r\nBcc: …` | CR, LF, quotes, brackets and `@` become spaces; the name is capped at 64 chars and sent as `PayPal Support x evil.com Bcc: … via Acme` from our address: one header, no injected `Bcc` |
| Invite form posts `ReplyTo: ceo@victim.com` in the body | Ignored: `Reply-To` is the signed-in user's verified email from the database |
| Tenant asks to send as `billing@tenant.com` before verifying that domain | Sent from our domain with the tenant name and `Reply-To: billing@tenant.com`; their `From` is used only after DKIM verification |
| Tenant B sends with tenant A's verified sending-domain id | The domain lookup carries B's `TenantId` → `404`; A's domain is never used for B |
| `example.org` bought for the brand, never used, spoofed in a phishing wave | Already has `-all`, `p=reject` and null MX, so receivers reject the spoof |
| A marketing tool's include pushes SPF to 11 recursive lookups | The weekly check alerts (`SPF lookups: 11`); the tool moves to its own subdomain, no existing include is deleted |
| A setup wizard adds a second `v=spf1` record | The weekly check alerts (`SPF records: 2`); merged into one the same day |
| DMARC on a sending domain quietly reset to `p=none` during a DNS migration | The weekly check alerts (`DMARC policy: none`, target `reject`) |
| An unknown IP sends 20,000 messages a day as `@example.com` in aggregate reports | With `p=reject` they are rejected; the source is logged as a security event and investigated (leaked SMTP credentials or spoofing) |
| 100×: one million emails a day, 40 owned domains | Volume adds no DNS work for us; the weekly check is about 5–20 DNS queries per domain with a 10-level include cap, under a minute in total |
| Twice / parallel: two people change the same domain's records from different tools | `ops/dns.txt` is the source (`devops/dns-management.md`); the weekly check catches the lost or doubled record |

## Example — Standard, Bun

```ts
import { resolveTxt } from "node:dns/promises"

export function SafeDisplayName(Raw: string) {
  return Raw.replace(/[\r\n"<>@\\]/g, " ").replace(/\s+/g, " ").trim().slice(0, 64)
}

export const BuildSender = (UserName: string, VerifiedUserEmail: string) => ({
  From: { Name: `${SafeDisplayName(UserName)} via Acme`, Address: GetSetting("Email.FromAddress") as string },
  ReplyTo: VerifiedUserEmail,
})

const Txt = async (Name: string) => (await resolveTxt(Name).catch(() => [])).map((C) => C.join(""))
const IsSpf = (R: string) => /^v=spf1(\s|$)/i.test(R)

export async function SpfLookups(Domain: string, Depth = 0): Promise<number> {
  if (Depth > 10) return 99
  const Record = (await Txt(Domain)).find(IsSpf) ?? ""
  let Count = 0
  for (const Term of Record.split(/\s+/).slice(1)) {
    const Nested = /^[+?~-]?(?:include:|redirect=)(.+)$/i.exec(Term)
    if (Nested) Count += 1 + (await SpfLookups(Nested[1], Depth + 1))
    else if (/^[+?~-]?(a|mx|exists|ptr)([:/]|$)/i.test(Term)) Count += 1
  }
  return Count
}

export async function CheckMailDns(Domain: string, Selectors: string[]) {
  const Problems: string[] = []
  const Spf = (await Txt(Domain)).filter(IsSpf)
  if (Spf.length !== 1) Problems.push(`SPF records: ${Spf.length}`)
  const Lookups = await SpfLookups(Domain)
  if (Lookups > 9) Problems.push(`SPF lookups: ${Lookups}`)
  const Dmarc = (await Txt(`_dmarc.${Domain}`)).find((R) => R.startsWith("v=DMARC1"))
  const Policy = /;\s*p=(none|quarantine|reject)/i.exec(Dmarc ?? "")?.[1]?.toLowerCase()
  const Rank = { none: 0, quarantine: 1, reject: 2 } as const
  const Target = GetSetting(`Email.DmarcTarget.${Domain}`) as keyof typeof Rank
  if (!Policy || Rank[Policy as keyof typeof Rank] < Rank[Target]) Problems.push(`DMARC policy: ${Policy ?? "missing"}, target ${Target}`)
  for (const S of Selectors) if ((await Txt(`${S}._domainkey.${Domain}`)).length === 0) Problems.push(`DKIM selector missing: ${S}`)
  return Problems
}
```

`VerifiedUserEmail` is loaded from the signed-in user's row. A selector published as a `CNAME` to the provider resolves through to its `TXT`, so the check works for both. `rua` mailboxes receive XML; feed them to a report parser rather than reading raw XML.

Other stacks: Google Workspace, Microsoft 365, SES, Postmark and SendGrid document their own include and DKIM records; follow theirs, keep the single-record, alignment and `From` rules.

## Verify

- [ ] `[M]` A display name containing CR/LF and `<evil@x>` produces a single clean `From` header with our address.
- [ ] `[M]` An invite request with a `ReplyTo` field in the body sends with the user's verified email instead.
- [ ] `[M]` Every non-sending domain in `ops/dns.txt` has `-all`, `p=reject` and a null MX.
- [ ] `[S]` `CheckMailDns` reports a second SPF record and a `p=none` policy added in staging DNS.
- [ ] `[A]` A lookalike-domain alert reaches the owner within a day of registration.

## Pitfalls

- **`From: user@gmail.com` sent through our provider** → DMARC fails at Gmail, mail lost or flagged, and users learn to trust spoofs → our address plus `Reply-To`.
- **Building headers with string concatenation** → a CR/LF in a name adds `Bcc` or a second body → structured fields and the sanitiser.
- **Staying at `p=none` forever** → reports, no protection → a target in settings and a weekly check against it.
- **No records on parked domains** → the easiest domain to spoof → deny-all set.

## Related

`devops/email-deliverability-dns.md` · `devops/dns-management.md` · `domains/messaging/email.md` · `domains/saas/white-label.md` · `security/security-events.md` · `security/dns-subdomain-takeover.md`
