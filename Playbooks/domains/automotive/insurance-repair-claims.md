# Insurance repairs at the workshop

- **Situation:** a workshop or dealer service centre repairing cars paid by an insurance company (تصليح على التامين): sending the estimate, waiting for the surveyor and the insurer's approval (موافقة شركة التامين), approved amounts per part and labour line, depreciation and deductible the customer pays (الاستهلاك والتحمل), supplementary approvals for hidden damage, the insurer paying weeks later and paying less, old parts the insurer wants back.
- **Skip when:** the insurer's own claims system (`domains/insurance/motor-claims-surveys.md`, `domains/insurance/claims-workflow.md`); a customer paying the whole repair and claiming from the insurer himself (a normal job card, `domains/automotive/workshop-job-cards.md`).
- **Decision:** the insurer's approval is stored as versioned line-level rows (`InsurerApprovals` + `ApprovalLines`: approved amount and depreciation per job line, deductible per approval); each invoiced job line splits into an insurer share and a customer share that always sum to the line, with depreciation on parts always on the customer and any excess over the approved amount on the customer only when he agreed in writing, and the deductible moved from the insurer invoice to the customer invoice as one explicit pair of lines; the insurer's later payment is matched as rows, and short payments are adjustment rows, never edits. Rates, discounts and payment terms per insurer are the contracts'; the split invariant, versioned approvals and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few insurers, approvals typed from the insurer's letter, one invoice to each payer |
| Standard | Several insurers with contract rates, supplementary approvals, receivables per insurer, remittance matching, salvage returns |
| Advanced | Electronic approvals from insurer portals, hundreds of open claims, insurer-specific rejection analytics |

## Rules

### Minimum — always, never cut

- `InsurerApprovals(TenantId, JobCardId, InsurerId, ClaimRef, VersionNo, ApprovalRef, DeductibleMinor, Status, ApprovedAt)` and `ApprovalLines(ApprovalId, JobLineId, ApprovedMinor, DepreciationBps)`; a new or supplementary approval is a new version, never an edit; the latest approved version per job line applies.
- Lines are worked only after they are approved, or after the customer signs that he pays them if the insurer refuses (`AtCustomerRisk`); a job card cannot move to `InProgress` for unapproved insurer lines otherwise → `409 PRECONDITION_FAILED { Unapproved }`.
- Split per job line at invoicing: `Covered = min(Billed, Approved)`; parts lose `floor(Covered × DepreciationBps / 10000)` to the customer; `InsurerShare = Covered − Depreciation`, `CustomerShare = Billed − InsurerShare`; `CHECK ("InsurerShareMinor" + "CustomerShareMinor" = "BilledMinor" AND both >= 0)`.
- An excess (`Billed > Approved`) goes to the customer only with his written agreement on that estimate version; otherwise invoicing → `409 EXCESS_NOT_AGREED` and the workshop either gets a supplementary approval or writes the excess down by a reasoned adjustment.
- The deductible appears twice, explicitly: `−Deductible` on the insurer invoice and `+Deductible` on the customer invoice, so totals still sum to the job.
- The car leaves only when the customer invoice (depreciation, deductible, excess, non-covered lines) is paid (`Delivered` precondition in `domains/automotive/workshop-job-cards.md`).
- Every query filters `TenantId`; an approval, claim or invoice of another tenant → `404`; the insurer's claim reference is validated (1–40 characters) and never put in URLs.

### Standard — adds

- Contract terms per insurer as dated rows: labour rate, parts discount in bps, paint material rate, payment days; the row in force on the approval date is snapshotted on the approval.
- Supplementary approval: hidden damage found after stripping is a new estimate version sent to the insurer; the job waits in `WaitingCustomer` (or a `WaitingInsurer` status) until it is approved or the customer accepts the cost.
- The insurer invoice becomes a receivable on the insurer's account (`domains/accounting/accounts-receivable.md`) with ageing by insurer.
- Remittances are imported or entered as payment rows matched by `ClaimRef`; a short payment creates an `InsurerAdjustments(ReasonCode, AmountMinor)` row: rebill the customer (only if agreed), dispute with the insurer, or write off. The invoice is never edited.
- Replaced parts the insurer wants back are listed on the approval; the job's `Delivered` step requires them returned or recorded as handed over.
- VAT on the insurer and customer invoices follows the dated rate row and the accountant's rule for who is the buyer of the service (`domains/billing/vat-egypt.md`).

### Advanced — adds

