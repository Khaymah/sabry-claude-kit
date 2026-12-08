# Milestone billing (fixed-fee projects)

- **Situation:** a fixed-price project (software, consulting, design, fit-out) billed in milestones: 30% advance at signing, 40% on delivery, 30% on acceptance (دفعات حسب مراحل المشروع); the client must accept a milestone before it is invoiced, "the client didn't reply for a month", a change order adds scope, 10% retention held until warranty ends, recovering the advance from later invoices, "the milestone was invoiced twice".
- **Skip when:** hourly billing (`domains/projects/time-tracking-billing.md`); construction progress claims by measured quantities (`domains/construction/progress-invoices-certificates.md`); a marketplace holding the client's money in escrow (`domains/marketplace/freelance-escrow-milestones.md`).
- **Decision:** a project's milestones are rows whose amounts, in integer minor units, always sum exactly to the contract value (percentages allocated with the remainder on the last milestone, checked under the project lock on every schedule change); a milestone moves `Planned → Ready → Accepted → Invoiced → Paid` by guarded transitions, acceptance records who accepted and the evidence (or a deemed acceptance after the contract's days), and invoicing is a guarded `Accepted → Invoiced` that creates exactly one invoice with the advance recovery and retention computed so the totals land exactly on the advance and retention amounts. Percentages, deemed-acceptance days, statuses and codes are defaults when the project has none and the signed contract wins; exact sums, invoice once, frozen invoiced milestones and the tenant filter are absolute. Revenue recognition is separate from billing and is the accountant's call.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Milestone schedule, acceptance, one invoice per milestone |
| Standard | Advance invoice and recovery, retention, change orders, deemed acceptance, client portal acceptance |
| Advanced | Multi-currency contracts, partial acceptance, revenue by percentage of completion with the accountant |

## Rules

### Minimum — always, never cut

