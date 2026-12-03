# Employment contracts and probation

- **Situation:** employment contracts (fixed-term or open-ended, full or part time), contract renewals and expiry, contract amendments, probation period and its end review, notice periods, "العقد خلص ومحدش جدده", "فترة الاختبار", "نمدد فترة الاختبار؟", the signed copy of the contract.
- **Skip when:** contracts are paper only and the system never acts on their dates; then store the signed file as a document (`domains/hr/employee-documents.md`).
- **Decision:** each employment has versioned `EmploymentContracts` rows (type, start, end, probation end, notice days, pay basis, the signed file), where a signed version is immutable and any change is a new amendment version effective from a date; probation end and fixed-term expiry are stored dates that drive review tasks and reminders from a daily job with a unique key per `(TenantId, EmploymentId, Kind, OffsetDays, TargetDate)` (so an amendment that keeps the date does not re-send), and the outcome (confirm, end, renew) is an explicit recorded decision, never something the system infers by doing nothing. The legal limits (maximum probation, no repeated probation with the same employer, what continuing to work after a fixed term expires means, notice periods) are dated `LabourRules` rows confirmed by the owner's lawyer under the labour law in force (Law 14 of 2025 as of the 2025 review, to confirm). Types, states and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One contract per employee, expiry and probation dates shown with reminders |
| Standard | Fixed-term renewals, amendments, probation reviews by managers, notice rules feeding offboarding |
| Advanced | Contract generation from templates with e-signature, several legal entities, bulk renewals |

## Rules

### Minimum — always, never cut

- `EmploymentContracts (TenantId, EmploymentId, Version, ContractType, StartDate, EndDate NULL, ProbationEndDate NULL, NoticeDays, PayBasis, Status, SignedAt, FileKey)`; unique `(TenantId, EmploymentId, Version)`; dates are `date`; `EndDate` is the last day of the contract, inclusive, as written on it.
- `Signed` versions are never updated: a correction or change is version n+1 with `EffectiveFrom` and a reason; the old version is `Superseded`, kept and readable by HR.
- Probation end = start date plus the probation length from the policy, computed once at signing and stored; it is validated against `LabourRules` key `ProbationMaxDays` effective on the start date → above it `409 PROBATION_LIMIT` (default code).
- A second probation for the same person with the same employer is refused unless the lawyer's policy row allows it (`RuleKey = 'RepeatProbationAllowed'`), checked across the person's employments → `409 PROBATION_REPEAT`.
- Nothing happens silently at a date: the job raises a review task before probation end and before a fixed-term end; the decision (`Confirmed`, `Ended`, `Renewed`, `ConvertedToOpenEnded`) is recorded by a user with HR permission.
- Contract files are private (`backend/files/signed-urls-storage.md`); the employee and HR in scope read them; a line manager sees type and dates, not pay terms. Another tenant's or out-of-scope contract id → `404`.
- Edge validation: `EndDate` after `StartDate`, at most 10 years apart; notice days 0–366; reason ≤ 500 chars → else `400 VALIDATION_FAILED`.

### Standard — adds

- Reminders: offsets per kind from tenant policy (default 30 and 7 days before), inserted into `ContractReminders` with the unique key, notification enqueued only when the insert succeeds; after downtime only the nearest offset still ahead is inserted and sent.
- A fixed term passing its end with the employee still working (attendance or an open payroll) raises an `Overdue` task the same day; what the law makes of it is a policy row the lawyer confirms (`RuleKey = 'FixedTermContinuationMeans'`), shown on the task, never applied automatically.
- Renewal is a new version with new dates; its probation end is empty unless the policy allows one.
- Terms that change pay (salary, allowances) are not contract fields: the amendment links to a `CompensationChanges` request (`domains/hr/salary-structures-grades.md`), so payroll has one source of pay.
- Notice: resignation or termination sets `LastWorkingDate` no earlier than notice date + `NoticeDays` unless the decision records pay or deduction in lieu, which becomes a settlement line (`domains/hr/end-of-service.md`).
- Probation outcome `Ended` starts offboarding with the reason `ProbationNotConfirmed`; notice during probation follows its own policy row.

### Advanced — adds

