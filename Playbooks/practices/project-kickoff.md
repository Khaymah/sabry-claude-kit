# Project kickoff

- **Situation:** "the client signed, what now", the first meeting, who decides on the client side, which WhatsApp group, the client wants you to start before paying, buying the domain and hosting, Apple and Google developer accounts, the client's IT sends the root password on WhatsApp, a Gulf client with a different weekend.
- **Skip when:** a small change for an existing client already running under a kickoff note (update that note instead).
- **Decision:** work starts only after the signed scope and the deposit, with one kickoff meeting and a one-page kickoff note in the repo that fixes the decision maker, the channels, the status cadence, the accounts the client owns, the client deliverables with dates, the environments and the top risks; every production asset (domain, hosting, provider and store accounts) is created in the client's name with access delegated to you, and every credential moves through a password manager, never chat. Deposit size, cadence and channel names are defaults when the owner has none; the signed contract wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small project, one client contact: deposit, decision maker, channel, client-owned accounts, kickoff note |
| Standard | Paying client with several stakeholders: weekly status, demo every 2 weeks, risk list, environments plan, store account lead times |
| Advanced | Enterprise or government client: RACI, steering meeting monthly, security and access forms, named deputies |

## Rules

### Minimum — always, never cut

- No work before the signed scope and the deposit (default 30–50% of the first milestone) has arrived.
- One named decision maker on the client side, plus a named deputy for absences. Instructions from anyone else are input, not decisions.
- One working channel (a WhatsApp group is fine); decisions, approvals and dates are confirmed by email or in the tracker the same day.
- The client owns production assets: domain, DNS, hosting, database backups storage, payment merchant account, SMS/email providers, Apple and Google developer accounts, analytics. Created with the client's email and card; you get your own user on each with the least role that works.
- Credentials arrive through a shared vault (Bitwarden, 1Password) or are created as your own user; a password pasted in chat is rotated after first use. You never share a login with the client's staff.
- The repo lives in the client's GitHub organisation from day one, or in yours with a written transfer at handover (`practices/client-handover.md`).

### Standard — adds

- Kickoff note in `Plan/kickoff.md` (in a project run by `/sabry-kit:kit-project`: the kickoff record of `Plan/Project/03-plan.md`, with the level in `.agents/project.md`): contacts, decision maker and deputy, working hours and weekend of each side, channels, status day, demo cadence, environments, client deliverables with dates, risks, project level (recorded in `.agents/memory/` as `Level: …`).
- Status report on a fixed weekday: done, next, waiting on client, dates at risk. Bad news goes out the day it is known, with options.
- Demo on staging every 2 weeks (`devops/staging-environment.md`); the decision maker attends or the demo moves.
- Long lead items start on day 1: Apple organisation account (needs a D-U-N-S number, often weeks), payment gateway merchant approval, e-invoicing credentials, SMS sender name registration.
- Top 5 risks with owner and mitigation; reviewed at each status report.

### Advanced — adds

- RACI per workstream; monthly steering meeting with the sponsor.
- Client security forms (access requests, NDA per person, VPN) filed in the first week, since approvals take weeks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client asks to "start now, the deposit comes next week" | Only unpaid preparation you choose to give (reading, questions); no code, no servers. Start date counts from the deposit |
| Client asks you to buy the domain and hosting on your card "to save time" | Refused, or bought and invoiced with a written transfer at handover; the default is the client's account and card from day one |
| Client's IT sends the server root password in the WhatsApp group | Use it once to create your personal user with an SSH key, disable root login and password authentication (`devops/vps-setup.md`), ask them to rotate it, and say so in the group without repeating it |
| Two partners of the client give opposite instructions | Only the named decision maker decides; you reply in the group asking them to confirm, and record the answer in the tracker |
| Gulf client works Sunday–Thursday or Monday–Friday (UAE); you work Sunday–Thursday | The overlap days and the meeting slot are written in the kickoff note; S1 coverage outside the overlap follows `practices/solo-on-call.md` |
| Decision maker travels for 3 weeks during design approvals | The deputy approves; with no deputy, dates move by the absence and the status report says so |
| Data at 100×: 20 people from the client join the project group | Questions are collected into the tracker; one weekly status and one demo cadence; nobody gets answers only in private chats |
| Twice / parallel: you kick off two projects the same month | Each has its own kickoff note and calendar from your real hours (`practices/estimation.md`); the later start date is written, not promised verbally |
| Attacker: an unknown number in the group, claiming to be the client's CEO, asks for the admin password or a new admin user "urgently" | Refused in chat; access changes only on the named decision maker's request through the known channel, confirmed by a call; nobody gets a password by message |
| Client wants you to use their existing developer's account and password | Refused: each person has their own account; shared logins break the audit trail and offboarding |
| Merchant account approval is still pending in week 6 of an 8-week project | The risk was logged on day 1; payment is built against the sandbox, and go-live waits for live keys or launches with cash on delivery, by the decision maker's written choice |

## Example — Standard, kickoff note

```markdown
# Kickoff — <Client> · <Project> · signed 2026-01-04 · deposit received 2026-01-06

Decision maker: <name, title> · Deputy: <name> · Our side: <owner>
Hours: client Sun–Thu 09:00–17:00 (Riyadh) · us Sun–Thu 10:00–18:00 (Cairo)
Channel: WhatsApp group "<Project>" for questions; decisions confirmed by email
Status: every Wednesday by email · Demo: every other Monday, 30 min, on staging
Level: Standard

Accounts (client-owned, we have our own user):
| Asset | Owner email | Our role | Status |
| Domain + DNS (Cloudflare) | it@client | Admin (2FA) | done |
| VPS (Hetzner) | it@client | Member | done |
| Paymob merchant | finance@client | Developer | pending approval |
| Apple organisation account | it@client | App Manager | D-U-N-S requested 2026-01-06 |

Client deliverables: logo (2026-01-10) · product data template (2026-01-20) · printer model (2026-01-08)
Risks: 1. Paymob approval > 4 weeks → build on sandbox, decision by 2026-02-15 …
```

## Verify

- [ ] `[M]` Deposit date and signed scope date are in the kickoff note before the first commit.
- [ ] `[M]` Every production asset in the accounts table is owned by a client email; no asset is on your personal account.
- [ ] `[M]` No password appears in the project chat export or the repo (`gitleaks` on the repo).
- [ ] `[S]` Status reports went out on the agreed weekday for the last 4 weeks.
- [ ] `[S]` Long-lead accounts have a request date recorded in week 1.

## Pitfalls

- **Starting before the deposit** → the first invoice becomes a negotiation → no code before payment.
- **Assets on your account** → a hostage situation at the end, or a domain lost when your card expires → client-owned from day one.
- **Decisions only in chat** → nobody can find what was agreed → confirm by email or tracker.
- **Store and gateway accounts requested late** → launch blocked by paperwork → day-1 requests.

## Related

`practices/requirements-scoping.md` · `practices/estimation.md` · `practices/client-handover.md` · `devops/staging-environment.md` · `devops/vps-setup.md` · `security/secrets.md`
