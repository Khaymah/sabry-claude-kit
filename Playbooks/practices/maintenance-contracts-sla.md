# Maintenance contracts and support SLAs

- **Situation:** "what happens after the warranty", a monthly support retainer, the client asks "do you guarantee 99.9%?", hours bucket used up mid-month, the client stopped paying but still sends bugs, another vendor changed the code and broke it, the hosting card expired, Node or Postgres reaching end of life, pricing support in EGP.
- **Skip when:** the client's own team operates the system and you are not on call (a time-and-materials agreement is enough). How an uptime figure is measured and budgeted: `quality/observability/slo-error-budgets.md`; on-call hours: `practices/solo-on-call.md`.
- **Decision:** support after the warranty is a monthly retainer with a fixed hours bucket, response times per severity within stated coverage hours (never promised resolution times), explicit inclusions (defect fixes, security and OS patching, backup checks, renewals watch, monitoring) and exclusions (new features are change requests, third-party outages, other vendors' changes), hosting passed through at cost, a yearly price review with an exchange-rate clause, and an uptime figure only when something measures it. Hours, response times and terms are defaults when the owner has none; the signed contract wins, and its legal wording is confirmed by the owner's lawyer.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small client after warranty: bucket of hours, severity response table, inclusions and exclusions, monthly report |
| Standard | Paying client in production: patching and backup tests included, coverage tiers, overage rate, EOL upgrades as quoted projects |
| Advanced | Enterprise or SLA client: measured uptime SLA with capped credits, maintenance windows, 24/7 tier with a second person |

## Rules

### Minimum — always, never cut

- Retainer = monthly fee for a bucket of hours (default 8–16 h); unused hours roll over at most one month; overage billed at the agreed rate, monthly in arrears.
- Response times (first meaningful reply, not fix), inside coverage hours: S1 1 h, S2 4 h, S3 2 working days, S4 next planned release (`practices/bug-triage-severity.md`). Resolution is "best effort with continuous work" for S1, never a promised hour.
- Included: defects in delivered scope, security updates of dependencies (`practices/dependency-management.md`), monthly OS patching (`devops/os-patching.md`), certificate and domain renewal watch, uptime and error monitoring, a quarterly restore test (`devops/backups-restore.md`).
- Excluded and billed separately: new features and changes (`practices/change-requests.md`), data entry or data fixes caused by users, defects introduced by other vendors' changes, third-party provider outages, hosting and provider fees.
- Client responsibilities are written: pay hosting and provider accounts, keep access for you active, name one contact who reports issues.
- Monthly report: hours used per item, incidents, patches applied, backup test result, upcoming renewals and end-of-life dates.

### Standard — adds

- Coverage tiers: business hours (default Sunday–Thursday 09:00–18:00 Cairo, or the client's working week for Gulf clients), extended, or 24/7; S1 outside the tier billed at the out-of-hours premium.
- Critical security patches (CVSS 9+ in an exposed component) applied within 72 hours, inside the retainer.
- End-of-life upgrades (runtime, Postgres major, framework major) are announced 6 months ahead and quoted as a project, not squeezed into the bucket (`devops/postgres-major-upgrade.md`).
- Price review yearly; EGP retainers carry an exchange-rate clause or are set in USD; the wording is confirmed with the owner's accountant.
- Term 12 months, 60 days' notice; on termination, the handover checklist applies (`practices/client-handover.md`).

### Advanced — adds

- Uptime SLA only on a measured journey, looser than the internal SLO; credits capped (default 10% of the monthly fee); planned maintenance announced 48 h ahead and excluded as the contract says (`quality/observability/slo-error-budgets.md`).
- 24/7 only with a second named person (`practices/solo-on-call.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Retainer unpaid for two months; client reports an S1 | The contract decides: work per incident at the out-of-hours rate after written acceptance, or suspended support with notice; production is never taken down over the dispute |
| Client's new vendor edited the checkout code; checkout breaks | Excluded from the retainer: diagnosed and fixed as billable work; your response times do not apply to code you did not write or review |
| Hosting provider suspends the server because the client's card expired | Client responsibility; the renewal watch should have warned 30 and 7 days before; you restore service once paid and log the incident |
| Paymob is down for 3 hours | Third-party outage: not a breach; you inform the client, enable the fallback (cash on delivery) if built, and record it in the monthly report |
| S1 mid-month when the bucket is already used | S1 is fixed first; hours beyond the bucket are overage at the agreed rate, reported the same day |
| Critical CVE in Nginx or OpenSSL on a Thursday evening | Patched within 72 h under the retainer; outside coverage hours only if the client's tier covers it or the exposure is active |
| Data at 100×: client's database grew from 5 GB to 500 GB in a year | Monthly report flags disk and backup times; a bigger server, partitioning or archiving is quoted as a change, not absorbed (`quality/performance/capacity-planning.md`) |
| Twice / parallel: the same S2 reported by the client's two branches and by your alert | One item; response time counts from the first report |
| Attacker: an ex-employee of the client still has an admin account | Found in the quarterly access review included in the retainer; disabled on the client contact's confirmation the same day |
| Node or Bun version used by the app reaches end of life in 5 months | Announced in the monthly report with a quoted upgrade project; staying on an unsupported runtime is the client's written decision |

## Example — Standard, SLA schedule (contract annex)

```markdown
Support retainer — <Client> — from 2026-05-01, 12 months, 60 days' notice
Fee: USD 600 / month for 12 hours · Overage: USD 55 / h · Unused hours: roll over 1 month
Coverage: Sun–Thu 09:00–18:00 Africa/Cairo, excluding Egyptian public holidays

| Severity | Definition | First response | Work |
|---|---|---|---|
| S1 | Down, money wrong, data lost or exposed | 1 h in coverage | Continuous until mitigated |
| S2 | Main flow broken for some, no workaround | 4 h in coverage | Next working day |
| S3 | Broken with a workaround | 2 working days | Next release |
| S4 | Cosmetic, text | Next release planning | Scheduled |

Included: defects in delivered scope · dependency security updates · monthly OS patching ·
quarterly restore test · uptime and error monitoring · renewals watch · monthly report
Excluded: new features (change requests) · third-party outages · other vendors' changes ·
user data entry · hosting and provider fees (paid by the client directly)
Out of hours S1: 1.5× (weekdays), 2× (Fri, Sat, holidays)
```

## Verify

- [ ] `[M]` The contract annex has the severity table, inclusions, exclusions and coverage hours.
- [ ] `[M]` Monthly reports for the last 3 months list hours used, patches, restore test and renewals.
- [ ] `[S]` The last critical CVE in an exposed component was patched within 72 h (dates in the report).
- [ ] `[S]` Every end-of-life date for runtime and database is listed with its quote date.
- [ ] `[A]` The SLA figure in the contract comes from a monitor with 12 months of history and is looser than the SLO.

## Pitfalls

- **Promising resolution times** → breached by a provider outage you cannot control → response times only.
- **"Unlimited support" for a fixed fee** → features smuggled in as bugs → bucket plus change requests.
- **EOL upgrades inside the bucket** → months of unpaid work → announced and quoted.
- **No exclusions for other vendors** → you pay for their mistakes → written exclusion.

## Related

`practices/solo-on-call.md` · `practices/bug-triage-severity.md` · `practices/change-requests.md` · `practices/client-handover.md` · `quality/observability/slo-error-budgets.md` · `devops/os-patching.md`
