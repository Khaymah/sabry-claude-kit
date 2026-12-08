# Employee self-service

- **Situation:** an employee portal or app: my payslips, my leave balance and requests, my attendance and punch corrections, my documents and letters, updating my phone, address or bank account, a manager's "my team" view, ex-employees downloading old payslips, "الموظف يشوف قسيمته من الموبايل", "حد غير رقم حساب زميله".
- **Skip when:** only HR uses the system and employees receive printed or emailed documents.
- **Decision:** every self-service route lives under `/me/...` and resolves the employee and employment from the session, never from an id in the path or body; employees read only their own records, and every change they make is a request (leave, punch correction, letter, data change) that HR or their manager approves, never a direct write to HR, payroll or bank data; sensitive changes (bank account, national ID, name, marital status, dependents) need a recent step-up, notify the employee on the old channel and wait for HR approval and a cooling-off period. Route names, codes and the list of sensitive fields are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Employees view payslips and leave balance, request leave |
| Standard | Data change requests, punch corrections, documents and letters, manager team view, mobile app |
| Advanced | Ex-employee access, delegated access (an assistant for a manager), kiosk mode for shared devices on the shop floor |

## Rules

### Minimum — always, never cut

- `/me/*` handlers take `EmployeeId` and `EmploymentId` from the session context; a path or query id that points to another employee is never accepted. Where an id is unavoidable (`/me/payslips/:Id`), the `WHERE` carries `TenantId` and the caller's `EmployeeId` → otherwise `404`.
- Employees never call HR endpoints; the HR API checks HR permissions and scope separately (`backend/auth/rbac.md`), so a missing check on one side does not expose the other.
- What an employee sees of their own pay is what HR published: locked payslips only, never a draft run, never another employee's figures, never the employer's cost rates.
- Requests are rows with statuses and an approver; the employee can withdraw a pending request (conditional update `WHERE "Status" = 'Pending'`), never edit an approved one.
- Edge validation on every form: phone via `NormalizePhone`, address and reason ≤ 500 chars, dates within the leave or correction windows; bad input → `400 VALIDATION_FAILED` with `Details` for every field.
- Rate limits per employee on request creation and downloads (`backend/reliability/rate-limit.md`); responses carry only the fields the screen shows.

### Standard — adds

- Data change requests: `ProfileChangeRequests (TenantId, EmployeeId, Field, NewValueEncrypted, Status, RequestedAt, DecidedBy)`; non-sensitive fields (personal phone, address) may auto-apply by tenant policy; sensitive ones wait for HR with supporting documents.
- Bank account change: requires step-up authentication within the last 10 minutes (`403 STEP_UP_REQUIRED`, `backend/auth/step-up-auth.md`), sends a notice to the previous phone and email ("if this wasn't you"), and follows the approval and cooling-off rules of `domains/hr/payroll-bank-files.md`; the new account never pays the next file before it is active.
- Manager team view: direct and indirect reports from the org chart (`domains/hr/org-chart-positions.md`): attendance, leave calendar and pending approvals; never salaries, payslips, medical data, dependents or documents not marked visible to managers.
- Payslip PDFs are pre-rendered after lock (`domains/hr/payslips.md`) and served by short signed URLs; the list is keyset-paginated, newest first.
- Ex-employees keep read-only access to their payslips and letters for the period the owner states (default 12 months after `LastWorkingDate`), through the same login with every write route closed; after that, HR provides documents on request.
- Mobile: the app uses the same API; tokens follow `backend/auth/sessions.md`; offline mode shows cached balances marked with their time, never cached payslip PDFs on shared devices.

### Advanced — adds

