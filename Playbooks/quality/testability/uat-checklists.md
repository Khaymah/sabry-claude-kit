# UAT checklists and client sign-off

- **Situation:** "the client wants to test before go-live", user acceptance testing, a UAT plan or checklist for a client project, the client keeps reporting new features as bugs, acceptance that never ends, sign-off before the final payment, "اختبار قبول", the client testing on WhatsApp screenshots.
- **Skip when:** an internal product with no client acceptance step; the release checklist of `practices/release-rollback.md` is enough. Automated tests are not replaced by UAT and UAT is not replaced by them.
- **Decision:** UAT is a written checklist of scenarios derived one-to-one from the agreed scope, each with role, steps, data and expected result in the client's language, run by named client testers on staging (synthetic data, providers in test mode) within a fixed window; every finding goes into one tracker with a severity defined in advance, only Blockers stop go-live, anything outside the agreed scope is logged as a change request, and acceptance is a dated, signed record listing the scenarios passed and the open Minor items. Window length, severity names and what silence means are contract terms: the owner's contract wins, and anything not in it is confirmed with the owner before UAT starts.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small project, one client contact: 15–30 scenarios, one tracker, a signed acceptance email |
| Standard | Paid client project with several roles: scenarios per role, severity rules, retest and regression lists, staging accounts per tester |
| Advanced | Tender, government or enterprise client: traceability from each requirement to its scenarios, formal UAT report and sign-off form |

## Rules

### Minimum — always, never cut

- Every scenario traces to a line of the agreed scope (`SCOPE-12`); a scenario without a scope line is not in UAT, a scope line without a scenario is a gap fixed before UAT starts.
- UAT runs on staging only, with synthetic or anonymised data and every provider in test mode (`devops/staging-environment.md`); never real customer data, real payments or real SMS to customers.
- Each tester has their own staging account with the role they test; no shared `admin/admin`; passwords are sent separately from the checklist, and accounts are disabled after sign-off.
- Severity is defined before UAT: **Blocker** (money or tax wrong, data lost or leaked, security hole, a main journey impossible), **Major** (wrong behaviour with a workaround), **Minor** (text, layout, cosmetic). Only Blockers stop go-live.
- Findings outside the agreed scope are logged as change requests with an estimate, never fixed silently inside UAT.
- Every finding is one tracker item with scenario id, steps, expected, actual, screenshot, device and browser; reports in WhatsApp or calls are copied into the tracker by us the same day.
- Acceptance is recorded: date, client signer, scenarios passed, open Major and Minor items with agreed dates, and the release SHA tested.

### Standard — adds

