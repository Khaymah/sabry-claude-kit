# Performance reviews

- **Situation:** yearly or half-yearly appraisals (تقييم الاداء), self review then manager review, goals and KPIs with weights, peer or 360 feedback, calibration meetings, releasing results to employees, ratings driving raises or bonuses, a manager who changed mid-cycle, "التقييم اتعدل بعد ما الموظف شافه", "مين يشوف تقييم مين".
- **Skip when:** reviews are free-text notes with no cycle, ratings or effect on pay; probation confirmation alone (`domains/hr/contracts-probation.md`).
- **Decision:** a review cycle snapshots, at launch, its participants and each one's reviewer from the org chart as of the cycle's cut-off date, and copies the form version into each review; a review moves `SelfReview → ManagerReview → Calibration → Released → Acknowledged` by guarded updates with a `Version` for edits, ratings are integers on the form's scale with weights in basis points, and every change after manager submission (calibration) is a recorded `RatingChanges` row with a reason; results reach pay only as proposals that create `CompensationChanges` or incentive awards through their own approvals, never by editing salary. Who sees what (employee after release, managers for their reports, peers anonymised above a minimum count) is enforced in the query. Stage names, scales and thresholds are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Yearly manager review with a rating and comments, released to the employee |
| Standard | Self review, goals with weights, calibration with an audit of changes, merit proposals, deadlines and reminders |
| Advanced | Peer and 360 feedback with anonymity, continuous check-ins, rating distribution guidance, several cycles per year |

## Rules

### Minimum — always, never cut

