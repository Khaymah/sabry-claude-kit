# Tutoring centres and groups

- **Situation:** a tutoring centre (سنتر دروس، مجموعات) with many teachers, groups per teacher, subject and grade (تالتة ثانوي فيزيا الحد 5 العصر), paying per session at the door (ثمن الحصة) or monthly (الشهر), student codes scanned at the door, makeup sessions in another group (تعويض), pay-later students (آجل), booklets (ملازم), monthly exams, WhatsApp messages to parents with attendance and quiz marks.
- **Skip when:** a school with yearly fees and fixed classes; that is `domains/education/fees-installments.md` and `domains/education/attendance.md`.
- **Decision:** a group is a seat-limited class (`domains/education/enrollment.md`) with dated sessions (`domains/education/timetables.md`); checking a student in at the door is one transaction that records attendance and creates exactly one `SessionCharges` row per `(SessionId, StudentId)` with the price snapshotted, covered by a paid monthly subscription when one has sessions left, otherwise paid at the desk or left as debt up to the centre's limit. Teachers see only their own groups. Prices, debt limits, makeup rules and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, a few teachers, per-session cash at the door, attendance by code |
| Standard | Monthly subscriptions, debt limits, makeups, cancelled sessions, booklets and exams, parent messages, desk cash shifts |
| Advanced | Several branches, online groups and recorded sessions for paying students, offline door app, teacher revenue split (`domains/education/teacher-session-payroll.md`) |

## Rules

### Minimum — always, never cut

