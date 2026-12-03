# Bug triage and severity

- **Situation:** the client says "the system is broken" with a screenshot, deciding how urgent a bug is, the angry VIP client and the logo colour, "it doesn't work" with no steps, fifty reports after a release, a bug that is really a feature request, can't reproduce, a customer's card number in a WhatsApp screenshot, which bugs go in the hotfix.
- **Skip when:** the site is down or data is exposed right now (run `practices/incident-postmortem.md` first; triage the leftovers after); a request with no signed SCOPE line behind it (`practices/change-requests.md`).
- **Decision:** every report gets a type and a severity within one working day, set by impact (money, data, security, how many users, workaround) and never by the reporter's tone: S1 money wrong, data lost or exposed, security hole or everyone blocked; S2 a main flow broken for some users with no workaround; S3 broken with a workaround; S4 cosmetic or text. Severity decides the path: S1 and S2 go to the hotfix process, S3 to the next release, S4 to the backlog. Response times and the S1–S4 names are defaults when the contract has none; the contract's own severity table wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any production system: type + severity per report, one tracker, reproduce before fixing |
| Standard | Paying client: response clock per severity, duplicate clustering, known-errors list, weekly triage review |
| Advanced | SLA or many clients: triage rota, severity audit monthly, metrics (time to triage, reopen rate) |

## Rules

### Minimum — always, never cut

- Type first: bug (violates a signed SCOPE line or worked before), change request, usage question, data problem (wrong data entered), third-party outage, cannot reproduce.
- Severity by impact, mapped to `practices/incident-postmortem.md`: S1 = SEV1 (a money error for a single customer is still S1 and takes the hotfix path, while its incident update cadence is SEV2's), S2 = SEV2, S3 = SEV3, S4 = cosmetic or wording. UAT mapping: Blocker = S1 or S2, Major = S3, Minor = S4 (`quality/testability/uat-checklists.md`).
- Any money error, even for one customer, is S1. Any report of seeing another company's or branch's data is S1 and an incident.
- Security reports are S1 until shown otherwise and are handled privately, never discussed in the shared client group.
- Reproduce before fixing: exact steps, account and role, time in Cairo, device and browser, expected and actual. Ask for exactly what is missing, once, in one message.
- One tracker item per root cause; reports from WhatsApp, calls and email are copied into it the same day.
- Screenshots with personal data, card numbers or passwords are not stored in the tracker; ask the sender to delete them from the chat and to change the password if one was shown.

### Standard — adds

- Response clock (first reply with type, severity and next step), within the contract's coverage hours: S1 1 h, S2 4 h, S3 2 working days, S4 next release planning.
- Every bug fix follows the bugfix row of `Reference/definition-of-done.md`: a test that fails before the fix, root cause named, the same mistake searched for elsewhere.
- Duplicate clustering: several reports with the same cause are linked to one item; the count of reports raises priority within a severity, never the severity itself.
- Known-errors list in project memory: symptom → cause → workaround, so the next report is answered in minutes.
- Severity is re-evaluated when new facts arrive (more users affected, a workaround found) and the change is noted.

### Advanced — adds

- Weekly triage review of all open S2–S3; monthly audit of severities that were raised or lowered and why.
- Metrics: time to triage, time to fix per severity, reopen rate; reported in the monthly status.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client's general manager calls angrily: the logo on the invoice is 2 px off | S4: next release; the reply is polite and gives the release date |
| One customer was charged twice by card | S1 even though it is one user: stop the cause, refund through the idempotent refund flow, check for others with a query over the day's payments |
| Branch manager reports seeing another branch's invoices | S1 and an incident: endpoint disabled or rolled back first; fix with a `404` test for the other branch's id |
| "Reports don't work" with no details | Type unknown; one message asking for report name, filters, time and a screenshot; logs checked for errors at that time meanwhile |
| Cannot reproduce after two attempts and the information requested | Closed as "cannot reproduce" with what was tried and how to reopen; it reopens with the same id if it recurs |
| Report is a missing feature ("it should also send SMS") | Type change request, routed to `practices/change-requests.md`; the reporter is told the same day |
| Paymob or the SMS provider is down | Third-party outage: workaround (retry later, cash on delivery) communicated; provider ticket opened; not counted as our defect |
| Data at 100×: sales report times out only for the biggest client with 600,000 orders | S2 if it is a main flow without workaround, else S3; fix by the report's index and range limit (`quality/performance/report-query-performance.md`), tested on a seeded table of that size |
| Fifty reports in the hour after a release | One cluster item linked to the release; consider rollback first (`practices/release-rollback.md`), then triage the remainder |
| Twice / parallel: the same bug reported by three branch managers | One item, three reporters linked; each gets the same reply and the fix notification once |
| Customer sends a screenshot showing their full card number | Asked to delete it from the chat; nothing stored in the tracker; the card data never enters logs or tickets |

## Example — Standard, triage note

```markdown
BUG-52 · Type: bug (SCOPE-13 Refunds, acceptance 3) · Severity: S1 — money wrong
Reported: 2026-03-02 11:40 Cairo by <branch manager>, WhatsApp, 1 report (2 linked: BUG-53, BUG-55)
Observed: refund of 150.00 on order 10432 created two refunds (150.00 × 2)
Reproduced: yes, double click on "Refund" on Chrome, staging build v2026.03.01.1
Evidence: two Refunds rows 40 ms apart, no idempotency key on POST /orders/:id/refunds
Cause: missing idempotency key and no lock on the order (`backend/data/money.md`)
Path: hotfix (`practices/hotfix-process.md`) · Workaround: none · Client update: 12:10, next by 14:00
Test to add: two parallel full-amount refunds with different Idempotency-Keys → one 201, one 409; the same key twice → one refund, the second gets 409 in progress or the replayed 201
```

## Verify

- [ ] `[M]` Every open item has a type and an S1–S4 severity; no item older than one working day lacks them.
- [ ] `[M]` The tracker contains no card numbers, passwords or national IDs (`grep -E "\b[0-9]{4}([ -]?[0-9]{4}){2}[ -]?[0-9]{2,4}\b|\b[23][0-9]{13}\b"` on an export finds none: card numbers with or without spaces, and 14-digit Egyptian national IDs).
- [ ] `[S]` First replies in the last month met the response clock per severity.
- [ ] `[S]` Every closed bug links a test that failed before the fix.
- [ ] `[A]` The monthly status shows time to triage and reopen rate.

## Pitfalls

- **Severity by who is shouting** → cosmetic issues jump the queue while a money bug waits → impact rules.
- **Fixing before reproducing** → the real bug stays and a new one ships → steps, account, time first.
- **Absorbing feature requests as bugs** → unpaid scope growth → type check first.
- **Personal data copied into tickets** → leaks spread to every tool → ask for deletion, store nothing.

## Related

`practices/incident-postmortem.md` · `practices/hotfix-process.md` · `practices/change-requests.md` · `quality/testability/uat-checklists.md` · `quality/observability/error-tracking.md` · `Reference/definition-of-done.md`
