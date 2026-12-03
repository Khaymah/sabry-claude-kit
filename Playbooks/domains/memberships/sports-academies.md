# Sports academies for children

- **Situation:** football, swimming, gymnastics, tennis or martial-arts academies (اكاديمية كورة، سباحة، جمباز، كاراتيه) for kids: groups by age and level, fixed weekly sessions with a coach, monthly fees (اشتراك شهري 8 حصص), sibling discount, missed sessions and make-ups (تعويض), sessions cancelled for weather or pool maintenance, level tests and belts, medical certificates, who may pick the child up.
- **Skip when:** school or university courses with terms and grades (`domains/education/enrollment.md`, `domains/education/grading.md`); adult gym classes booked one by one (`domains/memberships/class-bookings.md`).
- **Decision:** a child is enrolled in one group (sport, level, age band, coach, weekly slots, `Capacity`) by a guarded seat increment; fees are one row per enrollment per calendar month, unique on `(TenantId, EnrollmentId, Month)` and generated set-based by an idempotent monthly job with sibling discounts as dated rules; attendance is per session, absences are not refunded, and make-ups are dated credits for academy-cancelled or notified absences that take a free seat in another session of the same level. Fees, bands, make-up rules and codes are the academy's when stated and defaults otherwise; seat guards, unique fee rows, guardian scoping and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few groups, monthly fees recorded at the desk, coach takes attendance |
| Standard | Age bands, capacity, monthly fee job, sibling discounts, make-ups, parent app |
| Advanced | Levels and belt tests, several branches and pools, tournaments, medical and pickup rules |

## Rules

### Minimum — always, never cut

- `AcademyGroups (TenantId, Sport, Level, BirthYearFrom, BirthYearTo, CoachId, BranchId, Capacity, Enrolled, MonthlyFeeMinor)` with `CHECK ("Enrolled" BETWEEN 0 AND "Capacity")`; joining is `UPDATE … SET "Enrolled" = "Enrolled" + 1 WHERE "Enrolled" < "Capacity" RETURNING` with the enrollment insert; no row → `409 GROUP_FULL` (or the waitlist of `domains/education/enrollment.md`).
- One active enrollment per child per sport: partial unique `(TenantId, PlayerId, Sport) WHERE "Status" = 'Active'`; `23505` → `409 ALREADY_ENROLLED`.
- Fees: unique `AcademyFees (TenantId, EnrollmentId, Month)` where `Month` is the first day of the local month; the monthly job inserts with `ON CONFLICT DO NOTHING`, so a rerun creates nothing.
- A guardian sees and pays only for children linked to him (`domains/education/parent-portal.md`); a coach sees only his groups; another tenant's or another family's child → `404 PLAYER_NOT_FOUND`.
- Children's data is minimal: name, birth date, guardian phone, medical notes for staff with need; photos and videos only with the guardian's recorded consent.

### Standard — adds

- Age band by birth year for the season (default season starts 1 September; U10 means born in or after the stated year); the band is checked at enrollment and re-checked at season rollover, never on each session.
- Joining mid-month (default): fee × remaining scheduled sessions ÷ the month's scheduled sessions, floored to piasters; leaving mid-month refunds nothing.
- Sibling discount: dated rule rows (e.g. second child 10%, third 15%), ordered by enrollment date then id per guardian, recomputed each month by the job; an older sibling leaving changes next month's order, never a past month.
- Unpaid fee after the owner's day (default the 10th): the coach's roll call shows the child as unpaid; whether he plays is the academy's rule, stored per tenant.
- Attendance: one row per `(SessionId, PlayerId)` by upsert (`domains/education/attendance.md`); sessions come from the group's weekly slots.
- Make-up credits (`MakeupCredits (PlayerId, Reason, ExpiresOn, UsedSessionId)`): one per academy-cancelled session or absence notified at least 24 hours before; expire at the end of the next month; used by a guarded seat increment on a same-level session with room; unique `UsedSessionId` per credit.
- Academy-cancelled session (rain, pool maintenance): status `Cancelled`, one make-up credit per enrolled child, guardians notified once.

### Advanced — adds