- Who sees a student's data: the student, linked guardians (`domains/education/parent-portal.md`), the teachers of the student's groups for those groups only, and desk staff and managers with `Centre.Desk` or `Centre.Manage`. A teacher never sees the roster, phones or marks of another teacher's groups (other teachers are competitors); such ids are `404`, as is any id from another centre.
- Student codes are unique per centre, short and printed on the card as QR or barcode; the door lookup is `(TenantId, Code)` and a scan of an unknown code is `404 STUDENT_NOT_FOUND` with nothing else.
- Phones are normalised with `NormalizePhone` (`domains/egypt/phone-numbers.md`); one phone may belong to several students (siblings, a parent's phone), so a phone is a search key, never an identity. Desk search by name uses `NameKeyV2` (`domains/egypt/arabic-text-search.md`).
- Money in integer piasters (`backend/data/money.md`). A charge copies the group's price at check-in; a later price change never touches existing charges or paid months.
- `SessionCharges(SessionId, StudentId, Kind: PerSession | CoveredByMonth | Makeup | Free, AmountMinor, PaidMinor, Status: Open | Paid | Void)` unique `(TenantId, SessionId, StudentId)`; attendance is upserted in the same transaction (`domains/education/attendance.md`).

### Standard — adds

- Monthly: `MonthlySubscriptions(StudentId, ClassId, Month date, AmountMinor, SessionsIncluded, SessionsUsed, Status: Unpaid | Paid)` unique `(TenantId, StudentId, ClassId, Month)`; `Month` is the Cairo month of the session date. Coverage is a conditional `SessionsUsed + 1 WHERE "SessionsUsed" < "SessionsIncluded" AND "Status" = 'Paid'`, done only when the charge row was newly inserted.
- Joining mid-month: price for the remaining sessions of that month, or per-session until the next month, per the owner's rule; never the full month silently.
- Debt (آجل): the sum of open charges per student may not exceed `MaxDebtMinor` (centre setting, default 0); above it the check-in is refused with `402 PAYMENT_REQUIRED` and `OwedMinor`, and the desk collects before scanning again.
- Desk payments are `Payments` rows tied to the desk's cash shift (`domains/restaurants/cash-drawer-shifts.md`); Vodafone Cash or InstaPay transfers are recorded with their reference and confirmed by a manager (`domains/payments-egypt/wallets-instapay.md`).
- Makeup: a student may attend another group of the same teacher and subject in the same week, once, when their own session that week was not attended; the charge is `Makeup` with amount 0 if the missed session was covered or paid, and the hall seat is checked against the session's capacity.
- Cancelled session: open per-session charges become `Void`, paid ones become credit on the student's account; monthly subscribers get a makeup session or a credit per the owner's rule, recorded as rows.
- Booklets and exam fees are separate charges with their own unique key per student and item, sold once.
- Messages to guardians (WhatsApp or SMS) carry the student's first name, the group's subject, the date, and that student's own attendance or mark; never rank lists, classmates' names or the debt of other children (`domains/messaging/whatsapp.md`). Guardians can opt out.

### Advanced — adds

- Branches as sites inside one tenant; a student's code works in every branch; group capacity is per hall.
- Online groups and recordings require a paid charge or month for that session (`domains/education/live-classes.md`, `domains/education/video-content-protection.md`).
- Offline door app: today's rosters cached on the device, check-ins queued with UUIDs and synced idempotently (`domains/restaurants/offline-pos.md`); debt refusals offline use the cached balance and are reviewed on sync.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Student scanned twice at the door, or at two desks at once | Unique `(TenantId, SessionId, StudentId)`: one charge, one attendance row; the second scan returns the existing charge and never increments `SessionsUsed` again |
| Monthly student (8 sessions) attends a 9th session in the month | Coverage update matches no row; the charge stays `PerSession` at the snapshot price |
| Price raised from 80 to 100 EGP on the 15th | Charges and months already created keep 80; sessions checked in from then cost 100 |
| Student owes 160 EGP with a limit of 150 and pays nothing | `402 PAYMENT_REQUIRED` with `OwedMinor: "24000"` after including today's 80 EGP; nothing recorded |
| Student missed Tuesday's group and comes to Thursday's group of the same teacher | `Makeup` charge, amount 0 if Tuesday was covered; a second makeup that week → `409 MAKEUP_NOT_ALLOWED` |
| Teacher cancels Saturday's session after 12 students paid at the desk | Paid charges become credit lines; open ones `Void`; attendance rows kept, excluded from rates |
| Teacher A requests the roster of teacher B's group, or a student id from another centre | `404 NOT_FOUND`; group lookups carry `TenantId` and `TeacherId = self` for teachers |
| Students imported from a notebook with only a phone | Created with codes; duplicates by phone and `NameKeyV2` listed for the desk to merge (`backend/data/record-merge-dedup.md`), never merged automatically |
| Data at 100×: 1,500 students entering a lecture hall in 15 minutes through 4 desks (about 2 scans/s) | Each scan: one indexed lookup by `(TenantId, Code)`, a row lock on that student, one charge insert, one subscription update and one attendance upsert; the group's seat limit was enforced at enrollment, so the door takes no group-wide lock; no roster scan per request |
| Twice / parallel: the desk retries a check-in after a timeout with cash collected | The charge unique key returns the existing row; the payment carries an idempotency key from the desk, so the cash is recorded once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CheckIn(Ctx: TCtx, SessionId: string, Code: string, PaidNowMinor: bigint, MaxDebtMinor: bigint) {
  return db.transaction(async (Tx) => {
    const [S] = await Tx.select({ ClassId: Sessions.ClassId, SessionDate: Sessions.SessionDate, Status: Sessions.Status, PriceMinor: Classes.PricePerSessionMinor })
      .from(Sessions).innerJoin(Classes, and(eq(Classes.TenantId, Sessions.TenantId), eq(Classes.Id, Sessions.ClassId)))
      .where(and(eq(Sessions.TenantId, Ctx.TenantId), eq(Sessions.Id, SessionId)))
    if (!S) throw new AppError("NOT_FOUND", 404)
    if (S.Status === "Cancelled") throw new AppError("SESSION_CANCELLED", 409)
    const [St] = await Tx.select({ Id: Students.Id }).from(Students)
      .innerJoin(Enrollments, and(eq(Enrollments.TenantId, Students.TenantId), eq(Enrollments.StudentId, Students.Id), eq(Enrollments.ClassId, S.ClassId), eq(Enrollments.Status, "Enrolled")))
      .where(and(eq(Students.TenantId, Ctx.TenantId), eq(Students.Code, Code))).for("update", { of: Students })
    if (!St) throw new AppError("STUDENT_NOT_FOUND", 404)
    const [Charge] = await Tx.insert(SessionCharges).values({ TenantId: Ctx.TenantId, SessionId, StudentId: St.Id, Kind: "PerSession", AmountMinor: S.PriceMinor, PaidMinor: 0n, Status: "Open" })
      .onConflictDoNothing({ target: [SessionCharges.TenantId, SessionCharges.SessionId, SessionCharges.StudentId] }).returning()
    if (!Charge) return { Duplicate: true }
    const Month = `${S.SessionDate.slice(0, 7)}-01`
    const [Covered] = await Tx.update(MonthlySubscriptions).set({ SessionsUsed: sql`${MonthlySubscriptions.SessionsUsed} + 1` })
      .where(and(eq(MonthlySubscriptions.TenantId, Ctx.TenantId), eq(MonthlySubscriptions.StudentId, St.Id), eq(MonthlySubscriptions.ClassId, S.ClassId),
        eq(MonthlySubscriptions.Month, Month), eq(MonthlySubscriptions.Status, "Paid"), lt(MonthlySubscriptions.SessionsUsed, MonthlySubscriptions.SessionsIncluded)))
      .returning({ Id: MonthlySubscriptions.Id })
    if (Covered) {
      await Tx.update(SessionCharges).set({ Kind: "CoveredByMonth", AmountMinor: 0n, Status: "Paid" }).where(and(eq(SessionCharges.TenantId, Ctx.TenantId), eq(SessionCharges.Id, Charge.Id)))
    } else {
      if (PaidNowMinor < 0n || PaidNowMinor > S.PriceMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "PaidNowMinor", Code: "out_of_range" }])
      if (PaidNowMinor > 0n) await RecordDeskPayment(Tx, Ctx, St.Id, Charge.Id, PaidNowMinor)
      const [Owed] = await Tx.select({ Minor: sql<string>`coalesce(sum(${SessionCharges.AmountMinor} - ${SessionCharges.PaidMinor}), 0)` }).from(SessionCharges)
        .where(and(eq(SessionCharges.TenantId, Ctx.TenantId), eq(SessionCharges.StudentId, St.Id), eq(SessionCharges.Status, "Open")))
      if (BigInt(Owed.Minor) > MaxDebtMinor) throw new AppError("PAYMENT_REQUIRED", 402, { OwedMinor: Owed.Minor })
    }
    await Tx.insert(Attendance).values({ TenantId: Ctx.TenantId, SessionId, StudentId: St.Id, Status: "Present", MarkedBy: Ctx.UserId, MarkedAt: Ctx.Now })
      .onConflictDoUpdate({ target: [Attendance.TenantId, Attendance.SessionId, Attendance.StudentId], set: { Status: "Present", MarkedBy: Ctx.UserId, MarkedAt: Ctx.Now } })
    return { Duplicate: false, ChargeId: Charge.Id, Covered: Boolean(Covered) }
  })
}
```

`RecordDeskPayment` inserts the `Payments` row on the desk's open cash shift and raises `PaidMinor` on the charge (setting `Paid` when it reaches the amount) in the same transaction. The student row lock serialises two check-ins of one student, so the debt sum is exact; the `402` rolls back the charge and any payment row. Typechecked against drizzle-orm 0.45.

Other stacks: the same transaction and unique key; never "attended" and "paid" as two separate screens that can disagree.

## Verify

- [ ] `[M]` Two parallel scans of one student create one charge and one attendance row.
- [ ] `[M]` A teacher cannot read another teacher's group roster (404).
- [ ] `[S]` A month with 8 sessions covers exactly 8 check-ins; the 9th is a per-session charge.
- [ ] `[S]` A student over the debt limit is refused with 402 and nothing is written.
- [ ] `[S]` Cancelling a session turns paid charges into credit and voids open ones.
- [ ] `[A]` An offline batch synced twice records each check-in and payment once.

## Pitfalls

- **Phone number as the student's identity** → siblings sharing a parent's phone merge into one student → codes, phone as a search key.
- **Monthly coverage decremented before the duplicate check** → a double scan burns two sessions → increment only after a new charge row.
- **One student list shared by all teachers** → a teacher exports a competitor's students → roster scoped to the teacher's own groups.
- **Debt checked from yesterday's report** → students run up unlimited آجل → check the live sum under the student lock.

## Related

`domains/education/enrollment.md` · `domains/education/attendance.md` · `domains/education/timetables.md` · `domains/education/teacher-session-payroll.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/payments-egypt/wallets-instapay.md` · `domains/egypt/phone-numbers.md`