- Approvals received electronically from insurer portals are stored raw plus parsed lines; a parse difference holds the job for review.
- Per-insurer reports: approval time, cut percentage, days to pay.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Part billed 10,000.00, approved 10,000.00, depreciation 3,000 bps | Insurer 7,000.00, customer 3,000.00 |
| Part billed 12,000.00, approved 10,000.00, customer agreed to the excess, depreciation 3,000 bps | Insurer 7,000.00, customer 5,000.00 |
| Same without the customer's agreement | `409 EXCESS_NOT_AGREED` at invoicing |
| Deductible 1,000.00 | Insurer invoice line −1,000.00; customer invoice line +1,000.00; job total unchanged |
| Radiator support found broken after stripping, insurer not yet asked | New estimate version and supplementary approval request; work on that line waits |
| Insurer pays 9,500.00 against an invoice of 9,700.00 | Payment row 9,500.00 and an adjustment of 200.00 with a reason; invoice unchanged |
| Customer refuses to pay depreciation and deductible | `409 PRECONDITION_FAILED { Unpaid }` on `Delivered`; the car stays |
| Approved amount typed as `-500` or more than 15 digits | `400 VALIDATION_FAILED` |
| Insurer user of a portal opens a job card of another insurer's claim | `404`; the portal filters by `InsurerId` and tenant |
| Data at 100×: 2,000 open insurance jobs, ageing by insurer | Receivables indexed `(TenantId, InsurerId, DueDate) WHERE "BalanceMinor" > 0`; the ageing report groups by Cairo date buckets in SQL |
| Twice / parallel: the same remittance file imported twice | Unique `(TenantId, InsurerId, RemittanceRef, ClaimRef)`: nothing applied twice |
| Twice / parallel: two approval versions entered for one job at once | Unique `(TenantId, JobCardId, InsurerId, VersionNo)`: the second gets `409 EDIT_CONFLICT` and re-reads |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TLineSplit = { BilledMinor: bigint; ApprovedMinor: bigint; DepreciationBps: number; IsPart: boolean; ExcessAgreed: boolean }

export function SplitRepairLine(L: TLineSplit) {
  if (L.BilledMinor < 0n || L.ApprovedMinor < 0n || !Number.isInteger(L.DepreciationBps) || L.DepreciationBps < 0 || L.DepreciationBps > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range" }])
  if (L.BilledMinor > L.ApprovedMinor && !L.ExcessAgreed) throw new AppError("EXCESS_NOT_AGREED", 409, { ExcessMinor: (L.BilledMinor - L.ApprovedMinor).toString() })
  const Covered = L.BilledMinor < L.ApprovedMinor ? L.BilledMinor : L.ApprovedMinor
  const Depreciation = L.IsPart ? (Covered * BigInt(L.DepreciationBps)) / 10_000n : 0n
  const InsurerShareMinor = Covered - Depreciation
  return { InsurerShareMinor, CustomerShareMinor: L.BilledMinor - InsurerShareMinor, DepreciationMinor: Depreciation }
}

export function SplitRepairInvoice(Lines: TLineSplit[], DeductibleMinor: bigint) {
  const Split = Lines.map(SplitRepairLine)
  const Insurer = Split.reduce((S, X) => S + X.InsurerShareMinor, 0n)
  const Deductible = DeductibleMinor < Insurer ? DeductibleMinor : Insurer
  return { Lines: Split, InsurerTotalMinor: Insurer - Deductible, CustomerTotalMinor: Split.reduce((S, X) => S + X.CustomerShareMinor, 0n) + Deductible, DeductibleMinor: Deductible }
}
```

The caller loads the job lines and the latest approved `ApprovalLines` under the job card's row lock, writes both invoices and their lines in one transaction, and stores the deductible as its own line on each. The deductible is capped at the insurer's share, so neither invoice goes negative.

Other stacks: the same integer split; never compute a "customer percentage" as a float.

## Verify

- [ ] `[M]` For every invoiced insurance job, insurer total plus customer total equals the job total.
- [ ] `[M]` An excess without the customer's agreement blocks invoicing with 409.
- [ ] `[S]` A short insurer payment leaves the invoice unchanged and adds one adjustment row.
- [ ] `[S]` Importing the same remittance twice changes nothing the second time.
- [ ] `[A]` A parsed portal approval that differs from the raw document holds the job.

## Pitfalls

- **One "insurance amount" on the whole job** → no way to tell which lines the insurer cut → line-level approval rows.
- **Depreciation silently absorbed by the workshop** → margin lost on every insurance job → customer share per line.
- **Editing the invoice when the insurer pays less** → receivables and VAT no longer match the issued document → adjustment rows.
- **Starting hidden-damage work before approval** → unpaid work → supplementary approval or the customer's signed acceptance.

## Related

`domains/automotive/workshop-job-cards.md` · `domains/insurance/motor-claims-surveys.md` · `domains/accounting/accounts-receivable.md` · `domains/healthcare/insurance-claims.md` · `backend/files/idempotent-imports.md` · `domains/billing/vat-egypt.md`
