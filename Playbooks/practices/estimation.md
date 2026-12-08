# Estimating time and price

- **Situation:** "how long will it take", "how much for an app like Talabat", a client wants a fixed price, quoting a feature or a whole project, the client pushes to cut the number by 30%, an integration nobody has used before, a quote in EGP for a six-month project, two projects that want to start the same week.
- **Skip when:** the price is already fixed by a signed contract and the work is inside its scope (track hours, do not re-estimate); a change to signed scope (`practices/change-requests.md` uses the method below).
- **Decision:** estimate only from a written scope (`practices/requirements-scoping.md`) broken into tasks of at most 2 days each, give each task an optimistic, likely and pessimistic figure, and present the total as a range with its assumptions, exclusions and biggest unknown; the risk buffer lives inside the task ranges, never as a separate line the client can negotiate away, and an unknown that could move the total by more than 20% becomes a paid, time-boxed spike or discovery before the fixed price. Task size, buffer percentages and the currency rule are defaults when the owner has none; the owner's rates and the deal rules (`rules/deal-economics.md`) win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A feature or a small project under ~4 weeks: task list, three points per task, range with assumptions |
| Standard | Fixed-price client project: non-coding work as lines, integrations spiked, estimate-vs-actual tracked, quote validity and currency rule |
| Advanced | Projects over 3 months or tenders: paid discovery phase first, estimates calibrated from your own history, phased price |

## Rules

### Minimum — always, never cut

- No number on the call. Say "I will send it by <date>" and estimate from the written scope.
- Every task is at most 2 days (16 h); anything bigger is split until it is not, or it is an unknown.
- Per task: optimistic (O), likely (L), pessimistic (P); expected = (O + 4L + P) / 6. The quote shows the sum of expected and the sum of P as the range.
- The estimate lists its assumptions (users, data volume, devices, languages, who provides content and accounts) and its exclusions. An estimate without them is not sent.
- Security and data-safety work is inside every feature's estimate (validation, permissions, tenant filter, backups); it is never an optional line to cut for price.

### Standard — adds

- Non-coding work is its own set of lines: project setup and CI, staging and production servers, deploys, meetings and status reports, UAT support, data migration, handover and training, warranty. Together they are usually 30–40% on top of build; never 0.
- Each integration (payment gateway, SMS, e-invoicing, courier, bank) is its own line including the days to get sandbox credentials from the client or provider.
- Calendar duration comes from your real available hours (default 25 focused hours a week per person), not from effort divided by 40.
- Record actual hours per task; after each project compute actual ÷ expected and apply that factor to the next estimates of the same kind.
- Quotes in EGP state a validity (default 14 days) and, for work longer than 3 months, either a USD-denominated price or an exchange-rate clause; the wording is confirmed with the owner's accountant or lawyer.
- Buffer by uncertainty, built into L and P: known stack and domain +15–25%, new domain or new integration +40–50%.

### Advanced — adds

- Projects over 3 months start with a paid discovery (default 1–2 weeks) that delivers the signed scope and a fixed price for phase 1 only.
- Reference-class check: compare the total with the last three similar projects; a gap over 30% is explained in writing.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "How much for an app like Talabat?" with no scope | No fixed number. Offer a paid discovery, or a rough order of magnitude labelled "±50%, not a quote" with the five assumptions it rests on |
| Client asks to cut the estimate by 30% | Cut scope, not hours: show which SCOPE lines move to phase 2 to reach the target; the per-task figures stay |
| Client asks to drop permissions, backups or the staging server to lower the price | Refused as a line item; offer fewer features instead. The security and data-loss floor is not priced separately |
| Integration with a bank or government API that has no public sandbox | A time-boxed spike (2–3 days, billed) before the integration is priced; until then the line says "to be quoted after spike" |
| "It's a small change, should take an hour" from the client | Estimated with the same three points; items under 2 h are batched into a monthly bucket, not quoted one by one |
| EGP loses 20% against USD in month 4 of a 6-month fixed-price project | The exchange-rate clause or USD price in the signed quote applies; without one, the owner decides, and the next quote has the clause |
| Data at 100×: estimate assumed 50 users, client says at signing they launch with 5,000 and 30 branches | Re-estimate: lines added for pagination and indexes on every list, a load test, and bigger hosting; the assumption change is written in the quote |
| Twice / parallel: two clients want to start the same week | Calendar dates come from your available hours; the second project's start date moves, its effort figure does not shrink |
| Hostile prospect asks for the per-task sheet, architecture and database design "to compare" before paying anything | Only the range, assumptions, exclusions and biggest unknown are sent; the task sheet and design come inside a paid discovery, so the free quote is not a spec handed to a cheaper vendor |
| Client sends a competitor's lower quote | Compare scope line by line and list what theirs excludes; never lower hours to match |
| Feature depends on content the client must provide (menus, 2,000 product photos) | Content entry is excluded or priced as its own line; the date assumes delivery by a stated day, and every day of delay moves the delivery by a day |

## Example — Standard, estimate sheet

```markdown
| Id | Task (≤ 2 days) | O h | L h | P h | Expected h |
|---|---|---|---|---|---|
| SCOPE-04.1 | Products CRUD with Arabic/English names, image upload, validation | 6 | 10 | 16 | 10.3 |
| SCOPE-04.2 | Product list: search, filters, pagination, index | 4 | 6 | 10 | 6.3 |
| SCOPE-09.1 | Paymob card payment: sandbox, webhook, refund | 10 | 16 | 28 | 17.0 |
| OPS-01 | Staging + production servers, CI, backups, alerts | 8 | 12 | 18 | 12.3 |
| OPS-05 | UAT support, handover, training (2 sessions) | 8 | 12 | 20 | 12.7 |
| Total | | | | | 58.7 (range 58.7–92) |

Assumptions: up to 2,000 products, 3 roles, web only, Chrome/Safari latest 2, Arabic RTL + English.
Client provides: Paymob merchant account and live keys by week 3; logo and product data in the agreed Excel template.
Excluded: mobile apps, data entry, content writing, hosting fees, features not listed above.
Biggest unknown: Paymob account approval time. Validity: 14 days. Price in USD or EGP at the rate of the payment day.
```

The quote shows the range and the price derived from it; the per-task sheet stays internal unless the client asks. Price and payment terms go into the offer (`skills/quote/`).

## Verify

- [ ] `[M]` No task in the sheet exceeds 16 h likely; each quote has assumptions, exclusions and the biggest unknown.
- [ ] `[M]` No sent quote lists security, backups or permissions as an optional line.
- [ ] `[S]` Ops, UAT, handover and integration lines exist; together they are not 0% of build.
- [ ] `[S]` The last finished project has an actual ÷ expected factor recorded.
- [ ] `[A]` Projects over 3 months have a signed discovery deliverable before the phase 1 price.

## Pitfalls

- **One number on the phone** → it becomes the contract → written range from written scope.
- **Estimating only coding** → setup, UAT and handover eat the margin → non-coding lines.
- **Visible "contingency" line** → negotiated to zero → buffer inside task ranges.
- **Effort ÷ 40 h as the calendar** → two projects in parallel slip together → available hours.

## Related

`practices/requirements-scoping.md` · `practices/change-requests.md` · `practices/project-kickoff.md` · `architecture/build-vs-buy.md` · `rules/deal-economics.md` · `skills/quote/`
