# Variation orders

- **Situation:** changes to a construction contract after signing (اوامر تغيير / اعمال اضافية / اعمال ملغاة): the engineer's instruction, added or omitted quantities, new items with new agreed rates, dayworks, time extension, back-to-back variations to subcontractors; "الشغل اتعمل والامر التغييري لسه متعتمدش", "الكمية زادت عن المقايسة".
- **Skip when:** the contract is cost-plus with no BOQ, or changes are only tracked as notes and never priced, certified or added to the contract value.
- **Decision:** a variation is a numbered document of signed quantity deltas per BOQ item (existing or new) priced from a rate snapshotted on each line; it is immutable once approved, its value is the sum of its lines, and only incorporation into a new BOQ version (one transaction under the work contract lock) makes its quantities certifiable, re-checking that no item falls below what is already certified. Rate rules, approval levels, thresholds and codes the owner or contract states win over these defaults; integer money and quantities, immutability after approval and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A variation register with values and approval references |
| Standard | Priced lines against the BOQ, approval chain, incorporation into BOQ versions, time extensions |
| Advanced | Back-to-back subcontract variations, cumulative limits needing legal sign-off, claims for unapproved work |

## Rules

### Minimum — always, never cut

- `Variations (TenantId, WorkContractId, Number, Source, Title, Status, ValueMinor, TimeExtensionDays, BaseBoqVersionId, ApprovalRef, ApprovedAt, Version)`, unique `(TenantId, WorkContractId, Number)`; `Source` in `EngineerInstruction`, `ClientRequest`, `DesignChange`, `SiteCondition`.
- `VariationLines (TenantId, VariationId, ItemKey, Code, Description, UnitCode, DeltaQtyMilli, RateMinor, RateBasis, AmountMinor)`; `DeltaQtyMilli` is signed (omission negative, never zero); `RateBasis` in `BoqRate`, `NewRate`, `Daywork`.
- Line amount = sign × `(|DeltaQtyMilli| × RateMinor + 500) ÷ 1000`, so an addition and the same omission cancel exactly; `ValueMinor` = sum of lines, stored and checked when the variation leaves `Draft`.
- Status: `Draft → Submitted → Approved → Incorporated`, or `Rejected` / `Withdrawn`. Moves are guarded `UPDATE … WHERE "Status" = <expected>`; any edit after `Submitted` is `409 VARIATION_LOCKED` (send it back to `Draft` first); after `Approved` it is final, and a change is a new variation.
- Quantities and money are integers (`domains/construction/projects-boq.md`, `backend/data/money.md`); every read and write filters `TenantId`.

### Standard — adds

- Lines on existing items default to the rate of the current BOQ version, snapshotted on the line; a different rate needs `RateBasis = 'NewRate'` and an attached rate analysis. New items get a new `ItemKey` and a code that is unique in the next version.
- Approval: for a `Receivable` contract it records the client's or engineer's signed approval reference and date; for a `Payable` contract it runs the internal chain (`backend/workflows/approvals.md`), never approved by its author.
- Incorporation: lock the work contract, create the revised BOQ version, apply each line's delta to its `ItemKey` (or insert the new item), then check every touched item: new quantity ≥ certified cumulative, else `409 BOQ_QTY_BELOW_CERTIFIED`, and nothing is written. Freeze the version and set `Incorporated` in the same transaction (`domains/construction/projects-boq.md`).
- Instructed but unapproved work is tracked as exposure (`Submitted` value) in project costing; it is never certified: a claim line on an item that exists only in an unincorporated variation is `409 VARIATION_NOT_APPROVED`.
- `TimeExtensionDays` adds to the contract completion date as a dated row; delay penalties are computed from the extended date (`domains/construction/progress-invoices-certificates.md`).
- Cumulative approved variations as a share of the original contract value are shown on every variation; passing the owner's threshold requires the higher approval role, else `409 VARIATION_LIMIT_EXCEEDED`. Limits set by public-procurement law are dated rows confirmed with the owner's lawyer.

### Advanced — adds