- Scenarios per role (owner, manager, cashier, customer) covering each role's daily work, plus negative scenarios the client cares about: a cashier cannot refund, a branch sees only its data, another company's link shows "not found".
- Money scenarios list exact expected amounts in EGP (VAT, discount, totals, refund) computed beforehand with the client's accountant, so "looks right" is never the result.
- Arabic and RTL in every scenario that shows text; printing on the client's real receipt or label printer; the client's actual phones (list the models and browsers in the plan).
- One concurrency scenario where it matters (two cashiers sell the last unit at once) and one volume scenario (import the client's real-sized product list, run the yearly report).
- Retest: a fixed defect is retested by the reporter on the scenario that found it, plus a short regression list (sign-in, main sale, main report) on every new staging build.
- Builds deployed to staging during UAT are numbered; the tracker records which build each result belongs to.

### Advanced — adds

- A traceability matrix (requirement → scenarios → result → build) delivered with the UAT report.
- Formal sign-off form per module; partial acceptance per module allowed when the contract says so.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client reports "the report should also show profit per branch", not in scope | Logged as a change request with an estimate; UAT continues; it does not block sign-off |
| Invoice VAT differs by one piastre from the client's calculator | Checked against the agreed per-line rounding rule and accountant-computed expected values; a Blocker only if our rule is wrong (`domains/billing/vat-egypt.md`) |
| Client wants to test with a copy of their real customer list | Anonymised through the scrub script or synthetic look-alikes; never a raw copy on staging |
| Client tests on production before go-live | Refused; production pilot is a separate, agreed step after sign-off, with real-money rules |
| Window ends with no response from the client | Follow the contract's clause; reminders sent on the agreed days and recorded; nothing assumed without the clause |
| Attacker-relevant: a tester shares their staging login in a group chat | The account is disabled and reissued; staging is behind basic auth and holds no real data, so exposure is limited |
| Tester from branch A opens a link to branch B's invoice | "Not found" is the expected result in the negative scenario; anything else is a Blocker (security) |
| Same defect reported by three testers | One tracker item, others linked as duplicates; retest once |
| Data at 100×: the client's catalogue has 40,000 products and 3 years of sales | The volume scenario imports that size on staging; list and report pages meet the agreed times; a page over budget is a Major, a timeout a Blocker |
| Twice / parallel: two cashiers sell the last unit at the same second | One sale succeeds, the other sees "out of stock"; stock never negative (`quality/testability/concurrency-tests.md`) |

## Example — Standard, checklist and sign-off

```markdown
| Id | Scope | Role | Steps | Expected result | Build | Result | Finding |
|---|---|---|---|---|---|---|---|
| UAT-07 | SCOPE-12 | Cashier | Sell 3 × "شاي 100 جم" at 25.00 incl. VAT, pay cash 100.00 | Total 75.00, VAT 9.21, change 25.00, receipt prints in Arabic | 2026.03.2 | Pass | |
| UAT-08 | SCOPE-12 | Cashier | Open order of yesterday, choose Refund | Refund button absent; direct link shows "غير مسموح" | 2026.03.2 | Fail | BUG-31 (Blocker) |
| UAT-15 | SCOPE-20 | Manager (Branch A) | Open link to a Branch B invoice | "غير موجود" page, no invoice data | 2026.03.2 | Pass | |

Acceptance — Project X, release 2026.03.3 (SHA 4f2c…)
Scenarios: 62 passed, 0 failed. Open: BUG-40 (Minor, due 2026-04-10), CR-05 (change request, quoted separately).
Accepted by: <client name, title>, <date>. Delivered by: <owner>, <date>.
```

The VAT in UAT-07 is per line: 25.00 inclusive at 14% (the rate row in the dated tax settings) is 3.07 VAT per item (2,500 × 1,400 ÷ 11,400 = 307.02, rounded half-up to 307), so 9.21 for three lines; the expected values were agreed with the client's accountant before UAT. The direct-link check in UAT-08 is the role check the API enforces, not just a hidden button.

Other stacks: the same checklist in a shared sheet, Jira/Linear test cases or a Claude Doc; the tool matters less than one tracker and a signed record.

## Verify

- [ ] `[M]` Every scope line has at least one scenario, and every scenario names its scope line.
- [ ] `[M]` Staging tester accounts are personal, and disabled after sign-off.
- [ ] `[M]` The acceptance record names the release SHA, the signer and the open items with dates.
- [ ] `[S]` Money scenarios carry exact expected amounts computed before UAT.
- [ ] `[A]` The traceability matrix links each requirement to a passed scenario on the accepted build.

## Pitfalls

- **"Please test the system and tell us"** → endless, unfocused feedback → scenarios from scope with expected results.
- **Fixing every request during UAT** → scope creep with no payment → change requests with estimates.
- **No severity rules** → one cosmetic issue blocks go-live for weeks → Blocker/Major/Minor agreed up front.
- **UAT on production with real data** → real customers charged or messaged → staging with test-mode providers.

## Related

`devops/staging-environment.md` · `practices/release-rollback.md` · `quality/testability/e2e.md` · `quality/testability/smoke-tests-post-deploy.md` · `domains/billing/vat-egypt.md` · `quality/testability/tenant-isolation-tests.md`
