# Employee onboarding and offboarding

- **Situation:** a new hire's first days (employee record, code, documents, contract, accounts, laptop and SIM, induction), a leaver's last days (handover, assets back, accounts closed), rehiring a former employee, a no-show on day one, "الموظف الجديد ملوش ايميل لسه", "الموظف مشي والسيستم لسه شغال عنده".
- **Skip when:** the money side of leaving (final settlement, unused leave, loans): `domains/hr/end-of-service.md`. The candidate pipeline before the hire: `domains/hr/recruitment-pipeline.md`.
- **Decision:** a hire creates one `Employees` row per person per tenant (matched by the keyed hash of the national ID, so a rehire reuses it) and a new `Employments` row per stint, then generates onboarding tasks from templates chosen by position and department; offboarding starts when `LastWorkingDate` is set and generates its own tasks; account provisioning and revocation are outbox jobs keyed by employment that re-read the employment's state when they run; an employment enters payroll only when a `PayrollReady` check (contract signed, bank or payment method, insurance number when required, salary items) passes. Template contents, codes and the readiness list are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few hires a month: employee record, code, a checklist, manual account set-up |
| Standard | Templates per position, pre-boarding data link, asset tracking, automatic account provisioning and revocation, payroll readiness |
| Advanced | Seasonal mass hiring, several legal entities, SSO and directory sync, rehire rules on service and leave |

## Rules

### Minimum — always, never cut

- National ID normalised (`domains/egypt/national-id.md`), stored encrypted plus a keyed hash (`security/personal-data.md`); unique `(TenantId, NationalIdHash)` on `Employees`. The hash key is per platform, the uniqueness per tenant: the same person in two tenants is two unrelated rows, and no lookup crosses tenants.
- A rehire is a new `Employments` row for the existing employee; leave balances, loans and probation never carry over unless a policy row says service is linked (`domains/hr/end-of-service.md`).
- Employee code from `NextNumber(Tx, TenantId, "Employee", Year)` (`backend/data/ids-and-numbers.md`), taken last in the hire transaction; never `MAX(Code) + 1`.
- One open employment per employee: partial unique index `(TenantId, EmployeeId) WHERE "Status" IN ('Pending', 'Active')`.
- Edge validation: start date a real date not more than 180 days ahead or 31 days back; names ≤ 120 chars; phone via `NormalizePhone` (`domains/egypt/phone-numbers.md`); bad input → `400 VALIDATION_FAILED` with `Details`.
- Revoking access is a job, not a reminder: it runs at the end of `LastWorkingDate` in Africa/Cairo, or immediately when HR marks the exit `Immediate`, and kills sessions (`backend/auth/sessions.md`).
- Tenant filter and HR scope in every query, UPDATE and DELETE; another tenant's or another branch's employment id → `404`.

### Standard — adds

- Tasks come from `ChecklistTemplates` by position and department (`backend/workflows/checklists-tasks.md`), each item owned by a role (HR, IT, manager, finance) with a due date from `AddWorkingDays` on the start or last date (`backend/data/working-days-holidays-calendar.md`).
- Pre-boarding: a single-use link (random 128-bit token stored as SHA-256, expires in 7 days) lets the new hire enter personal data, bank details and upload documents (`domains/hr/employee-documents.md`); the token never appears in logs.
- `PayrollReady` is a query over required items, never a flag someone ticks; a run skips a not-ready employment with a named reason on the run's error list (`domains/hr/payroll-runs.md`) instead of paying zero.
- Assets: `AssetAssignments (TenantId, EmploymentId, AssetId, AssignedAt, ReturnedAt)`, unique open assignment per asset; offboarding's clearance item is done when every open assignment is returned or converted into an approved deduction line for the settlement.
- Provisioning and revocation jobs carry `TenantId` and `EmploymentId`, use `DedupeKey` `Provision:<EmploymentId>` / `Revoke:<EmploymentId>`, and check the employment's current status before acting: a cancelled hire is never provisioned, a withdrawn resignation is never revoked.
- Changing the start or last date recomputes due dates of open tasks only; done tasks keep their dates.

### Advanced — adds

