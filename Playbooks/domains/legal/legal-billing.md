# Legal fees and billing

- **Situation:** a law firm bills clients by fixed fee per stage (أتعاب مقدمة / أتعاب عند الحكم), a monthly retainer for companies (أتعاب شهرية), hourly time, a success fee as a share of what is recovered (نسبة من المحكوم به), plus court fees and expert deposits paid on the client's behalf; "we billed the first-instance stage twice", "the success fee was computed on the judgment, but we collected half", the partner wants to write off hours.
- **Skip when:** the firm bills from an accounting package and the system only records time (`domains/hr/project-timesheets.md`). Client money held in trust: `domains/legal/client-trust-accounts.md`.
- **Decision:** each matter has a versioned `FeeAgreements` row (fixed stages, retainer, hourly rate card, success share with cap) signed by the client, and every invoice line points to exactly one billable source (a milestone reached, a retainer period, approved time entries, a collection, a disbursement) that is unique per source, so nothing is billed twice; success fees are computed on money actually collected unless the agreement says otherwise, disbursements are passed through at cost with receipts, and tax treatment comes from dated rows the firm's accountant confirms. Fee types, rounding and codes are defaults when the project has none; the signed agreement wins; integer money, one bill per source and the tenant and matter filters are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Fixed fees per matter, a few invoices a month |
| Standard | Stages, retainers, hourly time, disbursements, success fees, payment from trust |
| Advanced | Corporate clients with e-invoices and withholding, rate cards per client, write-down reports, budgets per matter |

## Rules

### Minimum — always, never cut

- `FeeAgreements(Id, TenantId, MatterId, Version, Type: Fixed | Staged | Retainer | Hourly | Success | Mixed, Currency, SignedOn, DocumentId, Status: Draft | Signed | Superseded)`; one `Signed` version per matter (partial unique). A change is a new version signed again; invoices keep the version they used.
- Lines (each with `TenantId`): `FeeStages(AgreementId, Code, AmountMinor)`, `RetainerTerms(AgreementId, MonthlyMinor, AnchorDay)`, `SuccessTerms(AgreementId, ShareBps, CapMinor null, BilledMinor, Basis: Collected | Awarded)`; amounts integer piasters, shares in basis points (`backend/data/money.md`).
- Every billable source is billed once: `InvoiceLines` unique `(TenantId, SourceType, SourceId)` for stages, retainer periods (`RetainerPeriod:<AgreementId>:<YYYY-MM>`), collections and disbursements; time entries are stamped with `InvoiceId` by `UPDATE … WHERE "InvoiceId" IS NULL` (`project-timesheets.md`).
- A stage is billable only after its event is recorded on the matter (filing done, judgment issued) by a lawyer on the matter → else `409 STAGE_NOT_REACHED`.
- Disbursements (court fees, stamps, expert deposits, official copies) carry the receipt file and the amount paid; they are billed at cost on lines flagged `IsDisbursement`, never marked up unless the agreement says so.
- Every read and write filters `TenantId` and the matter access predicate (`domains/legal/case-management.md`); an invoice, agreement or matter id outside it → `404`.

### Standard — adds

- Success fee = `min(Cap, Basis amount × ShareBps / 10,000)`, rounded half-up once per collection; with `Basis = Collected` each collection received into trust creates one success-fee line for its own amount, so partial recoveries bill in proportion and never more than the cap in total (cap tracked on the agreement by a guarded relative update).
- Retainers bill by a monthly run with unique periods, as subscriptions (`domains/billing/subscriptions.md`); months already billed are never re-billed, missed months are billed once each in order.
- Hourly: approved time only, at the rate stamped at approval; a partner's write-down keeps worked minutes and billed minutes separately with a reason (`WriteDownReason`), so realisation reports stay honest.
- Invoice numbers `NextNumber(Tx, TenantId, "Invoice", Year)`; VAT and withholding come from dated tax rows confirmed by the firm's accountant (`domains/billing/vat-egypt.md`, `domains/accounting/withholding-tax-egypt.md`); whether disbursements paid as the client's agent fall outside VAT is the accountant's call, recorded on the row. Corporate clients that need e-invoices go through `domains/accounting/e-invoice-egypt.md`.
- Paying an invoice from the client's trust balance is the trust transfer of `client-trust-accounts.md` plus the receivable allocation, in one transaction, only after the invoice was sent.
- A disputed invoice is corrected by a credit note (`domains/accounting/credit-notes.md`), never by editing the issued invoice.
- Disbursements the firm paid from its own money are a receivable from the client until billed (`AccountsReceivable` sub-type `Disbursements`), aged in the debtor report.

### Advanced — adds

