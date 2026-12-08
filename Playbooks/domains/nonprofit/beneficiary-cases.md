# Beneficiary cases

- **Situation:** a charity registers families in need (الحالات / الأسر المستحقة), a social researcher visits and writes a research report (بحث اجتماعي), a committee approves monthly aid, cases are re-assessed every few months, "the same family is registered in two branches", "a volunteer sent the beneficiaries list on WhatsApp", who opened this family's file.
- **Skip when:** the organisation helps anonymously with no case files (open food bank); the money side of payouts is `domains/nonprofit/zakat-campaigns.md`; goods handovers are `domains/nonprofit/in-kind-distribution.md`.
- **Decision:** a case belongs to a household, each person is identified by an encrypted national ID with a keyed hash unique per tenant, research visits and committee decisions are append-only rows with reasons, and the case file is readable only by its assigned worker and the supervisors of its branch, with every open of the file written to `CaseAccessLogs` in the same transaction (failing closed); notifications, donor reports and exports carry case numbers or masked values only, unless a separate permission and a stated reason allow identified data. Roles, statuses and codes are defaults when the project has none; who may read, the access log and masking are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Not for real families: a demo with generated data only |
| Standard | Any real case file: households, research, committee, access log, masking |
| Advanced | Several branches or partner NGOs, field app with photos and medical reports, break-glass access, access-log review |

Beneficiary data (income, illness, debts, children, photos of homes) is among the most sensitive data in the kit: production starts at Standard.

## Rules

### Minimum — always, never cut