- Directory and SSO sync (Google Workspace, Microsoft Entra) through the provider adapter after commit, never inside the hire transaction (`architecture/events-side-effects.md`).
- Mass hiring: an import creates employments in batches with a per-row result (`backend/files/idempotent-imports.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| New hire does not show up on day one | Employment set to `Cancelled` (not terminated): no settlement, no insurance exit, provisioning jobs skip, the code stays used |
| Former employee rehired two years later | Same `Employees` row found by the national ID hash, new `Employments` row with fresh balances and probation per policy |
| HR enters a national ID already active in this tenant | `409 EMPLOYEE_EXISTS` with the existing employee's id, visible only to HR in scope |
| Same person hired by another tenant on the platform | Allowed; nothing about the first tenant is revealed |
| Start date moved from the 1st to the 15th after tasks were generated | Open tasks' due dates recomputed; done tasks unchanged; the provisioning job is rescheduled |
| Resignation withdrawn three days before the last working date | `LastWorkingDate` cleared; offboarding tasks cancelled; the revoke job runs, sees the employment active and does nothing |
| Dismissal effective immediately at 14:00 | Exit marked `Immediate`; sessions revoked and accounts disabled now, not at midnight |
| Laptop not returned at exit | Clearance stays open; the approver either records an override reason or approves a deduction line in the settlement, capped by policy |
| Pre-boarding link opened after 7 days or a second time | `410` (or the project's code); a new link needs HR to issue it |
| Data at 100×: 800 seasonal hires in one week | Imported in batches of 200, one multi-row insert of tasks per batch from cached templates, provisioning enqueued with one `EnqueueMany` per batch; codes from one counter row, taken last in each batch's short transaction |
| Twice / parallel: "hire" double-submitted | Unique open employment and unique `(TenantId, NationalIdHash)`: one employee, one employment; the second gets `409 EMPLOYEE_EXISTS` with the existing id (or the first response when it repeats the same idempotency key, `backend/reliability/idempotency.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Hire(Ctx: TCtx, Input: THireInput) {
  RequirePermission(Ctx, "Hr.Hire")
  const Hash = LookupHash(Input.NationalId)
  return db.transaction(async (Tx) => {
    const [Inserted] = await Tx.insert(Employees).values({ TenantId: Ctx.TenantId, FullName: Input.FullName, NationalIdHash: Hash,
      NationalIdEncrypted: Encrypt(Input.NationalId, Ctx.TenantId) }).onConflictDoNothing().returning({ Id: Employees.Id })
    const EmployeeId = Inserted?.Id ?? (await Tx.select({ Id: Employees.Id }).from(Employees)
      .where(and(eq(Employees.TenantId, Ctx.TenantId), eq(Employees.NationalIdHash, Hash))))[0].Id
    const [Employment] = await Tx.insert(Employments).values({ TenantId: Ctx.TenantId, EmployeeId, HireDate: Input.StartDate,
      PositionId: Input.PositionId, Status: "Pending" }).onConflictDoNothing().returning()
    if (!Employment) throw new AppError("EMPLOYEE_EXISTS", 409, { EmployeeId })
    await Tx.insert(Tasks).values(await TasksFromTemplates(Tx, Ctx.TenantId, Employment, "Onboarding"))
    await Enqueue(Tx, Ctx.TenantId, "ProvisionAccounts", { EmploymentId: Employment.Id }, `Provision:${Employment.Id}`)
    const Year = Number(Input.StartDate.slice(0, 4))
    const Code = `EMP-${Year}-${String(await NextNumber(Tx, Ctx.TenantId, "Employee", Year)).padStart(5, "0")}`
    await Tx.update(Employments).set({ Code }).where(and(eq(Employments.TenantId, Ctx.TenantId), eq(Employments.Id, Employment.Id)))
    return { ...Employment, Code }
  })
}
```

`TasksFromTemplates` validates that `PositionId` belongs to the tenant (else `404`) before copying items. The counter is taken last so a failed insert does not hold its row lock longer than needed.

## Verify

- [ ] `[M]` Hiring the same national ID twice in one tenant yields one employee and one open employment.
- [ ] `[M]` After `LastWorkingDate`, the revoke job has disabled the account and killed sessions (test with a fake clock in Africa/Cairo).
- [ ] `[S]` A withdrawn resignation leaves the account active after the revoke job ran.
- [ ] `[S]` A not-ready employment appears on the run's error list and receives no zero payslip.
- [ ] `[A]` A failed directory sync is retried after commit and never rolls back the hire.

## Pitfalls

- **Access revoked by a task someone ticks** → ex-employees still log in weeks later → scheduled revoke job.
- **Rehire as a new employee row** → duplicated person, broken history and insurance → same employee, new employment.
- **Provisioning inside the hire transaction** → a provider timeout rolls back the hire, or a rollback leaves a live account → outbox job after commit.

## Related

`domains/hr/recruitment-pipeline.md` · `domains/hr/end-of-service.md` · `domains/hr/employee-documents.md` · `domains/hr/contracts-probation.md` · `backend/workflows/checklists-tasks.md` · `security/personal-data.md`
