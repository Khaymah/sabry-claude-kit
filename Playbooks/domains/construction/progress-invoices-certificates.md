# Progress invoices and payment certificates

- **Situation:** a contractor bills the client (owner or developer) by progress claims (مستخلصات جارية): we submit measured quantities, the consultant or engineer certifies (يعتمد) a possibly lower amount, the client deducts retention, advance recovery, delay penalties and taxes, then pays; tax invoice and e-invoice per certificate, final account (المستخلص الختامي), "الاستشاري خصم من الكميات", "العميل دفع اقل من المستخلص".
- **Skip when:** we are the one certifying a subcontractor or contractor (payable side): `domains/construction/subcontractor-progress-claims.md`, which defines the cumulative mechanics this file reuses. Simple milestone invoices with no quantities: `domains/accounting/accounts-receivable.md`.
- **Decision:** a receivable certificate keeps two cumulative figures per BOQ item, what we **claimed** and what the engineer **certified**; only certified values become an invoice, a receivable and an e-invoice, issued once per certificate from the certified figures, while the gap stays a tracked under-certification that the next claim's cumulative carries forward. Deductions the client takes are recorded as the client states them and compared with the contract, never assumed. Status names, invoice timing and codes the owner or the project already uses win over these defaults; integer money, cumulative figures, one invoice per certificate and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few client contracts, claims prepared in the app, invoices issued by accounts |
| Standard | Engineer certification differences, deductions, e-invoices, receivable aging per certificate |
| Advanced | Government clients, price-escalation certificates, multi-currency portions, final account and disputes |

## Rules

### Minimum — always, never cut

- Same tables as the payable side (`ProgressClaims`, `ClaimLines`, `ClaimDeductions`) on a `WorkContracts` row with `Direction = 'Receivable'` (`domains/construction/projects-boq.md`); lines add `ClaimedCumQtyMilli` beside `CumQtyMilli` (certified), and the claim adds `ClaimedCumMinor`, `CertifiedAt date`, `EngineerRef`.
- Status: `Draft → Submitted → Certified → Invoiced`, plus `Returned`. Before `Certified` the certified quantities are empty; recording the certification is a guarded `UPDATE … WHERE "Status" = 'Submitted'`; any edit after `Certified` is `409 CLAIM_LOCKED`.
- This period = certified cumulative − previous **certified** cumulative, per item and per deduction; claimed figures never reach the ledger.
- One invoice per certificate: unique `(TenantId, ClaimId)` on the invoice link and the posting source key `('ProgressClaim', ClaimId, 'Invoice')`; a second issue returns the existing invoice.
- Amounts `bigint` piasters, quantities milli-units; every read and write filters `TenantId`; a client portal user reads only his own contracts' certificates.

### Standard — adds

- Under-certification `= ClaimedCumMinor − GrossCumMinor` is shown per certificate and per item; it is not revenue, not a receivable, and not written off: the next claim starts from our measured cumulative again.
- Client deductions are `ClaimDeductions` rows with the amount the certificate states: `Retention` (asset `RetentionReceivable`, `domains/construction/retention-bonds.md`), `AdvanceRecovery` (reduces the `ClientAdvances` liability), `Penalty` (delay penalty, a cost or a disputed item), `Statutory` (withholding, stamp tax, social-insurance holdback). Each is compared with the contract's expected value; a difference above one pound is flagged for follow-up, never auto-corrected.
- Withholding the client takes is a tax credit (`WhtReceivable`) cleared only by the client's withholding certificate; social-insurance holdbacks stay receivable until the clearance certificate (براءة ذمة) is presented. The kinds and rates are dated rows confirmed with the owner's accountant (`domains/accounting/withholding-tax-egypt.md`).
- The tax invoice is issued from the certified gross this period with the VAT rate row in force on the certification date; the rate for contracting works is a dated row the accountant confirms (never assumed to equal the general VAT rate). Number from `NextNumber`, e-invoice submission through the outbox (`domains/accounting/e-invoice-egypt.md`).
- Posting: debit Receivables (net), `RetentionReceivable`, `ClientAdvances`, `WhtReceivable` and penalty accounts; credit contract revenue or billings (gross) and VAT payable. Whether billings are revenue now or adjusted by percentage of completion is the accountant's policy (`domains/construction/project-costing-budget-actual.md`).
- The certificate's due date = `CertifiedAt` + the contract's payment days; aging and partial payments follow `domains/accounting/accounts-receivable.md`.

### Advanced — adds

- Price escalation (فروق اسعار) certificates for contracts that allow them are separate lines computed from dated index rows and the contract formula; the formula and indices are confirmed with the owner's lawyer and accountant.
- The final account flags `IsFinal`, settles every open variation and under-certification as agreed or disputed, and is the trigger for the final retention release.

## Edge cases

