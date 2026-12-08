# Job boards

- **Situation:** a Wuzzuf/Bayt-style site where companies post jobs and job seekers apply: paid job posts and packages, one application per job, the CV the employer sees, searching the CV database and paying to unlock a candidate's contact, candidates hiding from their current employer, fake jobs asking applicants to pay ("ادفع رسوم التدريب"), companies harvesting CVs, bots applying to 500 jobs, deleting a profile.
- **Skip when:** a company's own hiring pipeline for its own openings (`domains/hr/recruitment-pipeline.md`); freelance gigs paid through the platform (`domains/marketplace/freelance-escrow-milestones.md`).
- **Decision:** a candidate's personal data reaches an employer only through one of two recorded grants: an application (unique per `(TenantId, JobId, CandidateId)`, carrying a snapshot of the CV file the candidate chose) or a paid unlock from the CV database (unique per `(TenantId, EmployerId, CandidateId)` for 12 months, charged once by an atomic credit decrement in the same transaction), and never for a candidate who is not searchable or has blocked that employer. Job posts and unlocks are prepaid credits; employers are verified before they can post or search. Durations, limits, prices and codes are defaults when the project has none; the grants, the blocks and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Employers post, candidates apply with a CV, employer sees its applicants |
| Standard | Verified employers, job credits and expiry, CV snapshot, application status for candidates, CV database unlocks, blocks, scam-job moderation, apply limits |
| Advanced | Screening questions with knock-outs, featured jobs, watermarked CV downloads, matching alerts |

## Rules

### Minimum — always, never cut

- `Jobs(Id, TenantId, EmployerId, Status, Title, Description, Location, SalaryMinMinor, SalaryMaxMinor, ExpiresAt)`; public reads filter `"Status" = 'Live' AND "ExpiresAt" > now()`; text is rendered as text, bounded (title ≤ 150, description ≤ 10,000 chars) → else `400 VALIDATION_FAILED`.
- `Applications(Id, TenantId, JobId, EmployerId, CandidateId, CvFileId, Status)` unique `(TenantId, JobId, CandidateId)`; `CvFileId` is the CV version at apply time, so later edits never change what the employer received.
- An employer user reads applications only for its own jobs (`EmployerId` from the session in every `WHERE`, with `TenantId`); another employer's application or candidate id → `404`. Internal notes and stages are never shown to the candidate; the candidate sees `Submitted`, `Viewed`, `Shortlisted`, `NotSelected`.
- CV files are served through short-lived signed URLs after the access check (`backend/files/signed-urls-storage.md`), never a public bucket path; each download is logged with employer user and time.
- Employers are companies verified like vendors (commercial register, tax card, a company email or phone; `domains/marketplace/vendor-onboarding.md`) before a job goes live or the CV database opens.
- No field for religion; whether a job may state age or gender requirements, and which filters employers may use, is a legal setting confirmed with the owner's lawyer, and candidate photos are never used to infer either.

### Standard — adds