- `Households(Id, TenantId, BranchId, Number, GovernorateId, Status)`, `Persons(Id, TenantId, HouseholdId, NameAr, NameKey, NationalIdEncrypted null, NationalIdHash null, IdentityUnverified, BirthDate, Relation)` with unique `(TenantId, NationalIdHash)`, `Cases(Id, TenantId, BranchId, HouseholdId, Number, Status, AssignedWorkerId, EligibleForZakat, ReviewDueOn, Version)`. National ID handling, masking and keyed hash: `domains/egypt/national-id.md`, `security/personal-data.md`; names folded with `NameKeyV2` (`domains/egypt/arabic-text-search.md`).
- Read rule, one SQL predicate used by every case query: permission `Cases.Read` and (the user is `AssignedWorkerId`, or holds `Cases.Supervise` on the case's branch). Anything else → `404 CASE_NOT_FOUND`, the same body as a missing id.
- Each case view, print or export inserts `CaseAccessLogs(TenantId, CaseId, UserId, Action, RequestId, Reason null, At)` in the request's transaction; if the insert fails, nothing is returned. Lists log only what they show (case number, masked name).
- Medical reports, home photos and ID scans are files in private storage (`backend/files/uploads.md`), served by a signed URL of at most 60 seconds after the read check (`backend/files/signed-urls-storage.md`), and need `Cases.ReadSensitive`.
- Notifications (SMS, push, email, WhatsApp to staff or volunteers) carry the case number and the action only ("Case C-2026-000412 needs your review"), never a name, phone, illness or amount; donors never receive identifying data.
- Exports are masked by default (`2*********1234`, first name and initial); identified exports need `Cases.ExportIdentified`, a typed reason, run as an audited job and arrive by expiring private link (`backend/reporting/large-exports.md`); CSV cells are escaped (`security/csv-formula-injection.md`).
- Every query, UPDATE and DELETE filters `TenantId`; input bounds at the edge: names 2–100 chars, income and expenses integer piasters, household size 1–30, notes ≤ 5,000 chars.

### Standard — adds

- Statuses `Intake → UnderResearch → CommitteeReview → Approved | Rejected`, then `Approved → Suspended | Closed`, by guarded transitions (`backend/workflows/state-machines.md`); a rejection or suspension needs a reason.
- `CaseAssessments` (research visits: income, expenses, housing, debts, score, researcher, visit date) are append-only and signed; a correction is a new row pointing to the one it corrects.
- Committee approval through `backend/workflows/approvals.md`: the researcher who wrote the last assessment cannot approve the case; the decision stores aid type, monthly amount, `EligibleForZakat`, duration and `ReviewDueOn`.
- `ReviewDueOn` passed without a new assessment → the case is held from new payouts and the worker escalated (`backend/workflows/reminders-escalations.md`); existing payouts already approved this month still go out.
- Duplicate check at intake by national ID hash, then by `NameKey` plus phone (`NormalizePhone`); a hit outside the user's scope answers "registered with another branch, contact its supervisor" with no name, case number or amounts.
- Consent of the head of household is recorded (version, date) for research, data sharing with partners and any photo or story used in donor reports; without it, reports use counts only.
- Retention class per the owner's legal advice (`backend/data/data-retention.md`); a deletion request anonymises identity fields but keeps payout records for the auditor.

### Advanced — adds

- Break-glass read with a typed reason for a case outside the user's scope, granted for one case for 2 hours, flagged for daily review.
- A weekly access-log review flags users opening many unrelated cases or cases of their own family (same `NameKey` family name and address).
- Partner-NGO sharing only of the fields the consent covers, through a separate API with its own keys.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Worker of branch A opens a case of branch B by id | `404 CASE_NOT_FOUND`; no access-log row for a case never shown |
| Volunteer with `Cases.Read` but no `Cases.ReadSensitive` opens the medical report | `403`; the file URL is never issued |
| Access-log insert fails (table locked, disk) | The case is not returned; `500` with `RequestId`, alert |
| Same national ID registered at the same moment in two branches | Unique `(TenantId, NationalIdHash)`: one succeeds, the other `409 PERSON_EXISTS` with no details of the other branch's case |
| National ID typed with Arabic-Indic digits `٢٩٠…` | Normalised before hashing; matches the ASCII-digit row |
| Researcher approves his own research | `403 SELF_APPROVAL_FORBIDDEN`; escalates to the next committee member |
| Overdue review (`ReviewDueOn` last month) | New payout → `409 CASE_REVIEW_OVERDUE`; worker and supervisor escalated once per step |
| Imported paper cases with no national ID | `IdentityUnverified = true`; listed for verification; cash payouts refused with `409 IDENTITY_UNVERIFIED` until a worker verifies |
| Push notification for a new committee decision | Body: "Case C-2026-000412: decision recorded"; no name or amount on the lock screen |
| Attacker: staff account scripted to page through 10,000 cases | List limited to the user's scope, 50 per page; identified exports only through the audited job; access-pattern alert past 200 case opens an hour |
| Data at 100×: 400k households, 1.5M persons, 50M access-log rows | Lookup by `(TenantId, NationalIdHash)` unique index; name search on a trigram index over `NameKey` within the user's branches; access log partitioned by month, indexed `(TenantId, CaseId, At)` and `(TenantId, UserId, At)` |
| Twice / parallel: two committee members approve the same step | Request row lock: one decision, the other `409 ALREADY_DECIDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CanReadCase = (Ctx: TCtx) => or(
  eq(Cases.AssignedWorkerId, Ctx.UserId),
  Ctx.Can("Cases.Supervise") ? inArray(Cases.BranchId, Ctx.BranchIds) : undefined,
)

export async function OpenCase(Ctx: TCtx, CaseId: string, Reason?: string) {
  if (!Ctx.Can("Cases.Read")) throw new AppError("FORBIDDEN", 403)
  return db.transaction(async (Tx) => {
    const [Case] = await Tx.select({ Id: Cases.Id, Number: Cases.Number, Status: Cases.Status, HouseholdId: Cases.HouseholdId, EligibleForZakat: Cases.EligibleForZakat, ReviewDueOn: Cases.ReviewDueOn })
      .from(Cases).where(and(eq(Cases.TenantId, Ctx.TenantId), eq(Cases.Id, CaseId), CanReadCase(Ctx)))
    if (!Case) throw new AppError("CASE_NOT_FOUND", 404)
    const Members = await Tx.select({ Id: Persons.Id, NameAr: Persons.NameAr, Relation: Persons.Relation, BirthDate: Persons.BirthDate })
      .from(Persons).where(and(eq(Persons.TenantId, Ctx.TenantId), eq(Persons.HouseholdId, Case.HouseholdId))).limit(30)
    await Tx.insert(CaseAccessLogs).values({ TenantId: Ctx.TenantId, CaseId, UserId: Ctx.UserId, Action: "View", RequestId: Ctx.RequestId, Reason: Reason ?? null })
    return { Case, Members }
  })
}

export const CaseNotification = (Number: string, Action: "NeedsReview" | "Decided" | "ReviewDue") =>
  ({ Template: `Case.${Action}`, Params: { CaseNumber: Number } })
```

`CanReadCase` is the only scope used by case reads, searches and counts, so a search total cannot reveal cases outside the user's scope. The national ID is never selected here: showing it is a separate reveal endpoint with its own permission, reason and access-log row (`security/personal-data.md`). `CaseAccessLogs` and `CaseAssessments` have `INSERT` and `SELECT` only for the app role.

Other stacks: the same predicate as a global query scope; Postgres RLS (`security/row-level-security-postgres.md`) can enforce the tenant, while the worker-or-supervisor rule stays in the predicate.

## Verify

- [ ] `[M]` A worker outside the case's scope gets 404 on the case, its files and its search hits.
- [ ] `[M]` Every case view adds exactly one access-log row; with inserts blocked, the view fails.
- [ ] `[M]` Grep of notification templates and outbound payloads finds no beneficiary name, phone or national ID field.
- [ ] `[S]` A masked export shows `2*********1234`; the identified export needs the permission and writes an audit row with the reason.
- [ ] `[S]` The researcher of the latest assessment cannot approve the case.
- [ ] `[A]` A break-glass open appears in the next daily review.

## Pitfalls

- **Case details on the beneficiaries list endpoint** → anyone with list access sees incomes and illnesses → separate detail read with the access log.
- **Names in WhatsApp or SMS alerts to volunteers** → family hardship exposed on shared phones → case numbers only.
- **Excel export for "the field team"** → unlogged, unmasked copies forever → masked export by default, identified export as an audited job.
- **Plain SHA-256 of the national ID for dedupe** → the 14-digit space is brute-forced → keyed HMAC.

## Related

`security/personal-data.md` · `domains/healthcare/patient-records.md` · `domains/egypt/national-id.md` · `backend/workflows/approvals.md` · `domains/nonprofit/zakat-campaigns.md` · `domains/nonprofit/in-kind-distribution.md` · `backend/data/data-retention.md`
