# Motor claims and surveys (insurer side)

- **Situation:** a car accident claim on a comprehensive policy (شامل): booking the surveyor (المعاين), the survey report with photos and damaged parts, parts depreciation (نسبة الاستهلاك), deductible (التحمل), agency repair vs approved workshop vs cash settlement, supplementary damage found during repair, underinsurance, total loss (هلاك كلي) and salvage, theft claims, police report (المحضر).
- **Skip when:** the workshop's side of the same repair (`domains/automotive/insurance-repair-claims.md`); compulsory third-party bodily-injury claims handled by a pool or another body; the generic claim lifecycle and reserves are `domains/insurance/claims-workflow.md`.
- **Decision:** a motor claim's payable amount is built only from surveyor lines (parts, labour, paint) approved line by line against the policy version in force at the loss, then, in this stated order: parts depreciation from a dated scale by part class and vehicle age, underinsurance (average) when the wording has it and the sum insured is below market value, the deductible, and unpaid premium; total loss replaces the repair path when the repair estimate reaches the wording's threshold share of market value. Surveys are numbered versions (initial, supplementary) frozen on submit, so new damage adds lines and never edits approved ones. Depreciation scales, thresholds, deductibles, agency-repair age and the calculation order are the wording's and the owner's (confirm each); every step is stored, integer piasters, and the tenant filter is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | In-house surveyors, paper reports typed in, one deductible rule |
| Standard | Survey app with photos, depreciation scale, supplementary surveys, approved workshop network, total loss and salvage |
| Advanced | External surveyor firms paid per survey, parts price benchmarks, photo-based fraud checks at volume |

## Rules

### Minimum — always, never cut

- `Surveys(TenantId, ClaimId, SurveyNo, Kind ('Initial','Supplementary','Reinspection'), SurveyorId, Status ('Draft','Submitted','Approved','Rejected'), SubmittedAt)` and `SurveyLines(SurveyId, Kind ('Part','Labour','Paint'), PartCode, PartClass, Quantity, EstimatedMinor, ApprovedMinor, DepreciationBps)`; a submitted survey is read-only → `409 SURVEY_SUBMITTED`.
- Only the assigned surveyor writes a survey; another surveyor's, an unassigned or another tenant's claim → `404`.
- Settlement steps, each stored on `MotorSettlements` so the letter to the client shows them: (1) parts after depreciation `Approved − floor(Approved × DepreciationBps / 10000)`, labour and paint at approved value; (2) average: `Assessed × SumInsured / MarketValue` (floor) when the wording has the clause and `SumInsured < MarketValue`; (3) minus the version's deductible, never below zero; (4) minus unpaid premium (`domains/insurance/premium-installments.md`).
- Depreciation comes from `DepreciationScale(ProductCode, PartClass, MinAgeYears, MaxAgeYears, Bps, ValidFrom)`; vehicle age is `loss year − model year` unless the wording defines it differently; the scale in force on the loss date applies. Glass, tyres, batteries and agency-age vehicles follow their own rows. No row → `409 DEPRECIATION_SCALE_MISSING`.
- Market value at the loss date is a recorded figure with its source (price guide, dealer quote, surveyor), never the sum insured copied.
- Required documents per peril are preconditions on approval: theft and third-party need the police report, every claim needs the driving and vehicle licences valid on the loss date → else `409 PRECONDITION_FAILED { Missing }`.

### Standard — adds

- Repair route per the wording: agency repair when the vehicle is younger than the wording's years (labour at agency rates), else the approved workshop network, or cash settlement at the owner's labour rates; the route is stored on the claim.
- Supplementary damage found after stripping the car: a new `Supplementary` survey with only the new lines; approved lines of earlier surveys never change; the settlement is recomputed over all approved lines.
- Total loss: when the repair estimate before depreciation is at or above `ThresholdBps` of market value (wording value), payable = `min(SumInsured, MarketValue) − deductible − unpaid premium`, minus the salvage value if the insured keeps the wreck; otherwise the wreck and licence plates pass to the insurer and the salvage sale is a `Recovery` movement (`domains/insurance/claims-workflow.md`).
- Theft: payment waits for the wording's search period and the police's final report; the date of each is stored.
- Replaced parts the insurer wants back are listed on the workshop approval; their return is a checklist item before payment.
- Photos: 4–60 images per survey, each at most 10 MB, stored privately (`backend/files/uploads.md`); EXIF time and position are kept as fraud signals (photo taken before the loss time → flag), never trusted as proof.

### Advanced — adds

