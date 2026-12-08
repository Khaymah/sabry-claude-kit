# Admissions and applications

- **Situation:** new-student applications for next year (تقديم، قبول، طلبات الالتحاق), the KG1 age rule, the application fee and seat deposit (حجز مقعد), entrance assessment or interview, limited seats per grade, sibling priority, offers that expire, both parents applying for the same child, turning an accepted applicant into a student.
- **Skip when:** the school only types in students who already registered on paper; create students directly with `domains/education/enrollment.md`.
- **Decision:** an application is a row per child, school and academic year with a guarded status flow and one live application per child (partial unique on the national-ID hash); an offer takes a seat by an atomic conditional increment on the grade's seat row and expires if the deposit is not paid; acceptance converts the applicant into a student, guardian link and fee schedule in one idempotent transaction, so a duplicate payment event never creates two students. Age cutoffs, fees, statuses, offer times and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff record applications, decide, and create the student |
| Standard | Online applications by guardians with documents, application fee, assessment slots, seat-limited offers with deposit and expiry, waitlist |
| Advanced | Priority groups (siblings, staff children), ranking by assessment scores, several schools of one group sharing one application |

## Rules

### Minimum — always, never cut

- Who sees an application: the guardian who submitted it, staff with `Admissions.Review`, and interviewers for the applications assigned to them. Another family's application id, or another school's, is `404`. Assessment notes are internal unless the school chooses to share them.
- The child's national ID is validated and stored as in `domains/egypt/national-id.md` (encrypted value plus `NationalIdHash`); `BirthDate` and `Gender` are derived from it, never typed separately. Foreign children use `IdType = Passport`.
- One live application per child and year: partial unique `(TenantId, AcademicYearId, NationalIdHash) WHERE "Status" NOT IN ('Withdrawn', 'Rejected', 'Declined', 'OfferExpired')`. A second one → `409 APPLICATION_EXISTS` with no status, name or other guardian's details.
- Status changes only through the guarded transition map (`backend/workflows/state-machines.md`): `Draft → Submitted → UnderReview → AssessmentScheduled → Offered → Accepted → Enrolled`, plus `Waitlisted`, `Rejected`, `Declined`, `OfferExpired`, `Withdrawn`; an illegal move → `409 INVALID_TRANSITION`.
- Money in integer piasters (`backend/data/money.md`): the application fee is paid before `Submitted` and is non-refundable unless the school's policy row says otherwise; the seat deposit is a `Payments` row later allocated to the student's first installment (`domains/education/fees-installments.md`).

### Standard — adds

