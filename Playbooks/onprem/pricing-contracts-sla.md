# On-prem pricing, contract and SLA

- **Situation:** "how do we price software the client installs themselves", perpetual or annual license, "what is the yearly maintenance fee", the client asks for source code escrow, "do updates cost extra", an old version still running with no contract, a quote that is a one-time fee with nothing recurring.
- **Skip when:** we host and operate the system as SaaS (`domains/saas/`); a support-only retainer on a system we host (`practices/maintenance-contracts-sla.md`, which this file extends for on-prem).
- **Decision:** the deal is three lines: a license (perpetual, or annual subscription for modules and editions), an implementation fee (install, integration, migration, training) priced separately, and an annual maintenance contract (AMC) of 18-25% of the license price (default 20%) as the recurring revenue. Maintenance includes updates, security patches and support within response SLAs; custom work and onsite visits are billable. The version support window is tied to an active AMC; the license file's `SupportUntil` is the technical mirror of the contract and only gates updates and support: a `Perpetual` license (`ExpiresAt` null) never expires, and only a `Subscription` license has an `ExpiresAt` that drives `Valid`, `Expiring`, `Grace`, `Expired` (`onprem/license-enforcement.md`). Percentages, hours and credits are defaults when the owner has none; the signed contract and the owner's lawyer decide the legal wording.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small client: license, implementation fee, AMC, response table, inclusions and exclusions written in the offer |
| Standard | Several on-prem clients: support tiers, version window, renewal rules, billable rate card, escrow clause on request |
| Advanced | Government or bank: tender-style SLA with service credits, escrow with an agent, security addendum, local-currency price list with an exchange-rate clause |

## Rules

### Minimum — always, never cut

- Offer has four separate priced lines: License, Implementation, First-year AMC, Optional modules (each module has its own license price and its own AMC share). Never one lump sum.
- AMC defaults to 20% of the list license price per year (range 18-25%), invoiced yearly in advance, starting after the warranty (default 90 days after acceptance); it is based on the current list price, not the discounted one, unless the contract says otherwise.
- Included in AMC: new releases and patch releases of licensed modules, security patches, defect fixes in delivered scope, support within the tier, license file renewal (`onprem/license-file-activation.md`), remote diagnosis through the support bundle (`onprem/diagnostics-support-bundle.md`).
- Billable on top: custom development and integrations (`onprem/client-customizations.md`), onsite visits, data migration, extra training, restore or recovery caused by the client's infrastructure, support on unsupported versions, new modules.
- Response times (first meaningful reply, not fix), inside coverage hours: S1 4 h, S2 1 working day, S3 3 working days; no fix-time promise. Define S1 as "production down or data at risk" (`practices/bug-triage-severity.md`). These S1/S2 times are on-prem defaults and differ on purpose from the retainer table in `practices/maintenance-contracts-sla.md`.
- The client pays for their own servers, OS, backups storage and network; we are not liable for outages of the client's infrastructure.
- Lapsed AMC: the product keeps running (a `Perpetual` license never expires; `SupportUntil` is never copied into `ExpiresAt`), but no updates and no fixes; we send one notice per critical CVE; renewing after a lapse carries a reinstatement fee (the missed years of AMC plus 10%).
- Warranty (default 90 days after acceptance) covers defects only, never new requirements.
- Freelancer-Trap: a one-time price under the owner's floor (default $5K, `rules/deal-economics.md`) with no AMC is declined or repriced (raise the license, add a mandatory AMC, or productize it as a fixed package); say so in the quote notes before sending.

### Standard — adds