- `ProjectMilestones(Id, TenantId, ProjectId, SortOrder, Name, AmountMinor, DueOn, Status, ReadyAt, AcceptedAt, AcceptedBy, AcceptanceMethod, EvidenceFileId, InvoiceId, Version)`; the project holds `ContractValueMinor`, `Currency`, `AdvanceMinor`, `AdvanceRecoveredMinor`, `RetentionBps`, `RetainedMinor`.
- Any schedule change (add, edit, cancel, change order) locks the project row and checks `sum(AmountMinor of non-cancelled milestones) + AdvanceMinor = ContractValueMinor` → else `409 SCHEDULE_NOT_BALANCED { DifferenceMinor }`; percentages use `Allocate` with the remainder on the last milestone (`backend/data/money.md`).
- Transitions are guarded updates (`backend/workflows/state-machines.md`); an invoiced milestone's amount, name and acceptance never change → `409 MILESTONE_INVOICED`.
- Invoicing: `UPDATE "ProjectMilestones" SET "Status" = 'Invoiced' WHERE "TenantId" = $t AND "Id" = $m AND "Status" = 'Accepted' RETURNING …` in the same transaction as the invoice, plus unique `(TenantId, MilestoneId)` on `InvoiceLines`; no row → `409 MILESTONE_NOT_INVOICEABLE`.
- Acceptance stores who (client user or our staff on the client's written confirmation), when, how (`Portal`, `SignedCertificate`, `Deemed`) and the evidence file; our own staff cannot mark `Portal` acceptance.
- Project, milestone and client portal access are tenant- and client-scoped; another client's milestone id → `404`.

### Standard — adds

- The advance is invoiced at signing as its own document; each milestone invoice recovers `AmountMinor × AdvanceMinor ÷ (ContractValueMinor − AdvanceMinor)` (half-up), capped at what is left, and the last milestone recovers exactly the remainder, so recovery ends at `AdvanceMinor`.
- Retention: `RetentionBps` of each milestone (half-up) is withheld on the invoice as a retention receivable and released by a separate invoice at final acceptance or warranty end; the last milestone invoice withholds exactly `round((ContractValueMinor − AdvanceMinor) × RetentionBps ÷ 10000) − RetainedMinor`, so the total lands on the target (`domains/construction/retention-bonds.md` for guarantees in place of cash retention).
- Deemed acceptance: a milestone `Ready` for `DeemedAcceptanceDays` (from the contract, default 10 working days on the tenant calendar) with no rejection becomes `Accepted` by a job with `AcceptanceMethod = 'Deemed'`; the `ReadyAt` instant and the notice sent are the evidence.
- A rejection needs a reason and returns the milestone to `Planned` with history; repeated rejections are visible to the account manager.
- Change orders are approved (`backend/workflows/approvals.md`) and signed amendments; they raise `ContractValueMinor` and add or adjust only un-invoiced milestones in the same locked transaction.
- VAT from the dated rate on each invoice (`domains/billing/vat-egypt.md`) and the Egyptian e-invoice where required (`domains/accounting/e-invoice-egypt.md`); cancelling an issued milestone invoice is a credit note that returns the milestone to `Accepted`.

### Advanced — adds

- Partial acceptance splits a milestone into accepted and remaining parts that still sum to the original.
- Revenue by percentage of completion or by milestone, decided with the accountant (`domains/accounting/deferred-revenue-recognition.md`); billing never posts revenue directly.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Contract 100,000.00, three equal milestones | 33,333.33 + 33,333.33 + 33,333.34; sum exact |
| 30% advance on 100,000.00, milestones 40,000 and 30,000 | Recoveries 17,142.86 and 12,857.14 (the remainder) = 30,000.00 exactly |
| Client silent 10 working days after `Ready`, contract allows deemed acceptance | Job accepts with method `Deemed`; Eid days not counted |
| Staff marks a milestone accepted "by portal" | Refused: `Portal` only from the client user; staff use `SignedCertificate` with the file |
| Change order +20,000 after milestone 1 was invoiced | Contract value 120,000; a new milestone or un-invoiced ones adjusted; milestone 1 untouched |
| Edit of an invoiced milestone's amount | `409 MILESTONE_INVOICED` |
| Schedule saved summing to 99,999.99 | `409 SCHEDULE_NOT_BALANCED { DifferenceMinor: "1" }` |
| Client user opens another client's project milestone | `404 MILESTONE_NOT_FOUND` |
| Data at 100×: 20k projects, nightly deemed-acceptance job | Partial index `("TenantId", "ReadyAt") WHERE "Status" = 'Ready'`; chunks of 500 with `FOR UPDATE SKIP LOCKED` |
| Twice / parallel: two accountants click "Invoice" on the same milestone | Guarded `Accepted → Invoiced` plus unique `(TenantId, MilestoneId)` on invoice lines: one invoice; the other `409 MILESTONE_NOT_INVOICEABLE` |
| Twice / parallel: client accepts in the portal while the deemed job runs | Both guarded on `Status = 'Ready'`: one acceptance recorded |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AdvanceRecovery(AmountMinor: bigint, AdvanceMinor: bigint, ContractValueMinor: bigint, RecoveredMinor: bigint, IsLast: boolean) {
  const Left = AdvanceMinor - RecoveredMinor
  if (IsLast) return Left
  const Base = ContractValueMinor - AdvanceMinor
  const Share = Base > 0n ? (AmountMinor * AdvanceMinor * 2n + Base) / (2n * Base) : 0n
  return Share < Left ? Share : Left
}

export async function InvoiceMilestone(Ctx: TCtx, MilestoneId: string) {
  return db.transaction(async (Tx) => {
    const [M] = await Tx.select({ ProjectId: ProjectMilestones.ProjectId }).from(ProjectMilestones)
      .where(and(eq(ProjectMilestones.TenantId, Ctx.TenantId), eq(ProjectMilestones.Id, MilestoneId)))
    if (!M) throw new AppError("MILESTONE_NOT_FOUND", 404)
    const [P] = await Tx.select().from(Projects).where(and(eq(Projects.TenantId, Ctx.TenantId), eq(Projects.Id, M.ProjectId))).for("update")
    const [Row] = await Tx.update(ProjectMilestones).set({ Status: "Invoiced" })
      .where(and(eq(ProjectMilestones.TenantId, Ctx.TenantId), eq(ProjectMilestones.Id, MilestoneId), eq(ProjectMilestones.Status, "Accepted")))
      .returning({ AmountMinor: ProjectMilestones.AmountMinor, Name: ProjectMilestones.Name })
    if (!Row) throw new AppError("MILESTONE_NOT_INVOICEABLE", 409)
    const [Open] = await Tx.select({ N: sql<number>`count(*)::int` }).from(ProjectMilestones)
      .where(and(eq(ProjectMilestones.TenantId, Ctx.TenantId), eq(ProjectMilestones.ProjectId, M.ProjectId),
        notInArray(ProjectMilestones.Status, ["Invoiced", "Paid", "Cancelled"])))
    const IsLast = Open.N === 0
    const Recovery = AdvanceRecovery(Row.AmountMinor, P.AdvanceMinor, P.ContractValueMinor, P.AdvanceRecoveredMinor, IsLast)
    const Bps = BigInt(P.RetentionBps)
    const Retention = IsLast ? ((P.ContractValueMinor - P.AdvanceMinor) * Bps + 5_000n) / 10_000n - P.RetainedMinor : (Row.AmountMinor * Bps + 5_000n) / 10_000n
    await Tx.update(Projects).set({ AdvanceRecoveredMinor: sql`${Projects.AdvanceRecoveredMinor} + ${Recovery}`, RetainedMinor: sql`${Projects.RetainedMinor} + ${Retention}` })
      .where(and(eq(Projects.TenantId, Ctx.TenantId), eq(Projects.Id, M.ProjectId)))
    const InvoiceId = await CreateInvoice(Tx, Ctx, { ClientId: P.ClientId, Currency: P.Currency, Lines: [
      { MilestoneId, Description: Row.Name, AmountMinor: Row.AmountMinor },
      { Description: "Advance recovery", AmountMinor: -Recovery },
      { Description: "Retention", AmountMinor: -Retention },
    ] })
    await Tx.update(ProjectMilestones).set({ InvoiceId }).where(and(eq(ProjectMilestones.TenantId, Ctx.TenantId), eq(ProjectMilestones.Id, MilestoneId)))
    return { InvoiceId, Recovery, Retention }
  })
}
```

The project row lock serialises invoicing within a project, so the "last open milestone" count and the recovered total cannot race. `CreateInvoice` computes VAT on the taxable base from the dated rate (whether VAT applies before or after retention is confirmed with the owner's accountant) and takes the number with `NextNumber` last. `AdvanceRecovery` rounds half-up with integers only.

## Verify

- [ ] `[M]` A schedule that does not sum to the contract value cannot be saved.
- [ ] `[M]` Two parallel invoice requests on one milestone produce one invoice.
- [ ] `[S]` Advance recoveries across all milestones sum exactly to the advance.
- [ ] `[S]` Deemed acceptance skips holidays and records method `Deemed`.
- [ ] `[S]` A credit note for a milestone invoice returns it to `Accepted` once.
- [ ] `[A]` Partial acceptance parts sum to the original milestone.

## Pitfalls

- **Percent milestones stored as percentages and computed at invoice time** → totals off by piasters after change orders → stored integer amounts with the remainder on the last.
- **Advance recovered by a flat percent on every invoice** → recovery overshoots or leaves a balance → last milestone takes the exact remainder.
- **Billing on "Ready"** → invoices before the client accepted → invoice only from `Accepted`.

## Related

`domains/projects/time-tracking-billing.md` · `domains/accounting/deferred-revenue-recognition.md` · `domains/construction/retention-bonds.md` · `backend/data/money.md` · `backend/workflows/state-machines.md` · `domains/billing/vat-egypt.md`