- Age eligibility from `AgeRules(AcademicYearId, GradeId, CutoffDate, MinAgeMonths, MaxAgeMonths)` as dated rows per academic year (example values only, never constants: KG1 = at least 4 years on 1 October of the school year, Primary 1 = 6 years; the owner confirms each year's values against the current Ministry of Education decree with their lawyer); age is whole calendar months between `BirthDate` and `CutoffDate`. Ineligible → `409 AGE_NOT_ELIGIBLE` with the cutoff; an override needs `Admissions.Override` and a reason, audited.
- Application number `APP-<year>-<seq>` from `NextNumber`, taken last in the submit transaction (`backend/data/ids-and-numbers.md`); the form itself is a draft (`backend/workflows/drafts-autosave.md`).
- Documents (birth certificate, guardians' IDs, photo, vaccination card) are private uploads with signed URLs; applications ending `Rejected`, `Withdrawn`, `Declined` or `OfferExpired` have their documents deleted after the retention period (default 12 months; minors' personal data, so the period is confirmed with the owner's lawyer, `security/personal-data.md`).
- Seats: `AdmissionSeats(AcademicYearId, GradeId, Capacity, Taken)`; an offer is `UPDATE … SET "Taken" = "Taken" + 1 WHERE "Taken" < "Capacity"` in the transaction that sets `Offered`; no row → `409 NO_SEATS` and the application may be `Waitlisted`. Decline, expiry and withdrawal before enrollment decrement in the same transaction and offer the seat to the next waitlisted applicant, as in `domains/education/enrollment.md`.
- Offer expiry (default 7 days, `OfferExpiresAt`) is enforced in the accept condition (`Offered → Accepted`), and the deposit's payment reference expires at the same instant; the expiry job moves unpaid `Offered` and `Accepted` rows to `OfferExpired` with a conditional update and frees the seat. A deposit that arrives after expiry takes a seat again if one is free, else it is refunded (`domains/billing/refunds.md`).
- Conversion on a confirmed deposit: one transaction moves `Accepted → Enrolled` conditionally, creates `Students`, an `Active` `GuardianLinks` row verified by the reviewing staff member (`domains/education/parent-portal.md`), points the deposit payment at the new student, and enqueues fee schedule generation with `DedupeKey`.
- Sibling priority is claimed by entering a current student's code and birth date; staff verify it and link `FamilyId`. The form never reveals whether a code exists.
- Notifications tell the guardian that application `APP-…` changed status; results and notes are read in the app, never in an SMS.

### Advanced — adds

- Ranking: assessment scores and priority points stored per application; offers are made in rank order by a staff action that runs the seat increment per applicant, stopping at `NO_SEATS`.
- A school group (several tenants) shares one application form; each school's application is its own row in its own tenant, linked by a group reference.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Child born 2022-10-02, KG1 for 2026/27 with cutoff 2026-10-01 and minimum 48 months | 47 whole months → `409 AGE_NOT_ELIGIBLE` with `CutoffDate: "2026-10-01"` |
| Mother and father each start an application for the same child | The second submit → `409 APPLICATION_EXISTS`, nothing about the first is revealed; staff can attach the second guardian |
| Grade with 60 seats, 60 offers out, admin offers the 61st | `409 NO_SEATS`; the applicant can be `Waitlisted` |
| Offer expires on Thursday 23:59 Cairo; Fawry deposit confirmed Friday 10:00 | Seat re-taken if `Taken < Capacity`, else the deposit is refunded and the applicant offered the waitlist; never over capacity |
| Payment webhook for the deposit delivered twice | Conditional `Accepted → Enrolled` matches once; the second sees `Enrolled` and returns the same student id; one student, one guardian link |
| Guardian opens another family's application id, or another school's | `404 NOT_FOUND`; the query carries `TenantId` and `GuardianUserId` |
| Previous years' applications without national IDs | Not covered by the unique index; a report groups them by `NameKeyV2` of the name plus birth date for staff to merge (`domains/egypt/arabic-text-search.md`) |
| Data at 100×: 8,000 guardians submit on the opening morning | Drafts save without locks; the counter row is taken last, held only to commit; uploads go straight to storage; the review list pages on `(TenantId, AcademicYearId, Status, SubmittedAt)` |
| Twice / parallel: two reviewers offer the last seat to two different applicants | The conditional seat increment lets one through; the other gets `409 NO_SEATS` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function EnrollApplicant(TenantId: string, ApplicationId: string, PaymentId: string) {
  return db.transaction(async (Tx) => {
    const [A] = await Tx.update(Applications).set({ Status: "Enrolled", EnrolledAt: sql`now()` })
      .where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, ApplicationId), eq(Applications.Status, "Accepted")))
      .returning()
    if (!A) {
      const [Cur] = await Tx.select({ Status: Applications.Status, StudentId: Applications.StudentId }).from(Applications)
        .where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, ApplicationId)))
      if (!Cur) throw new AppError("NOT_FOUND", 404)
      if (Cur.Status === "Enrolled") return { StudentId: Cur.StudentId }
      throw new AppError("INVALID_TRANSITION", 409, { Status: Cur.Status })
    }
    const [S] = await Tx.insert(Students).values({ TenantId, Code: await StudentCode(Tx, TenantId), FullName: A.ChildNameAr, FamilyId: A.FamilyId, Status: "Active", GradeId: A.GradeId }).returning({ Id: Students.Id })
    await Tx.insert(GuardianLinks).values({ TenantId, GuardianUserId: A.GuardianUserId, StudentId: S.Id, Relation: A.GuardianRelation, Status: "Active", VerifiedBy: A.ReviewedBy, CanViewGrades: true, CanViewAttendance: true, CanPayFees: true, CanReceiveNotifications: true })
    await Tx.update(Applications).set({ StudentId: S.Id }).where(and(eq(Applications.TenantId, TenantId), eq(Applications.Id, A.Id)))
    const Moved = await Tx.update(Payments).set({ StudentId: S.Id })
      .where(and(eq(Payments.TenantId, TenantId), eq(Payments.Id, PaymentId), eq(Payments.ApplicationId, A.Id), isNull(Payments.StudentId)))
      .returning({ Id: Payments.Id })
    if (!Moved.length) throw new AppError("PAYMENT_MISMATCH", 409)
    await EnqueueMany(Tx, TenantId, [{ Name: "GenerateFeeSchedule", Data: { StudentId: S.Id, AcademicYearId: A.AcademicYearId }, DedupeKey: `FeeSchedule:${S.Id}:${A.AcademicYearId}` }])
    return { StudentId: S.Id }
  })
}
```

The caller already compared the provider's amount and currency with the deposit due (`backend/data/money.md`) before calling this. `Applications.StudentId` is unique and `Payments.ApplicationId` links the deposit before a student exists, so even a bypassed status check cannot attach two students. Typechecked against drizzle-orm 0.45.

Other stacks: the same conditional transition and single transaction; never "if status is Accepted then create" in two steps.

## Verify

- [ ] `[M]` A guardian reading another family's application gets 404 with the same body as an unknown id.
- [ ] `[M]` Two live applications for one national ID and year cannot both exist (database test).
- [ ] `[S]` Sixty parallel offers on a 59-seat grade produce exactly 59 offers.
- [ ] `[S]` The deposit webhook replayed three times creates one student and one guardian link.
- [ ] `[S]` Documents of a rejected application are gone after the retention date.
- [ ] `[A]` Offers in rank order stop at the first `NO_SEATS`.

## Pitfalls

- **Age computed as days ÷ 365** → children born near the cutoff are wrongly rejected → whole calendar months to the cutoff date.
- **"Application exists for Ahmed, submitted by his father"** → leaks family details to whoever types an ID → a bare `409`.
- **Creating the student on "accept" before the deposit** → ghost students and wrong seat counts → convert on the confirmed deposit, conditionally.
- **Keeping rejected children's documents forever** → personal data of minors held with no purpose → retention job.

## Related

`domains/education/enrollment.md` · `domains/education/fees-installments.md` · `domains/education/parent-portal.md` · `domains/egypt/national-id.md` · `backend/workflows/state-machines.md` · `backend/data/ids-and-numbers.md` · `security/personal-data.md`
