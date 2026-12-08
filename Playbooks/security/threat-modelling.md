# Threat modelling a feature

- **Situation:** "is this feature secure?", a client's security questionnaire asks for a threat model, starting a feature that moves money, changes permissions, handles personal data or files, or adds an integration; a pentest is booked; "what could go wrong with this?" before a launch.
- **Skip when:** a change with no new input, data, role or integration (copy changes, styling, a refactor with the same behaviour). A whole-system review before go-live: `security/admin-panel-hardening.md` and the security playbooks the features already use.
- **Decision:** a feature that crosses a trust boundary gets a one-page threat model in `Plan/Threats/<feature>.md` before code: a data-flow list with its trust boundaries, the assets, the abuse cases found by asking the STRIDE questions at each boundary plus "100× and twice at once", and for each threat worth fixing one mitigation that links the playbook it follows and the test that proves it. It takes 30–60 minutes and is updated when the feature changes. The file location and template are defaults when the project has none; a test per accepted mitigation stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any feature with money, auth, personal data, files, webhooks or tenant data: the one-page model and a test per mitigation |
| Standard | Paying clients or a team: the model is reviewed in the PR, accepted risks are signed by the owner, revisited on each change to the flow |
| Advanced | Regulated data, public API, a client's audit: system-level model kept current, abuse tests in CI as a suite, findings tracked to closure |

## Rules

### Minimum — always, never cut

- Write the data flow as a numbered list (actor → endpoint → service → table or provider) and mark each trust boundary: browser to API, API to database, API to provider, provider webhook to API, tenant to tenant, staff to customer data, job to outside world.
- List the assets in plain words: money, balances, personal fields, other tenants' data, admin rights, the SMS and AI budgets, availability.
- At each boundary ask the six STRIDE questions in plain words: can someone pretend to be another user or system (spoofing); change data or parameters they should not (tampering); deny they did it (repudiation); read what they should not (information disclosure); make it slow or costly (denial of service, including our bills); gain rights they do not have (elevation).
- Ask two more every time: what happens at 100× the volume, and what happens when the same request arrives twice or in parallel.
- Each threat gets one line: the attack, its impact (`High`, `Medium`, `Low`), the decision (`Fix`, `Accept`, `Transfer`), and for `Fix` the playbook followed and the test name. No test, no mitigation.
- Keep it short: 5–15 threats that matter beat 60 generic ones nobody fixes.

### Standard — adds

- The threat model is linked in the PR; the reviewer checks that each `Fix` has its test in the diff (`practices/code-review.md`).
- `Accept` decisions name who accepted, why, and a date to revisit; the owner signs off on any `High` that is accepted.
- The model is revisited when the flow gains a new input, role, provider or tenant boundary, and at least before each pentest.
- Threats found in incidents and pentests are added to the model of the feature they hit (`practices/incident-postmortem.md`).

### Advanced — adds