- Delegation (an assistant files requests for a manager) through `backend/auth/delegated-access.md`, recorded as "on behalf of".
- Shared kiosk devices: short sessions, PIN plus badge, no document downloads, automatic logout after inactivity.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Employee requests `/me/payslips/<colleague's payslip id>` | `404`; nothing about the payslip is revealed |
| Employee posts to `/me/leave-requests` with `"EmployeeId": "<colleague>"` in the body | Field ignored; the request is created for the caller |
| Bank account change from a session that logged in two days ago | `403 STEP_UP_REQUIRED`; after step-up the request is `Pending`, the old channel is notified |
| Bank account change approved the day before the bank file | Old account paid this month; the new one active after the cooling-off |
| Payroll run `Calculated` but not locked | Not visible to employees; their payslip list shows only locked months |
| Manager opens the team view | Leave and attendance of reports; no salary or medical fields in the JSON |
| Former employee logs in eight months after leaving | Read-only access to payslips and letters; leave and change requests return `403` |
| Employee double-taps "submit" on a punch correction | Idempotency key on the request (`backend/reliability/idempotency.md`): one correction |
| 10,000 employees open their payslips within an hour of release | Pre-rendered PDFs, signed URLs, list from index `(TenantId, EmployeeId, PeriodStart DESC, Id)`; no rendering on request; per-employee rate limit absorbs refresh storms |
| Data at 100×: 100,000 employees across tenants, 20 requests/s at month end | Every `/me` query is a single-row or keyset read on an index starting with `(TenantId, EmployeeId)`; no tenant-wide scan |
| Twice / parallel: employee withdraws a request while the manager approves it | Both are conditional updates on `Pending`: exactly one wins; the loser gets `409` with the current status |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Me = new Hono<TEnv>()
Me.use("*", RequireEmployeeSession)

Me.get("/payslips/:Id", async (c) => {
  const { TenantId, EmployeeId } = c.get("Ctx")
  const Id = ParseUuid(c.req.param("Id"))
  const [Slip] = await db.select({ Id: Payslips.Id, PeriodStart: PayrollRuns.PeriodStart, GrossMinor: Payslips.GrossMinor,
      DeductionsMinor: Payslips.DeductionsMinor, NetMinor: Payslips.NetMinor })
    .from(Payslips)
    .innerJoin(PayrollRuns, and(eq(PayrollRuns.Id, Payslips.RunId), eq(PayrollRuns.TenantId, TenantId), inArray(PayrollRuns.Status, ["Locked", "Paid"])))
    .where(and(eq(Payslips.Id, Id), eq(Payslips.TenantId, TenantId), eq(Payslips.EmployeeId, EmployeeId), eq(Payslips.Status, "Current")))
  if (!Slip) throw new AppError("NOT_FOUND", 404)
  return c.json({ Success: true, Data: { ...Slip, GrossMinor: String(Slip.GrossMinor), DeductionsMinor: String(Slip.DeductionsMinor), NetMinor: String(Slip.NetMinor) } })
})

Me.post("/bank-account", RequireStepUp({ MaxAgeSeconds: 600 }), async (c) => {
  const Ctx = c.get("Ctx")
  const Input = BankAccountSchema.parse(await c.req.json())
  const Request = await RequestBankAccountChange(Ctx.TenantId, Ctx.EmploymentId, Input)
  return c.json({ Success: true, Data: { Id: Request.Id, Status: Request.Status } }, 202)
})
```

`ParseUuid` turns a malformed id into `404`, not `500`. `BankAccountSchema` validates the IBAN (`domains/hr/payroll-bank-files.md`); `RequestBankAccountChange` writes the pending request, the old-channel notice to the outbox and the audit row in one transaction. Amounts are strings on the wire unless the project already sends them otherwise.

## Verify

- [ ] `[M]` An auth-matrix test: every `/me` route with another employee's ids returns `404` (`quality/testability/auth-matrix-tests.md`).
- [ ] `[M]` No `/me` response contains a draft run's figures.
- [ ] `[S]` A bank change without recent step-up returns `403 STEP_UP_REQUIRED`; with it, the old channel receives a notice.
- [ ] `[S]` The manager team view JSON has no salary, payslip or medical keys.
- [ ] `[A]` A kiosk session cannot download documents.

## Pitfalls

- **`/employees/:Id/payslips` reused for self-service with a front-end filter** → any employee reads any payslip by changing the id → session-derived `/me` routes.
- **Self-service writes straight to HR tables** → unreviewed changes to bank and identity data → change requests with approval.
- **Bank change applied instantly** → salary diverted by one stolen password → step-up, notification, approval, cooling-off.

## Related

`domains/hr/payslips.md` · `domains/hr/leave-balances.md` · `domains/hr/payroll-bank-files.md` · `domains/hr/hr-letters-requests.md` · `backend/auth/step-up-auth.md` · `security/idor-object-access.md`