- Back-to-back: a client variation can spawn linked subcontract variations (`ParentVariationId`); their values are agreed separately and the margin is reported.
- Unapproved work that the client refuses becomes a claim record with evidence (daily reports, instructions) for the final account (`domains/construction/site-daily-reports.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Add 120 م3 at the BOQ rate 850.00, omit 50 م2 of plaster at 85.00 | Lines +102,000.00 and −4,250.00; variation value 97,750.00 |
| Omission of 0.335 م3 at 10.00, later re-added | −3.35 and +3.35: net zero, no rounding residue |
| Engineer approves at a rate other than the one on the line | The line is changed before approval (`Submitted` → `Draft` → edit → resubmit); an approved line is never edited: `409 VARIATION_LOCKED` |
| Subcontractor claims a new item whose variation is still `Submitted` | `409 VARIATION_NOT_APPROVED`; the work shows as exposure in costing |
| Omission of 300 م3 where 950 of 1,000 are already certified | Incorporation fails with `409 BOQ_QTY_BELOW_CERTIFIED`; nothing is written |
| Variation priced on BOQ version 3, version 4 incorporated meanwhile | Deltas apply to the current version by `ItemKey`; the below-certified check runs again on version 4 values |
| Cumulative variations reach 27% with a 25% threshold | `409 VARIATION_LIMIT_EXCEEDED` unless approved by the higher role |
| Time extension of 30 days on a completion date of 2026-12-31 | New completion 2027-01-30 (calendar days unless the contract says working days) |
| A `DeltaQtyMilli` of 0, more than 3 decimals, or 5,000 lines | `400 VALIDATION_FAILED` (at most 1,000 lines per variation) |
| User of another tenant opens a variation id | `404 VARIATION_NOT_FOUND` |
| Data at 100×: 1,500 variations on a project | Register index `(TenantId, WorkContractId, Status)`; exposure and approved totals by one grouped `SUM` |
| Twice / parallel: two variations incorporated at the same moment | Both lock the work contract; the second builds on the version the first created; each gets its own version number |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function VariationLineAmount(DeltaQtyMilli: bigint, RateMinor: bigint) {
  if (DeltaQtyMilli === 0n || RateMinor < 0n) throw new AppError("VALIDATION_FAILED", 400)
  const Abs = DeltaQtyMilli < 0n ? -DeltaQtyMilli : DeltaQtyMilli
  const Amount = (Abs * RateMinor + 500n) / 1000n
  return DeltaQtyMilli < 0n ? -Amount : Amount
}

export async function IncorporateVariation(TenantId: string, VariationId: string) {
  return db.transaction(async (Tx) => {
    const [Variation] = await Tx.update(Variations).set({ Status: "Incorporated", Version: sql`${Variations.Version} + 1` })
      .where(and(eq(Variations.TenantId, TenantId), eq(Variations.Id, VariationId), eq(Variations.Status, "Approved")))
      .returning({ Id: Variations.Id, WorkContractId: Variations.WorkContractId })
    if (!Variation) throw new AppError("VARIATION_LOCKED", 409)
    const VersionId = await CreateRevisedVersion(Tx, TenantId, Variation.WorkContractId, VariationId)
    await ApplyVariationLines(Tx, TenantId, VersionId, VariationId)
    const Short = await Tx.execute<{ ItemKey: string }>(sql`
      SELECT I."ItemKey" FROM "BoqItems" I
      JOIN "CertifiedCumulative" C ON C."TenantId" = I."TenantId" AND C."WorkContractId" = ${Variation.WorkContractId} AND C."ItemKey" = I."ItemKey"
      WHERE I."TenantId" = ${TenantId} AND I."BoqVersionId" = ${VersionId} AND I."QtyMilli" < C."CumQtyMilli"`)
    if (Short.rows.length) throw new AppError("BOQ_QTY_BELOW_CERTIFIED", 409, { ItemKeys: Short.rows.map((R) => R.ItemKey) })
    await FreezeVersion(Tx, TenantId, Variation.WorkContractId, VersionId)
    return { VersionId }
  })
}
```

`CreateRevisedVersion` and `FreezeVersion` are the BOQ functions (`domains/construction/projects-boq.md`); the first locks the work contract row, so incorporations serialise. `CertifiedCumulative` is a view of the latest approved certificate's lines per contract. `ApplyVariationLines` is one `UPDATE … FROM` for existing items plus one `INSERT` for new ones. A thrown error rolls the whole transaction back, including the status change.

## Verify

- [ ] `[M]` An approved variation's lines cannot be updated; its value equals the sum of its lines.
- [ ] `[M]` +X then −X of the same item nets to exactly zero.
- [ ] `[S]` Incorporating an omission below the certified quantity fails and leaves the BOQ unchanged.
- [ ] `[S]` A claim on an item of an unincorporated variation is refused.
- [ ] `[A]` Linked subcontract variations show the margin against the client variation.

## Pitfalls

- **Adding variation value to the contract total without a BOQ version** → certificates cannot find the new items → incorporate into a version.
- **Rate read from today's BOQ at certification** → added work priced at a later rate → rate snapshot on the line.
- **Certifying instructed work before approval** → paid work the client never accepts → exposure only.

## Related

`domains/construction/projects-boq.md` · `domains/construction/subcontractor-progress-claims.md` · `domains/construction/progress-invoices-certificates.md` · `domains/construction/project-costing-budget-actual.md` · `backend/workflows/approvals.md` · `backend/data/concurrency.md`