- Parts prices checked against a benchmark list per make; lines above it by the owner's margin are flagged for review.
- Image similarity across claims to catch the same damage photos reused.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Parts 10,000.00 at 3,000 bps depreciation, labour 2,000.00, paint 1,500.00, deductible 1,000.00 | Parts 7,000.00; assessed 10,500.00; payable 9,500.00 |
| Same, sum insured 400,000.00, market value 500,000.00, average clause in the wording | 10,500.00 × 400,000 / 500,000 = 8,400.00; minus deductible = 7,400.00 |
| Market value 500,000.00, threshold 7,500 bps, estimate 375,000.00 | Total loss (`>=`); 374,999.99 stays a repair |
| Total loss, sum insured 400,000.00, market value 500,000.00, deductible 1,000.00, insured keeps the wreck valued 60,000.00 | 400,000.00 − 1,000.00 − 60,000.00 = 339,000.00; the wreck stays with the insured |
| Workshop finds a broken radiator support after approval | New `Supplementary` survey; survey 1's approved lines unchanged; settlement recomputed |
| Theft claim without a police report | `409 PRECONDITION_FAILED { Missing: ["PoliceReport"] }` on approval |
| Photo EXIF time two days before `LossAt` | `ClaimFlags` row; the claim goes to review; not rejected automatically |
| Surveyor edits a submitted survey | `409 SURVEY_SUBMITTED` |
| Surveyor opens a claim assigned to another surveyor or tenant | `404 CLAIM_NOT_FOUND` |
| 61 photos, or one 30 MB photo | `400 VALIDATION_FAILED` with the field; nothing stored |
| Data at 100×: 3,000 surveys a day, 40 photos each | Photos uploaded straight to storage with signed URLs; thumbnails by a job; surveyor's list by index `(TenantId, SurveyorId, Status)`; settlement computed from lines of one claim only |
| Twice / parallel: two managers approve the same survey | Guarded `Submitted → Approved`: the second matches no row, finds it `Approved` and answers `200` with no second history row or settlement (`backend/workflows/state-machines.md`) |
| Twice / parallel: settlement recomputed while a supplementary survey is approved | Both lock the claim row; the settlement read after the approval includes the new lines |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TLine = { Kind: "Part" | "Labour" | "Paint"; ApprovedMinor: bigint; DepreciationBps: number }
type TTerms = { SumInsuredMinor: bigint; MarketValueMinor: bigint; HasAverageClause: boolean; DeductibleMinor: bigint; UnpaidPremiumMinor: bigint; TotalLossBps: number; SalvageKeptMinor: bigint }

export function MotorSettlement(Lines: TLine[], EstimateMinor: bigint, T: TTerms) {
  if (T.MarketValueMinor <= 0n) throw new AppError("MARKET_VALUE_MISSING", 409)
  if (EstimateMinor * 10_000n >= T.MarketValueMinor * BigInt(T.TotalLossBps)) {
    const Base = T.SumInsuredMinor < T.MarketValueMinor ? T.SumInsuredMinor : T.MarketValueMinor
    const Payable = Base - T.DeductibleMinor - T.UnpaidPremiumMinor - T.SalvageKeptMinor
    return { TotalLoss: true, Steps: { Base }, PayableMinor: Payable > 0n ? Payable : 0n }
  }
  const Depreciated = Lines.reduce((S, L) => S + (L.Kind === "Part" ? L.ApprovedMinor - (L.ApprovedMinor * BigInt(L.DepreciationBps)) / 10_000n : L.ApprovedMinor), 0n)
  const Averaged = T.HasAverageClause && T.SumInsuredMinor < T.MarketValueMinor ? (Depreciated * T.SumInsuredMinor) / T.MarketValueMinor : Depreciated
  const AfterDeductible = Averaged > T.DeductibleMinor ? Averaged - T.DeductibleMinor : 0n
  const Payable = AfterDeductible - T.UnpaidPremiumMinor
  return { TotalLoss: false, Steps: { Depreciated, Averaged, AfterDeductible }, PayableMinor: Payable > 0n ? Payable : 0n }
}

export async function SubmitSurvey(TenantId: string, SurveyorId: string, SurveyId: string) {
  const Rows = await Db.update(Surveys).set({ Status: "Submitted", SubmittedAt: sql`now()` })
    .where(and(eq(Surveys.TenantId, TenantId), eq(Surveys.Id, SurveyId), eq(Surveys.SurveyorId, SurveyorId), eq(Surveys.Status, "Draft")))
    .returning({ Id: Surveys.Id })
  if (Rows.length) return
  const [Cur] = await Db.select({ Status: Surveys.Status }).from(Surveys)
    .where(and(eq(Surveys.TenantId, TenantId), eq(Surveys.Id, SurveyId), eq(Surveys.SurveyorId, SurveyorId)))
  if (!Cur) throw new AppError("SURVEY_NOT_FOUND", 404)
  if (Cur.Status !== "Submitted") throw new AppError("SURVEY_SUBMITTED", 409, { Current: Cur.Status })
}
```

`SalvageKeptMinor` is zero when the wreck passes to the insurer (its sale is a later `Recovery`). The unpaid premium deducted here comes off the claim payment as its own voucher line; any amount beyond the payable stays owed on the policy. `MotorSettlement` is pure: the caller loads approved lines, the version's deductible, the dated scale and the market value under the claim row lock, stores `Steps` with the settlement, and raises the reserve before paying.

Other stacks: the same pure calculation with integer types; the order of steps is a reviewed constant, not a setting.

## Verify

- [ ] `[M]` The worked examples (9,500.00 and 7,400.00) come out exactly.
- [ ] `[M]` A submitted survey cannot be edited; a surveyor cannot read another surveyor's claim.
- [ ] `[S]` The total-loss boundary at exactly the threshold chooses total loss; one piaster below chooses repair.
- [ ] `[S]` A supplementary survey leaves earlier approved lines unchanged.
- [ ] `[A]` Reused photos across two claims are flagged.

## Pitfalls

- **Depreciation on labour or paint** → underpaying the client against the wording → parts only, per the scale.
- **Deductible before average** → a different payable than the wording → the stated order.
- **Total loss judged on the depreciated estimate** → repairs approved on cars that should be written off → gross estimate against market value.
- **Editing approved lines when new damage appears** → no trace of what was approved when → supplementary survey.

## Related

`domains/insurance/claims-workflow.md` · `domains/automotive/insurance-repair-claims.md` · `domains/insurance/premium-installments.md` · `domains/automotive/vehicle-history.md` · `backend/files/uploads.md` · `backend/workflows/state-machines.md`