- Budgets per matter and stage with alerts at the owner's thresholds; rate cards per client and role, effective-dated.
- Realisation and collection reports per partner: worked value vs billed vs collected.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Bill first-instance stage" clicked twice, or two staff bill it at once | Unique `(TenantId, SourceType, SourceId)`: one line; the second gets `409 ALREADY_BILLED` |
| Success share 10% with cap 200,000.00; judgment 3,000,000.00, collected 1,200,000.00 so far | `Basis = Collected`: fee 120,000.00 now; a later collection of 1,800,000.00 bills 80,000.00 (cap reached), not 180,000.00 |
| Same agreement with `Basis = Awarded` | Fee 200,000.00 billable once on the judgment event, whatever was collected |
| Stage "appeal" billed but the client decided not to appeal | `409 STAGE_NOT_REACHED`; no line |
| Rate raised after the hours were approved | Entries keep the approved rate; the invoice uses it |
| Court fee receipt of 1,250.00 billed with a 10% markup the agreement does not allow | Line amount must equal the receipt: `400 VALIDATION_FAILED` on `AmountMinor` |
| Retainer run down for two months | Two retainer lines, one per month, in order; a third run adds nothing |
| Agreement re-signed with a higher fixed fee after stage 1 was billed | Stage 1 stays on version 1; stages billed afterwards use version 2 |
| Client of tenant A opens an invoice of tenant B in the portal | `404`; the portal reads invoices `WHERE "ClientId" = $me` |
| Data at 100×: 25k matters, 3M time entries, month-end billing | Unbilled entries via partial index `(TenantId, MatterId, WorkDate) WHERE "InvoiceId" IS NULL AND "Status" = 'Approved'`; drafts built per matter in their own transactions, never one transaction for the firm |
| Twice / parallel: two draft invoices for the same matter pick the same time entries | Stamping `WHERE "InvoiceId" IS NULL`: each entry lands on one invoice; the other draft drops those lines |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function SuccessFeeMinor(BasisMinor: bigint, ShareBps: bigint, CapLeftMinor: bigint | null) {
  if (BasisMinor < 0n || ShareBps < 0n || ShareBps > 10_000n) throw new AppError("VALIDATION_FAILED", 400)
  const Fee = (BasisMinor * ShareBps + 5_000n) / 10_000n
  return CapLeftMinor === null ? Fee : Fee < CapLeftMinor ? Fee : CapLeftMinor
}

export async function BillCollection(Tx: TTx, Ctx: TCtx, In: { InvoiceId: string; AgreementId: string; CollectionId: string; CollectedMinor: bigint }) {
  const [Terms] = await Tx.select({ ShareBps: SuccessTerms.ShareBps, CapMinor: SuccessTerms.CapMinor, BilledMinor: SuccessTerms.BilledMinor })
    .from(SuccessTerms).where(and(eq(SuccessTerms.TenantId, Ctx.TenantId), eq(SuccessTerms.AgreementId, In.AgreementId), eq(SuccessTerms.Basis, "Collected"))).for("update")
  if (!Terms) throw new AppError("AGREEMENT_NOT_FOUND", 404)
  const CapLeft = Terms.CapMinor === null ? null : Terms.CapMinor - Terms.BilledMinor
  const Fee = SuccessFeeMinor(In.CollectedMinor, BigInt(Terms.ShareBps), CapLeft)
  if (Fee === 0n) return null
  const [Line] = await Tx.insert(InvoiceLines).values({ TenantId: Ctx.TenantId, InvoiceId: In.InvoiceId, SourceType: "Collection", SourceId: In.CollectionId, AmountMinor: Fee, IsDisbursement: false })
    .onConflictDoNothing().returning({ Id: InvoiceLines.Id })
  if (!Line) throw new AppError("ALREADY_BILLED", 409)
  await Tx.update(SuccessTerms).set({ BilledMinor: sql`${SuccessTerms.BilledMinor} + ${Fee}` })
    .where(and(eq(SuccessTerms.TenantId, Ctx.TenantId), eq(SuccessTerms.AgreementId, In.AgreementId)))
  return Line.Id
}
```

The success terms row is locked, so two collections billed at once cannot both use the remaining cap. The caller has loaded the collection and the invoice through the matter predicate and checked the invoice is a draft of the same matter. `SuccessFeeMinor(1_200_000_00n, 1_000n, 200_000_00n)` is `120_000_00n`; with 120,000.00 already billed and 1,800,000.00 collected next, the cap left (80,000.00) wins.

Other stacks: any billing engine with a unique source key per line and the same integer arithmetic.

## Verify

- [ ] `[M]` Billing the same stage, retainer month or collection twice (and in parallel) yields one line.
- [ ] `[M]` A disbursement line differs from its receipt only when the agreement allows a markup.
- [ ] `[S]` Success fee on partial collections never exceeds the cap in total (property test over random collections).
- [ ] `[S]` A write-down keeps worked minutes and billed minutes apart with a reason.
- [ ] `[A]` Realisation report: worked value − write-downs = billed value per partner.

## Pitfalls

- **Success fee computed on the judgment amount by default** → the client is billed for money never recovered → basis from the agreement, collected by default.
- **Editing an issued invoice** → the client's copy and the books disagree → credit note.
- **Marking up court fees silently** → professional complaint → pass through at cost with the receipt.
- **Stage billing on a date instead of an event** → stages billed that never happened → event recorded on the matter.

## Related

`domains/legal/client-trust-accounts.md` · `domains/legal/case-management.md` · `domains/hr/project-timesheets.md` · `domains/billing/subscriptions.md` · `domains/billing/vat-egypt.md` · `domains/accounting/credit-notes.md` · `backend/data/money.md`