- Support tiers: Business (Sunday-Thursday 09:00-17:00 local, S1 4 h), Extended (same days 08:00-22:00, S1 2 h, price +30%), 24/7 (S1 1 h, only with a named second person, `practices/solo-on-call.md`, price +60%). The tier is a line in the AMC.
- Version support window: the last two minor lines get patches and security fixes while the AMC is active; there is no LTS; older versions get a one-time "upgrade first" answer. Support dates are in the contract and in the license `SupportUntil` (`onprem/versioning-release-channels.md`).
- Perpetual license (`Type: Perpetual`, `ExpiresAt` null): a major version upgrade (2.x to 3.x) is included while the AMC is active, or priced at 50% of the new license if lapsed over one year. Annual subscription (`Type: Subscription`): all upgrades included while it is paid; at `Expired` licensed modules go read-only.
- Renewal: AMC notice 60 days before; the price rises at most CPI or 7% a year; a client that renews late gets `SupportUntil` extended from the old end date, not from the payment date, only within a 30-day gap.
- Rate card in the contract: remote day rate, onsite day rate plus travel and per diem, minimum 4 hours per call-out; local-currency prices carry an exchange-rate clause against USD reviewed yearly.
- Modules are licensed per module and per edition; adding a module later adds its AMC share from the activation date, prorated.
- Escrow on request: source and build instructions deposited with an agent (or a sealed copy held by the client's lawyer) and released only on defined events (we cease business, stop support during an active AMC, bankruptcy); the client pays the escrow fee; the deposit is refreshed each major release. The escrow gives no right to use the source otherwise (`practices/open-source-licences.md`).
- Contract carries: license scope (instance, seats, modules, environment count, one production plus one non-production), no resale, no reverse engineering of the license check, data ownership stays with the client, liability cap equal to fees paid in the last 12 months, governing law named.

### Advanced — adds

- Service credits only for a measured response-time miss: 5% of the quarterly AMC share per missed S1 response, capped at 20%; no credit for resolution time or the client's infrastructure.
- Security addendum: patch timelines (critical in 72 h), penetration test findings handling, handover of the security items in `onprem/security-handover.md`.
- Tender mode: a compliance matrix answers each SLA line; anything we cannot meet is written as an exception, never silently accepted (`skills/quote`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client wants a perpetual license for $3K, no AMC | Freelancer-Trap: decline or reprice (license $6K+, AMC mandatory, or a fixed package with a 12-month paid support line) |
| AMC unpaid for 2 years, client asks for a patch | Reinstatement fee applies (missed years plus 10%); the product keeps running with no updates or fixes; one critical-CVE notice per CVE is still sent, free, for the version they run |
| Client demands escrow for a $10K deal | Offered as an add-on at their cost; refused if the fee exceeds 20% of the deal without a bigger price |
| Client's own team changed the code | Support ends for that instance until it is restored to the released build; our hours are billable (`onprem/client-customizations.md`) |
| Client on a version 3 releases old | Told to upgrade first; the upgrade is included in AMC if active, with a billable fixed-price assistance option |
| Currency drops 30% against USD | Exchange-rate clause adjusts the next invoice; the signed price list shows the reference rate |
| Data at 100×: 100 clients, each with its own renewal date | A `Contracts` sheet or table with `SupportUntil` per client and a monthly renewal report (`onprem/fleet-version-tracking.md`); invoices go out 60 days before |
| Twice / parallel: the client signs two AMC quotes for the same instance | One active contract per `InstanceId`; the second becomes an extension of `SupportUntil`, never a second term |
| Client asks for "free updates forever" | Not offered; perpetual license plus AMC is the model, stated in the offer |

## Example — Standard, offer and clause list

| Line | Basis | Default |
|---|---|---|
| License, core | One-time per instance | List price P |
| License, module X | One-time per module | Listed per module |
| Implementation | Fixed fee or days | Install, import, training, acceptance |
| AMC year 1 | 20% x (core + modules) | Starts day 91 after acceptance |
| Extended support tier | AMC x 1.3 | Optional |
| Onsite day | Rate card | Plus travel; minimum 4 h |

Contract clauses, in order: parties and instance (`InstanceId`) · license scope and restrictions · delivery and acceptance (`onprem/handover-docs-training.md`) · warranty 90 days · AMC inclusions and exclusions · severity table and coverage hours · version support window · renewal, lapse and reinstatement · client responsibilities (infrastructure, backups, a named contact) · escrow (if requested) · liability cap and governing law · confidentiality and data ownership · termination and what the client keeps (the installed version, its data, a final export).

## Verify

- [ ] `[M]` the quote shows license, implementation, AMC and modules as separate lines with the AMC percentage written.
- [ ] `[M]` the contract states what happens at AMC lapse (keeps running, no updates), and the warranty length.
- [ ] `[M]` a quote under the owner's floor with no AMC has the Freelancer-Trap note and an alternative.
- [ ] `[S]` each contract has a `SupportUntil` that matches the license file issued (`LicenseId` recorded).
- [ ] `[S]` renewal invoice is scheduled 60 days before `SupportUntil`.
- [ ] `[A]` every tender SLA line has a response in the compliance matrix, with exceptions listed.

## Pitfalls

- **Setting the perpetual license's `ExpiresAt` = `SupportUntil`** → modules go read-only when the AMC lapses, contradicting "keeps running" → `ExpiresAt` null for `Perpetual`; `SupportUntil` gates updates only.
- **Giving updates free "for the first years" with no end** → no recurring revenue, an unlimited support burden → the first year of AMC is priced in the offer and starts after warranty.
- **AMC calculated on the discounted price** → the client gets a double discount forever → base on list price in the contract.
- **Promising a fix time** → every S1 becomes a breach → promise response, work continuously.
- **Supporting any old version** → a solo dev maintains five codebases → the two-minor-line window (no LTS) and the upgrade-first rule.
- **Escrow released on "dissatisfaction"** → the source leaks → only the listed release events.
- **Selling the license without the implementation line** → free installation work → implementation always priced separately.

## Related

`practices/maintenance-contracts-sla.md` · `practices/client-handover.md` · `practices/change-requests.md` · `onprem/license-file-activation.md` · `onprem/versioning-release-channels.md` · `onprem/client-customizations.md` · `onprem/fleet-version-tracking.md` · `onprem/handover-docs-training.md` · `skills/quote`