- Level tests and belts are `LevelResults (PlayerId, Sport, Level, TestedOn, Result, ExaminerId)`; promotion moves the child to a higher group from the next month by one transaction that takes the new seat and frees the old one.
- Medical certificate (swimming, combat sports) is a document with `ExpiresOn`; attendance is refused after expiry until a new one is uploaded (`backend/files/uploads.md`).
- Authorised pickup persons per child, shown in the coach app at dismissal; changes only by the guardian.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Group of 15 with 15 enrolled, two parents register at once | Guarded increment passes for none; both `409 GROUP_FULL`, offered the waitlist |
| Child joins on the 20th; 12 sessions in the month, 3 left; fee 1,200 EGP | First fee 300 EGP; full fee from next month |
| Three siblings enrolled; the first leaves in March | April: the remaining two are first and second, discount 10% on the second only; March unchanged |
| Monthly fee job runs twice on 1 May, or crashes after 4,000 of 9,000 rows | Unique `(TenantId, EnrollmentId, Month)`: rerun inserts only the missing rows |
| Thursday session cancelled for rain, 14 children | Status `Cancelled`, 14 make-up credits, one notification per guardian |
| Two children use make-up credits for the last free seat in one session | Guarded seat increment lets one in; the other gets `409 SESSION_FULL`, credit unused |
| Make-up credit expired on 30 April, used on 2 May | `409 MAKEUP_EXPIRED` (local date) |
| Child born 2015 enrolled in U10 for season 2026–27 (born 2017 or later) | `409 AGE_BAND_MISMATCH` |
| Guardian requests another family's child or another tenant's group id | `404 PLAYER_NOT_FOUND` / `404 GROUP_NOT_FOUND` |
| Data at 100×: 25 branches, 40k children, fee generation on the 1st | One `INSERT … SELECT … ON CONFLICT DO NOTHING` per branch with a window function for sibling order; no per-child query loop |
| Twice / parallel: the same coach roll call submitted twice from a weak connection | Upsert on `(SessionId, PlayerId)`: one row per child, last write wins inside the edit window |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GenerateMonthlyFees(Tx: TTx, TenantId: string, BranchId: string, Month: string, SiblingBps: number[]) {
  if (!/^\d{4}-\d{2}-01$/.test(Month)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Month", Code: "first_of_month" }])
  const Bps = sql.join([0, ...SiblingBps].map((B) => sql`${B}::int`), sql`, `)
  return Tx.execute(sql`
    INSERT INTO "AcademyFees" ("TenantId", "EnrollmentId", "Month", "AmountMinor", "DiscountMinor", "Status")
    SELECT E."TenantId", E."Id", ${Month}::date, G."MonthlyFeeMinor",
      (G."MonthlyFeeMinor" * (ARRAY[${Bps}])[LEAST(S."Rank", ${SiblingBps.length + 1})] + 5000) / 10000, 'Due'
    FROM "AcademyEnrollments" E
    JOIN "AcademyGroups" G ON G."TenantId" = E."TenantId" AND G."Id" = E."GroupId"
    JOIN (SELECT E2."Id", ROW_NUMBER() OVER (PARTITION BY COALESCE(P."GuardianId", P."Id") ORDER BY E2."CreatedAt", E2."Id") AS "Rank"
          FROM "AcademyEnrollments" E2 JOIN "Members" P ON P."TenantId" = E2."TenantId" AND P."Id" = E2."PlayerId"
          WHERE E2."TenantId" = ${TenantId} AND E2."Status" = 'Active') S ON S."Id" = E."Id"
    WHERE E."TenantId" = ${TenantId} AND G."BranchId" = ${BranchId} AND E."Status" = 'Active' AND E."StartsOn" < (${Month}::date + interval '1 month')
    ON CONFLICT ("TenantId", "EnrollmentId", "Month") DO NOTHING
    RETURNING "EnrollmentId"`)
}
```

`SiblingBps` is the dated rule in force for the month (e.g. `[1000, 1500]`: second child 10%, third and later 15%); the first child gets index 1 of the array, which is `0`, and an empty rule list gives everyone 0. A child with no guardian is ranked alone, never grouped with every other unlinked child. The rank counts enrollments, so one child in two sports gets the second-enrollment rate on the second; an academy that discounts only siblings ranks distinct children first. Sibling rank counts the guardian's children across branches, so a sibling in another branch still counts. A mid-month joiner's prorated first fee is written by the enrollment itself, so the job's `DO NOTHING` keeps it. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16.

Other stacks: the same `INSERT … SELECT … ON CONFLICT DO NOTHING`; never generate fees one child at a time from application code.

## Verify

- [ ] `[M]` Running the fee job twice for one month leaves one fee per enrollment.
- [ ] `[M]` 20 parallel registrations for 3 free seats: 3 enrolled, `Enrolled = Capacity`.
- [ ] `[S]` Three siblings get 0%, 10%, 15%; after the first leaves, next month shows 0% and 10%.
- [ ] `[S]` A cancelled session creates one make-up credit per child, even if the action is retried.
- [ ] `[A]` A child with an expired medical certificate cannot be marked present.

## Pitfalls

- **Age band from today's age** → children jump groups on birthdays mid-season → birth year against the season.
- **Fees generated per child in a loop with an `if exists`** → duplicates on rerun and slow on the 1st → one set-based insert with a unique key.
- **Refunding every missed session** → the academy cannot plan coaches and lanes → no refund, make-up credits by rule.
- **Coaches seeing every child's medical notes and phones** → privacy leak → group-scoped access.

## Related

`domains/education/enrollment.md` · `domains/education/attendance.md` · `domains/education/fees-installments.md` · `domains/education/parent-portal.md` · `domains/memberships/family-memberships.md` · `backend/workflows/scheduled-jobs.md`