- A system-level diagram (boundaries, data stores, providers, who administers what) kept in `Plan/Threats/System.md` and reviewed twice a year.
- Abuse tests run as their own CI suite (IDOR, tenant isolation, race, limits), so a regression in any mitigation fails the build (`quality/testability/auth-matrix-tests.md`, `quality/testability/tenant-isolation-tests.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| "It's only for admins, no need" | Admin features are modelled too: admins of tenant A must not reach tenant B, and a stolen admin session is the highest-impact threat (`security/admin-panel-hardening.md`) |
| Feature receives a provider webhook | Spoofing at the webhook boundary is the first threat: signature, replay and amount checks (`security/incoming-webhook-verification.md`) |
| Tenant B sends tenant A's ids in any field of the new endpoint | Listed under information disclosure and tampering; mitigation is the tenant filter on every query and `404`, with a test (`security/idor-object-access.md`) |
| New input fields (amounts, counts, dates, free text, files) | Each has bounds written in the model and enforced at the edge: out of range → `400 VALIDATION_FAILED`, with a test per bound |
| Abuse at 100×: a bot calls the new "send invoice by SMS" 1,000 times a minute | Denial of service and cost threat: per-user limits and a daily budget (`security/sms-pumping-otp-fraud.md`), list caps and indexes so 100× data keeps the endpoint fast |
| Twice / parallel: two clicks on "approve refund", or two managers at once | Tampering and money threat: atomic conditional update or row lock plus idempotency key (`backend/data/concurrency.md`, `backend/reliability/idempotency.md`), with a concurrency test |
| Old rows that the new rule would reject (refund limits added after refunds exist) | Listed as a migration threat: a query counts violating rows before release, and the owner decides how to treat them |
| Feature adds an LLM call over customer data | Prompt injection and data leakage are threats at the model boundary (`ai/prompt-injection.md`, `ai/pii-redaction.md`) |
| The model lists 40 threats, all "Medium", none tested | Rejected in review: rank by impact, keep the ones worth fixing, add tests, accept the rest explicitly |
| The model was written once, the flow changed twice since | A PR that changes the flow without touching the model is sent back by the reviewer |

## Example — Standard, a filled entry and its test

```md
# Threat model: branch manager refunds (2026-12-03)

Flow: 1 Manager (browser) → POST /refunds → RefundService → Refunds, Payments (DB) → Outbox → Paymob refund API
Boundaries: browser→API (B1), tenant→tenant (B2), API→Paymob (B3)
Assets: money, customer payment data, branch scope

| # | Threat | Impact | Decision | Mitigation | Test |
|---|---|---|---|---|---|
| T1 | Manager refunds an order of another branch or tenant (B1/B2) | High | Fix | scoped-access + tenant filter, 404 | refunds.scope.test.ts › other branch 404 |
| T2 | Two refunds at once exceed the paid amount | High | Fix | row lock + refundable check (money.md) | refunds.race.test.ts › 10 parallel |
| T3 | Amount "1e9", negative, or 0.001 | Medium | Fix | ToMinor at the edge, 400 | refunds.validation.test.ts |
| T4 | Paymob call times out, retried, refunds twice (B3) | High | Fix | idempotency key per refund row | refunds.provider.test.ts |
| T5 | Manager denies doing it | Medium | Fix | audit row in the same tx | refunds.audit.test.ts |
| T6 | 10,000 refunds scripted from one stolen session | Medium | Accept until 2027-03 | daily refund count alert only | n/a, accepted by the owner |
```

```ts
test("T2: ten parallel refunds never exceed the paid amount", async () => {
  const { TenantId, PaymentId } = await SeedPaidOrder({ AmountMinor: 10_000n })
  const Results = await Promise.allSettled(Array.from({ length: 10 }, () => CreateRefund(TenantId, PaymentId, 2_000n)))
  expect(Results.filter((R) => R.status === "fulfilled")).toHaveLength(5)
  const Total = await SumRefunds(TenantId, PaymentId)
  expect(Total).toBe(10_000n)
})
```

The table is the whole deliverable: anyone can see what was considered, what was decided, and which test fails if the mitigation is removed. The test name in the table is searchable in the repo.

Other approaches: OWASP Threat Dragon or Microsoft's Threat Modeling Tool draw the same diagram; use them only if the client asks, the one-page markdown is enough for most projects.

## Verify

- [ ] `[M]` Every feature touching money, auth, personal data, files, webhooks or tenant data has a `Plan/Threats/` file dated before its first PR.
- [ ] `[M]` Every `Fix` row names a test that exists and passes; removing the mitigation makes it fail.
- [ ] `[S]` Every accepted `High` has the owner's name and a revisit date not in the past.
- [ ] `[A]` The abuse-test suite runs in CI and the system model was reviewed in the last six months.

## Pitfalls

- **A generic STRIDE checklist pasted into the repo** → nothing specific, nothing tested → threats tied to this flow's boundaries.
- **Threat model as a one-off document** → it describes last year's feature → revisit on every flow change.
- **Mitigation without a test** → it silently disappears in a refactor → one named test per `Fix`.
- **Skipping volume and timing** → races and bill-run attacks are missed → always ask 100× and twice at once.

## Related

`practices/code-review.md` · `practices/incident-postmortem.md` · `security/idor-object-access.md` · `backend/data/concurrency.md` · `backend/reliability/idempotency.md` · `quality/testability/auth-matrix-tests.md` · `quality/testability/tenant-isolation-tests.md` · `security/business-logic-abuse.md`