| Case | Expected behaviour |
|---|---|
| We claim 640 م3 cumulative, engineer certifies 600 at 850.00 | Gross cumulative 510,000.00; under-certification 34,000.00 shown; invoice only on the certified increase |
| Next month we claim 700 and the engineer certifies 690 | This period 90 م3 = 76,500.00 certified; the open gap is now 10 م3 (8,500.00), not the earlier 40 |
| Engineer re-measures an item below last month's certified cumulative | This period's gross is negative: a credit note against the earlier invoice (`domains/accounting/credit-notes.md`), never a negative invoice |
| Client's certificate deducts 1.5% withholding where our dated row (illustrative, confirmed by the accountant) says 1% | Recorded as the client states; the 0.5% difference is flagged; the WHT credit waits for the client's form |
| Client pays 1,200,000.00 of a 1,350,000.00 net certificate | Partial allocation; 150,000.00 stays open and ages from the certificate due date |
| "Issue invoice" clicked twice or the job retried | Unique `(TenantId, ClaimId)`: the existing invoice is returned; one e-invoice submission |
| E-invoice rejected by the tax authority | The certificate stays `Invoiced`; the document is corrected and resubmitted per the e-invoice flow; quantities are not reopened |
| Certification recorded for March after March is closed | The entry is dated in the first open period per `domains/accounting/period-close.md`; the certificate keeps `CertifiedAt` in March |
| Client portal user requests another client's certificate id | Scoped query finds nothing: `404 CLAIM_NOT_FOUND` |
| Certified quantity entered as `"12.3456"` or negative | `400 VALIDATION_FAILED` at the edge |
| Data at 100×: 2,000 certificates, 8,000 lines each, aging by project | Aging reads invoices and allocations by `(TenantId, DueDate)`; lines are never summed for aging |
| Twice / parallel: two accountants record the engineer's certification | Guarded `UPDATE … WHERE "Status" = 'Submitted'`: one wins, the other gets `409 CLAIM_LOCKED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordCertification(TenantId: string, ClaimId: string, Input: { CertifiedAt: string; EngineerRef: string; Lines: { ItemKey: string; CumQtyMilli: bigint }[] }) {
  return db.transaction(async (Tx) => {
    const [Claim] = await Tx.update(ProgressClaims)
      .set({ Status: "Certified", CertifiedAt: Input.CertifiedAt, EngineerRef: Input.EngineerRef, Version: sql`${ProgressClaims.Version} + 1` })
      .where(and(eq(ProgressClaims.TenantId, TenantId), eq(ProgressClaims.Id, ClaimId), eq(ProgressClaims.Status, "Submitted")))
      .returning({ Id: ProgressClaims.Id, WorkContractId: ProgressClaims.WorkContractId })
    if (!Claim) throw await ClaimMissingOrLocked(Tx, TenantId, ClaimId)
    const Values = sql.join(Input.Lines.map((L) => sql`(${L.ItemKey}::uuid, ${L.CumQtyMilli}::bigint)`), sql`, `)
    const Updated = await Tx.execute<{ ItemKey: string }>(sql`
      UPDATE "ClaimLines" AS L SET "CumQtyMilli" = V."Qty", "CumAmountMinor" = round(V."Qty"::numeric * L."RateMinor" / 1000)::bigint
      FROM (VALUES ${Values}) AS V("ItemKey", "Qty")
      WHERE L."TenantId" = ${TenantId} AND L."ClaimId" = ${ClaimId} AND L."ItemKey" = V."ItemKey"
      RETURNING L."ItemKey"`)
    if (Updated.rows.length !== Input.Lines.length) throw new AppError("VALIDATION_FAILED", 400, { Field: "Lines.ItemKey" })
    await AssertWithinBoq(Tx, TenantId, Claim.WorkContractId, ClaimId)
    await RecomputeCumulativeTotals(Tx, TenantId, ClaimId)
    await Enqueue(Tx, TenantId, "IssueCertificateInvoice", { ClaimId })
    return Claim
  })
}
```

`Input.Lines` is validated at the edge (1 to 10,000 lines, unique `ItemKey`, quantities 0 to 10^12). `AssertWithinBoq` also refuses with `400 VALIDATION_FAILED` any line of the claim left without a certified quantity. `RecomputeCumulativeTotals` sums the lines and rebuilds cumulative deductions from the client's figures in one statement each; the invoice job checks the unique link first, so a retry issues nothing new. On a `postgres-js` driver `Tx.execute` returns the rows array directly instead of `.rows`.

## Verify

- [ ] `[M]` Claimed figures never appear in receivables, revenue or the e-invoice.
- [ ] `[M]` Two issues of the same certificate produce one invoice and one e-invoice submission.
- [ ] `[S]` A downward re-measure creates a credit note equal to the negative period amount.
- [ ] `[S]` Retention, advance and withholding balances per contract equal the sum of certified deductions minus releases.
- [ ] `[A]` The final account lists every open variation and under-certification before it can be certified.

## Pitfalls

- **Invoicing what we claimed** → VAT and revenue on amounts the engineer refused → certified only.
- **Netting deductions into one "paid" figure** → retention and tax credits disappear from the books → one row per deduction kind.
- **Treating the client's lower payment as a discount** → receivable written off silently → partial allocation, balance stays open.

## Related

`domains/construction/subcontractor-progress-claims.md` · `domains/construction/projects-boq.md` · `domains/construction/retention-bonds.md` · `domains/accounting/e-invoice-egypt.md` · `domains/accounting/accounts-receivable.md` · `domains/accounting/credit-notes.md` · `domains/accounting/withholding-tax-egypt.md`