- Contracts generated from versioned templates (`backend/workflows/document-templates-merge.md`) store the template version and the view-model snapshot; e-signature status arrives by verified webhook (`security/incoming-webhook-verification.md`).
- Bulk renewal: one job per contract, each its own version, results listed per employee.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Probation of 4 months requested while the effective `ProbationMaxDays` row is 90 | `409 PROBATION_LIMIT` with the max; the lawyer's row decides, not the form |
| Probation end falls on a Friday or a public holiday | The stored date stands (calendar days); the review task is due on the previous working day |
| Employee rehired eight months after leaving, new contract with probation | `409 PROBATION_REPEAT` unless the policy row allows it |
| Fixed-term contract ended yesterday, employee punched in today | `Overdue` task to HR today with the policy's legal note; no automatic renewal or conversion |
| HR edits the salary on a signed contract | `409 CONTRACT_SIGNED`; the UI offers an amendment that creates a compensation change |
| End date corrected after the 30-day reminder was sent | New reminder key with the new date: reminders re-armed |
| Manager opens the contract PDF of a team member | `404` for the file; type and dates are visible in the profile |
| Employee changes the contract id in the URL to a colleague's | `404`; the lookup carries `TenantId` and the caller's own `EmploymentId` |
| Data at 100×: 50,000 contracts, about 400 hitting a reminder offset per day | Partial index `(TenantId, EndDate) WHERE "Status" = 'Signed'` and one on `ProbationEndDate`; one `INSERT … SELECT … ON CONFLICT DO NOTHING RETURNING` for both kinds and one batched enqueue |
| Job first runs 5 days before an end date (it was down at the 30- and 7-day marks) | One reminder, offset 7 (the nearest offset at or above 5 days); the 30-day one is never sent late |
| Twice / parallel: the reminder job runs twice at midnight | Unique reminder key: the second insert returns no rows, so nothing is enqueued; one notification |
| Twice / parallel: two HR users create version 3 of one contract | Unique `(TenantId, EmploymentId, Version)`: one wins, the other `409` and reloads |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function QueueContractReminders(TenantId: string, Today: string) {
  return db.transaction(async (Tx) => {
    const Due = await Tx.execute<{ EmploymentId: string; Kind: string; OffsetDays: number; TargetDate: string }>(sql`
      INSERT INTO "ContractReminders" ("TenantId", "EmploymentId", "Kind", "OffsetDays", "TargetDate")
      SELECT C."TenantId", C."EmploymentId", K."Kind", O."Days", K."TargetDate"
      FROM "EmploymentContracts" C
      CROSS JOIN LATERAL (VALUES ('ContractEnd', C."EndDate"), ('ProbationEnd', C."ProbationEndDate")) AS K("Kind", "TargetDate")
      CROSS JOIN LATERAL (SELECT min(D) AS "Days" FROM unnest(ARRAY[30, 7, 0]) AS D WHERE D >= K."TargetDate" - ${Today}::date) AS O
      WHERE C."TenantId" = ${TenantId} AND C."Status" = 'Signed' AND K."TargetDate" >= ${Today}::date AND O."Days" IS NOT NULL
      ON CONFLICT ("TenantId", "EmploymentId", "Kind", "OffsetDays", "TargetDate") DO NOTHING
      RETURNING "EmploymentId", "Kind", "OffsetDays", "TargetDate"::text AS "TargetDate"`)
    await EnqueueMany(Tx, TenantId, Due.map((R) => ({ Name: "NotifyContractDate", Data: R,
      DedupeKey: `Contract:${R.EmploymentId}:${R.Kind}:${R.OffsetDays}:${R.TargetDate}` })))
  })
}
```

`Today` is the tenant's local date (`LocalToday`) as a `YYYY-MM-DD` string, never the server's UTC date or a JS `Date`. Each day only the smallest offset at or above the days left is inserted, so after downtime one reminder goes out, never a stale 30-day one. Offsets are fixed here for brevity; in production they come from the tenant policy. Checked on PostgreSQL 16: a second run the same day inserts nothing. `execute` returns the rows array with the postgres.js driver; node-postgres returns `{ rows }`.

## Verify

- [ ] `[M]` No update path changes a `Signed` contract's fields (code search plus a test that tries).
- [ ] `[M]` A probation longer than the effective rule is rejected; changing the rule row changes the limit with no deploy.
- [ ] `[S]` Running the reminder job twice on one day sends each reminder once.
- [ ] `[S]` A fixed term past its end with recent punches creates an `Overdue` task and no automatic decision.
- [ ] `[A]` An e-signature webhook replayed twice marks the contract signed once.

## Pitfalls

- **Contract auto-renewed by a cron** → legal status changed without a decision → review task and recorded outcome.
- **Salary kept on the contract and on compensation** → two sources disagree in payroll → pay terms only in compensation items.
- **Probation limit hard-coded from the old law** → wrong after a new labour law (Law 14 of 2025, to confirm) → dated rule rows.

## Related

`domains/hr/employee-onboarding-offboarding.md` · `domains/hr/salary-structures-grades.md` · `domains/hr/end-of-service.md` · `domains/hr/working-hours-labour-law-egypt.md` · `domains/hr/employee-documents.md` · `backend/workflows/document-templates-merge.md`