- `ReviewCycles (TenantId, Name, CutoffDate, FormVersionId, Status)`; launch creates `Reviews (TenantId, CycleId, EmploymentId, ReviewerEmploymentId, FormVersionId, Stage, Version)` unique `(TenantId, CycleId, EmploymentId)`, from employments active on the cut-off date and the manager resolved as of that date (`domains/hr/org-chart-positions.md`).
- Ratings are integers within the form's scale (for example 1–5), validated at the edge; goal weights are basis points that sum to 10,000; the overall score is computed by the server with one stated rounding rule, never sent by the client.
- Stage moves are conditional updates (`WHERE "Stage" = $from AND "Version" = $v`); no row → `409 REVIEW_STAGE_CONFLICT` (default code) with the current stage.
- The employee writes only the self-review section in `SelfReview`; the reviewer writes only the manager section in `ManagerReview`; nobody reviews themselves (a manager's own review goes to their manager).
- Visibility in the `WHERE`: the employee sees their review only from `Released`; the reviewer and their management chain see reviews of their reports; HR by scope; another tenant's, another team's or an unreleased review id → `404`.
- Comments ≤ 5,000 chars per field, at most 20 goals per review; ratings and comments are personal data, never in analytics events or logs.

### Standard — adds

- Calibration: changes to a submitted rating are `RatingChanges (ReviewId, Field, Old, New, ChangedBy, Reason)` rows; the employee sees only the final released rating.
- A manager change during the cycle re-routes reviews still in `SelfReview` or `ManagerReview` to the new manager by an HR action, recorded; the old manager can be asked for input as a contributor, read-only on the result.
- Employees hired after the cut-off are excluded; leavers before release are closed as `Cancelled`; long leave is a policy (exclude or prorate goals).
- Deadlines per stage in Africa/Cairo with reminders and escalation (`backend/workflows/reminders-escalations.md`); a missed deadline never auto-submits a rating.
- Released results are immutable; an error found later is a correction with a reason that creates version n+1, the employee is notified.
- Merit proposals: an approved rating can feed a `CompensationChanges` request (`domains/hr/salary-structures-grades.md`) or an incentive award (`domains/hr/bonuses-commissions.md`) using a dated matrix (rating × compa-ratio → increase bps); each follows its own approval.

### Advanced — adds

- Peer feedback: requests to peers chosen by the employee and approved by the manager; responses are shown aggregated and anonymised only when at least 3 responses exist (owner's threshold), otherwise withheld from the employee; raw responses visible to HR only.
- Rating distribution guidance per department shown during calibration, never enforced silently by changing ratings.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Employee hired one day after the cut-off date | Not in the cycle; the next cycle includes them |
| Manager leaves mid-cycle with 8 reviews in `ManagerReview` | HR re-routes them to the new manager; old drafts kept as contributor input; nothing auto-submitted |
| Calibration lowers a rating from 4 to 3 | `RatingChanges` row with the reason; the employee sees 3 after release |
| Goal weights 5,000 + 3,000 + 1,500 | `400 VALIDATION_FAILED`: weights must sum to 10,000 |
| Rating `6` on a 1–5 scale, or `3.5` | `400 VALIDATION_FAILED` |
| Employee opens their review before release | `404` (not `403`, so its existence is not confirmed) |
| Manager opens the review of an employee in another department, or another tenant | `404` |
| Two peer responses and a threshold of 3 | Peer section withheld from the employee; HR sees the raw responses |
| Released review needs a correction | Version n+1 with reason; employee notified; the old version kept for HR |
| Data at 100×: 20,000 employees in one cycle | Launch inserts reviews with one `INSERT … SELECT` from employments and resolved managers; inboxes read by index `(TenantId, ReviewerEmploymentId, Stage)` keyset-paginated; dashboards from one `GROUP BY Stage` |
| Twice / parallel: manager saves the review in two tabs | Second save with the old `Version` → `409 REVIEW_STAGE_CONFLICT`; no silent overwrite |
| Twice / parallel: "launch cycle" clicked twice | Conditional `Status = 'Draft'` update plus unique `(TenantId, CycleId, EmploymentId)`: one set of reviews |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function OverallScore(Goals: { WeightBps: bigint; Rating: bigint }[], ScaleMax: bigint) {
  const Total = Goals.reduce((S, G) => S + G.WeightBps, 0n)
  if (Total !== 10_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Goals", Code: "weights_sum", Params: { Expected: 10_000 } }])
  if (Goals.some((G) => G.Rating < 1n || G.Rating > ScaleMax)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Goals", Code: "rating_range", Params: { Min: 1, Max: Number(ScaleMax) } }])
  const Scaled = Goals.reduce((S, G) => S + G.Rating * G.WeightBps, 0n)
  return (Scaled + 50n) / 100n
}

export async function SubmitManagerReview(Ctx: TCtx, ReviewId: string, Version: number) {
  const [Review] = await db.update(Reviews).set({ Stage: "Calibration", Version: sql`${Reviews.Version} + 1`, SubmittedAt: sql`now()` })
    .where(and(eq(Reviews.Id, ReviewId), eq(Reviews.TenantId, Ctx.TenantId), eq(Reviews.ReviewerEmploymentId, Ctx.EmploymentId),
      eq(Reviews.Stage, "ManagerReview"), eq(Reviews.Version, Version)))
    .returning()
  if (Review) return Review
  const [Seen] = await db.select({ Stage: Reviews.Stage }).from(Reviews)
    .where(and(eq(Reviews.Id, ReviewId), eq(Reviews.TenantId, Ctx.TenantId), eq(Reviews.ReviewerEmploymentId, Ctx.EmploymentId)))
  if (!Seen) throw new AppError("NOT_FOUND", 404)
  throw new AppError("REVIEW_STAGE_CONFLICT", 409, { Current: Seen.Stage })
}
```

`OverallScore` returns the score in hundredths of a rating point, rounded half-up once: weights 5,000 / 3,000 / 2,000 with ratings 4 / 3 / 4 give 37,000 → `370n` = 3.70. The reviewer check is inside the `WHERE`, so another manager's attempt finds nothing and gets `404`.

## Verify

- [ ] `[M]` An employee request for their own unreleased review returns `404`; after release `200`.
- [ ] `[M]` A manager cannot read or write reviews outside their reports (auth-matrix test).
- [ ] `[S]` Every rating change after submission has a `RatingChanges` row with a reason.
- [ ] `[S]` A rating feeds pay only through an approved compensation change; no code path updates salary from reviews.
- [ ] `[A]` Peer feedback with fewer responses than the threshold is never shown to the employee.

## Pitfalls

- **Reviewer looked up live from the current manager** → reviews jump between managers during a reorganisation → snapshot at launch, explicit re-route.
- **Ratings edited in calibration without a trail** → disputes with no evidence → `RatingChanges` rows.
- **Raises applied directly from ratings** → salary changes with no approval → merit proposals into `CompensationChanges`.

## Related

`domains/hr/org-chart-positions.md` · `domains/hr/salary-structures-grades.md` · `domains/hr/bonuses-commissions.md` · `backend/workflows/reminders-escalations.md` · `backend/workflows/approvals.md` · `quality/testability/auth-matrix-tests.md`