- Job posting consumes a `JobPost` credit by `UPDATE … SET "Remaining" = "Remaining" - 1 WHERE "Remaining" >= 1 RETURNING` in the publishing transaction (`domains/marketplace/classifieds.md` credit pattern); expiry after 30 days, renewal consumes a credit.
- CV database: candidates opt in (`Searchable`), can block named employers (`CandidateBlocks`); search returns anonymised cards (headline, experience years, city, skills); contact and CV only after an unlock: upsert into `CandidateUnlocks` unique `(TenantId, EmployerId, CandidateId)` that returns a row only when it is new or the previous unlock expired, and only then takes an `Unlock` credit; a repeat view within 12 months is free.
- Per-employer caps (unverified employers have no CV database at all): at most 50 unlocks and 200 CV downloads a day (lower in the first 30 days after verification), above that `429 LIMIT_REACHED`; spikes go to review (CV harvesting is the main abuse).
- Apply limits per candidate: 50 applications a Cairo day (`429 APPLY_LIMIT_REACHED`), and a captcha after bursts (`security/captcha-bot-defence.md`).
- Scam-job checks before publish and on report: requests for fees, deposits, training payments, national ID copies before an interview, external payment links, salaries far above the category band; new employers' first jobs are pre-moderated (`domains/marketplace/listing-moderation.md`); reported jobs with 3 distinct reporters hide pending review.
- Candidates see which employers unlocked or downloaded them; employers see only the candidate's chosen visibility.
- Retention (defaults; periods confirmed with the owner's lawyer): profiles inactive 24 months are anonymised and CV files deleted after notice; employers lose access to applications 12 months after the job closes (`backend/data/data-retention.md`, `security/privacy-law-egypt.md`); account deletion removes the profile and detaches CVs from applications (`backend/auth/account-deletion.md`).
- Salary inputs in integer minor units per month; `SalaryMinMinor ≤ SalaryMaxMinor`; "confidential" stored as null, never 0.

### Advanced — adds

- Screening questions with knock-out answers stored on the application; knocked-out applications are still kept and shown under a filter, never silently discarded.
- CV downloads watermarked with the employer's name and date, so leaked CVs are traceable.
- Job alerts matched in batches against saved searches, at most one digest a day per candidate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Candidate double-taps "apply" | Unique `(TenantId, JobId, CandidateId)`: one application; the second returns it |
| Candidate updates the CV after applying | The employer still receives the CV version stored on the application |
| Job with `ExpiresAt` one minute ago | Not listed; apply → `404 JOB_NOT_FOUND` |
| Employer unlocks the same candidate twice in a month, or two recruiters at once | One `CandidateUnlocks` row, one credit; the second returns the existing unlock |
| Unlock after 12 months | The expired row is renewed and one credit taken |
| Candidate blocked "Company X", Company X searches the CV database | The candidate never appears and an unlock by id → `404 CANDIDATE_NOT_FOUND` |
| Employer with no credits unlocks | `409 NO_CREDITS`; nothing recorded |
| Job text "رسوم تدريب 500 جنيه قبل الاستلام" | Blocked at pre-check for review; employer told which rule fired |
| Employer B requests an application of employer A's job | `404 APPLICATION_NOT_FOUND` |
| Data at 100×: 5M candidates, 300k live jobs, 2M applications a month | Applications read by `(TenantId, EmployerId, JobId, Status, Id)` keyset 50 per page; CV search through a search index with only searchable, non-blocked candidates; unlock check by primary key |
| Twice / parallel: 30 unlock requests for 30 candidates with 10 credits left | The credit decrement lets exactly 10 succeed; 20 get `409 NO_CREDITS` and leave no unlock row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function UnlockCandidate(Ctx: TCtx & { EmployerId: string }, CandidateId: string) {
  const { TenantId, EmployerId } = Ctx
  return db.transaction(async (Tx) => {
    const [C] = await Tx.select({ Id: CandidateProfiles.UserId }).from(CandidateProfiles)
      .where(and(eq(CandidateProfiles.TenantId, TenantId), eq(CandidateProfiles.UserId, CandidateId), eq(CandidateProfiles.Searchable, true),
        notExists(Tx.select({ X: sql`1` }).from(CandidateBlocks).where(and(eq(CandidateBlocks.TenantId, TenantId), eq(CandidateBlocks.CandidateId, CandidateId), eq(CandidateBlocks.EmployerId, EmployerId))))))
    if (!C) throw new AppError("CANDIDATE_NOT_FOUND", 404)
    const [Fresh] = await Tx.insert(CandidateUnlocks).values({ TenantId, EmployerId, CandidateId, ValidUntil: sql`now() + interval '12 months'` })
      .onConflictDoUpdate({
        target: [CandidateUnlocks.TenantId, CandidateUnlocks.EmployerId, CandidateUnlocks.CandidateId],
        set: { UnlockedAt: sql`now()`, ValidUntil: sql`now() + interval '12 months'` },
        setWhere: sql`${CandidateUnlocks.ValidUntil} <= now()`,
      }).returning({ ValidUntil: CandidateUnlocks.ValidUntil })
    if (!Fresh) return { Charged: false }
    const [Credit] = await Tx.update(EmployerCredits).set({ Remaining: sql`${EmployerCredits.Remaining} - 1` })
      .where(and(eq(EmployerCredits.TenantId, TenantId), eq(EmployerCredits.EmployerId, EmployerId), eq(EmployerCredits.Kind, "Unlock"), gte(EmployerCredits.Remaining, 1)))
      .returning({ Remaining: EmployerCredits.Remaining })
    if (!Credit) throw new AppError("NO_CREDITS", 409)
    return { Charged: true }
  })
}

export async function ApplyToJob(Ctx: TCtx, JobId: string) {
  const { TenantId, UserId } = Ctx
  const [Job] = await db.select({ EmployerId: Jobs.EmployerId }).from(Jobs)
    .where(and(eq(Jobs.TenantId, TenantId), eq(Jobs.Id, JobId), eq(Jobs.Status, "Live"), gt(Jobs.ExpiresAt, sql`now()`)))
  if (!Job) throw new AppError("JOB_NOT_FOUND", 404)
  const [P] = await db.select({ CvFileId: CandidateProfiles.CurrentCvFileId }).from(CandidateProfiles)
    .where(and(eq(CandidateProfiles.TenantId, TenantId), eq(CandidateProfiles.UserId, UserId)))
  if (!P?.CvFileId) throw new AppError("CV_REQUIRED", 409)
  const [App] = await db.insert(Applications).values({ TenantId, JobId, EmployerId: Job.EmployerId, CandidateId: UserId, CvFileId: P.CvFileId, Status: "Submitted" })
    .onConflictDoNothing({ target: [Applications.TenantId, Applications.JobId, Applications.CandidateId] }).returning()
  return App ?? (await db.select().from(Applications).where(and(eq(Applications.TenantId, TenantId), eq(Applications.JobId, JobId), eq(Applications.CandidateId, UserId))))[0]
}
```

The upsert returns a row only when the unlock is new or renewed, so a repeat view never charges; throwing on `NO_CREDITS` rolls the unlock back. The daily apply limit runs before `ApplyToJob` as a counter upsert like the reveal quota in `classifieds.md`.

Other stacks: the same unique grant rows and conditional credit decrement.

## Verify

- [ ] `[M]` An employer token reading an application of another employer's job gets 404.
- [ ] `[M]` The CV an employer downloads for an application is the version stored on it.
- [ ] `[S]` Ten parallel unlocks of one candidate by one employer take one credit.
- [ ] `[S]` A blocked employer never sees the candidate in search or by id.
- [ ] `[A]` Each downloaded CV carries the employer's watermark.

## Pitfalls

- **CV link stored as a public URL** → CVs indexed by search engines and shared freely → signed URLs after the access check.
- **Unlock charged per page view** → employers billed twice for the same candidate → unique unlock row with a validity period.
- **Any registered company searching the CV database** → fake employers harvest phone numbers → verification and daily caps.

## Related

`domains/hr/recruitment-pipeline.md` · `domains/marketplace/classifieds.md` · `domains/marketplace/vendor-onboarding.md` · `domains/marketplace/listing-moderation.md` · `backend/files/signed-urls-storage.md` · `backend/data/data-retention.md` · `security/privacy-law-egypt.md` · `security/captcha-bot-defence.md` · `backend/auth/account-deletion.md`
