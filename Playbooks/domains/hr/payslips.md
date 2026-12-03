# Payslips

- **Situation:** the payslip an employee sees or downloads, earnings and deductions lines, employer contributions, rounding, totals that must add up, PDF in Arabic, re-issuing a payslip, "مفردات المرتب", "قسيمة المرتب مش مظبوطة".
- **Skip when:** the payroll provider issues payslips and we only link to them.
- **Decision:** a payslip is an immutable set of `PayslipLines` (pay item code, kind, quantity, rate, amount in minor units, source reference) written by the payroll run; the payslip row stores gross, deductions and net with a database check that they reconcile with its lines, each line is rounded once by a stated rule, and a re-issue is a new version that supersedes the old one, never an edit. Rounding rule, item codes and numbering are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fixed salary with a few allowances and deductions; web view |
| Standard | Lines from attendance, overtime, loans, tax and insurance; PDF; employee self-service |
| Advanced | Several pay groups, year-to-date figures, net rounding with carry-forward, e-signature or bulk email delivery |

## Rules

### Minimum — always, never cut

- Every line references a `PayItems` catalog row (code, Arabic and English name, kind `Earning` / `Deduction` / `EmployerContribution`, taxable and insurable flags, display order). No free-text lines.
- Amounts are `bigint` minor units (`backend/data/money.md`); each line is rounded once at creation by the stated rule (default half-up to the piaster). Totals are sums of rounded lines, never a separately rounded figure.
- `GrossMinor = SUM(Earning)`, `DeductionsMinor = SUM(Deduction)`, `NetMinor = GrossMinor − DeductionsMinor`; employer contributions are shown separately and are not in net. A `CHECK` on the payslip enforces `NetMinor = GrossMinor - DeductionsMinor`, and a test enforces totals = line sums.
- Lines and totals of a payslip in a locked run are never updated (`domains/hr/payroll-runs.md`). Money corrections are adjustments in the next run.
- An employee reads only their own payslips; HR reads by scope. Another employee's id → `404`, not `403` (`backend/auth/scoped-access.md`). The owner check (`TenantId`, `EmployeeId` or HR scope) is in the same `WHERE` as the id, for the payslip, its lines and its PDF link.
- Lists return totals and period only (never lines), keyset-paginated 24 per page on `(TenantId, EmployeeId, PeriodStart DESC, Id)`; lines load for one payslip at a time.

### Standard — adds

- A line stores what produced it: `Quantity` (days, minutes), `RateMinor`, `SourceType` + `SourceId` (overtime entry, loan installment, adjustment) and the rule version id for tax and insurance lines.
- A salary change mid-period produces two basic-salary lines with their own date ranges, not one blended figure.
- The PDF is rendered by a job from stored lines only (never recalculated), stored privately (`backend/files/uploads.md`) and served by a short-lived signed URL; Arabic RTL layout with amounts left-to-right (`frontend/rtl-i18n.md`).
- Payslip numbers are sequential per tenant and year, assigned when the run is locked, from a counter row updated atomically.
- Lines with zero amount are hidden unless the item is marked always-show.

### Advanced — adds

- Re-issue: a presentation fix (name, job title, a wrong label) creates version n+1 with a reason; the old version is `Superseded`, kept and still downloadable by HR. Amounts on a re-issue must equal the original's; a change of amount is an adjustment or a reversal run.
- Net rounding to whole pounds when the owner asks: an explicit `Rounding` line on this payslip and an opposite adjustment carried to the next run, so nothing is lost.
- Year-to-date figures are computed from locked payslips of the tax year, never stored as editable numbers.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Three lines of 33.335 EGP each before rounding | Each line 33.34 (half-up), total 100.02; total is the sum of rounded lines, not round(100.005) |
| Net would be negative | Payslip not issued; the run cannot approve it (carry-forward per the run's policy) |
| Employee changes the payslip id in the URL to a colleague's | `404` |
| Employee name corrected after lock | Re-issue as version 2 with the same amounts; version 1 marked `Superseded` |
| Re-issue attempt with a different net | `409`: amounts change only through adjustments or reversal |
| Salary raise effective on the 10th | Two basic lines (1st–9th, 10th–end) with quantities and rates |
| Overtime line | Shows minutes, rate and multiplier from the entry, so the employee can check it |
| PDF link forwarded after it expired | `403` or the project's code for an expired link; a new link needs a fresh access check |
| Data at 100×: 10,000 employees × 5 years = 600,000 payslips, 10,000 PDFs at month end | Rendered by a job in chunks of 200 after lock (lines loaded with one `inArray` query per chunk), stored once; downloads never render on request; self-service reads one keyset page by index |
| Twice / parallel: two HR users re-issue the same payslip at once | Unique `(TenantId, EmployeeId, RunId, Version)` and supersede by conditional update on the current version: one new version, the other `409` |
| Twice / parallel: PDF job retried after a crash | Same storage key per `(PayslipId, Version)`: overwritten with the identical file, no duplicate |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Payslips = pgTable("Payslips", {
  ...BaseColumns,
  RunId: uuid("RunId").notNull(),
  EmployeeId: uuid("EmployeeId").notNull(),
  Version: integer("Version").notNull().default(1),
  Status: text("Status").notNull().default("Current"),
  GrossMinor: bigint("GrossMinor", { mode: "bigint" }).notNull(),
  DeductionsMinor: bigint("DeductionsMinor", { mode: "bigint" }).notNull(),
  NetMinor: bigint("NetMinor", { mode: "bigint" }).notNull(),
}, (T) => [
  uniqueIndex("PayslipsVersion").on(T.TenantId, T.EmployeeId, T.RunId, T.Version),
  check("PayslipsNet", sql`${T.NetMinor} = ${T.GrossMinor} - ${T.DeductionsMinor} AND ${T.NetMinor} >= 0`),
])

export function Totals(Lines: { Kind: TLineKind; AmountMinor: bigint }[]) {
  const Sum = (Kind: TLineKind) => Lines.filter((L) => L.Kind === Kind).reduce((A, L) => A + L.AmountMinor, 0n)
  const GrossMinor = Sum("Earning")
  const DeductionsMinor = Sum("Deduction")
  return { GrossMinor, DeductionsMinor, NetMinor: GrossMinor - DeductionsMinor, EmployerMinor: Sum("EmployerContribution") }
}
```

`Totals` runs on already-rounded lines; there is no rounding step after it.

## Verify

- [ ] `[M]` For every payslip, stored totals equal the sums of its lines (one SQL query, zero rows returned).
- [ ] `[M]` An employee session cannot fetch another employee's payslip or PDF.
- [ ] `[S]` The PDF of a locked payslip renders identical figures after a tax table changes.
- [ ] `[A]` A re-issue with changed amounts is rejected; one with the same amounts supersedes the old version.

## Pitfalls

- **Rounding the total separately from the lines** → payslip off by a piaster from its lines → total = sum of rounded lines.
- **Recomputing the PDF from current rules** → old payslips change → render from stored lines.
- **Employer contributions inside net** → net wrong, bank file wrong → separate kind.
- **Public or long-lived PDF links** → salaries leak by forwarding → private storage, short signed URLs.

## Related

`domains/hr/payroll-runs.md` · `domains/hr/income-tax-egypt.md` · `domains/hr/social-insurance-egypt.md` · `backend/data/money.md` · `security/personal-data.md` · `frontend/rtl-i18n.md`
