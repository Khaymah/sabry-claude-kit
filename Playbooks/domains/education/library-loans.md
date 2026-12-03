# Library loans

- **Situation:** the school or university library (مكتبة المدرسة، استعارة كتب), book copies with barcodes, borrowing limits per student, due dates, renewals, reserving a book that is out (حجز كتاب), overdue fines, lost books, returning at another branch, clearing loans before the end of the year.
- **Skip when:** the library only lists books with no lending; a catalogue page is enough.
- **Decision:** a loan is a row on one physical copy with a partial unique index allowing one open loan per copy; checkout is a conditional copy status change plus a conditional increment of the borrower's open-loan counter in one transaction, due dates are counted in school days from the tenant calendar, and fines or replacement charges are created once at return or loss as charges on the student's fee account in integer piasters. Limits, loan days, fine rules and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A librarian lends and receives copies by barcode, sees what is overdue |
| Standard | Per-borrower limits and loan days, renewals, holds queue, fines and lost-book charges, end-of-year clearance |
| Advanced | Several branches with returns anywhere, self-checkout kiosk, reading statistics for teachers, inter-school loans in one group |

## Rules

### Minimum — always, never cut

- Who sees a child's loans and reading history: the student, linked guardians when the school enables `ShowReadingToGuardians` (`domains/education/parent-portal.md`), librarians, and staff with `Library.Manage`; teachers see only class-level counts by default. Another child's loans, or another school's copy or borrower id, are `404`.
- `BookCopies(TitleId, Barcode, BranchId, Status: Available | OnLoan | OnHold | Lost | Withdrawn, HoldMemberId null)` with unique `(TenantId, Barcode)`; a scanned barcode is normalised (trim, Arabic-Indic digits to ASCII, at most 32 characters) and looked up with `TenantId`.
- `Loans(CopyId, MemberId, LoanedAt, DueOn date, ReturnedAt, RenewCount)` with partial unique `(TenantId, CopyId) WHERE "ReturnedAt" IS NULL`.
- Checkout in one transaction: `UPDATE "BookCopies" SET "Status" = 'OnLoan' WHERE "Status" = 'Available'` (or `OnHold` for this member) and `UPDATE "LibraryMembers" SET "OpenLoans" = "OpenLoans" + 1 WHERE "OpenLoans" < "MaxOpenLoans" AND "Status" = 'Active'`; no copy row → `409 COPY_ON_LOAN`, no member row → `409 LOAN_LIMIT`.
- Money in integer piasters (`backend/data/money.md`); fines and replacement charges are charges on the student's account through `domains/education/fees-installments.md`, never a free-typed amount.

### Standard — adds

- `LoanPolicies(MemberKind, GradeFrom, GradeTo, MaxOpenLoans, LoanSchoolDays, MaxRenewals, FinePerDayMinor, FineCapMinor)` as data; many schools set fines to 0 for young children.
- `DueOn` = `AddWorkingDays(LoanedOn, LoanSchoolDays)` on the school calendar (`backend/data/working-days-holidays-calendar.md`), so it never lands on a Friday, Saturday or holiday; overdue days are counted in school days.
- Renewal: allowed while not overdue, `RenewCount < MaxRenewals` and no waiting hold on the title; a conditional update on the loan, else `409 RENEWAL_NOT_ALLOWED` with the reason.
- Holds: `Holds(TitleId, MemberId, Position, Status: Waiting | Ready | Fulfilled | Expired, ReadyUntil)` unique `(TenantId, TitleId, MemberId) WHERE "Status" IN ('Waiting', 'Ready')`. A return with a waiting hold sets the copy `OnHold` for the first in line in the same transaction, for 3 school days (default); expiry passes it to the next.
- Fine at return: `LEAST(OverdueSchoolDays × FinePerDayMinor, FineCapMinor)`, one charge per loan (unique `(TenantId, LoanId, Kind)`); waiving needs a reason and is audited.
- Lost: declaring a copy lost closes the loan, sets the copy `Lost`, and charges `ReplacementCostMinor` copied from the title at that moment plus the policy's processing fee; a copy found later in the same year gets the replacement charge reversed by a credit line, the overdue fine kept.
- End-of-year clearance: a report of open loans and unpaid library charges per student; whether report cards or certificates wait for clearance is the owner's written policy (`domains/education/report-cards.md`).
- Notifications: the student and guardians with `CanReceiveNotifications` get "a library book is due on <date>" with the title only when the school enables it.

### Advanced — adds

- Returns at any branch: the copy's `BranchId` changes to `InTransit` handling or the receiving branch, per the owner's rule; holds resolve against the branch the member chose.
- Self-checkout kiosk: student card plus PIN, same transaction as the desk; the kiosk sees no history.
- Reading statistics for teachers: counts per class and level, never one child's titles.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Copy scanned for checkout while on loan to another student | `409 COPY_ON_LOAN`; the librarian may look up the holder, the student at the desk is told nothing |
| Student with 2 open loans and a limit of 2 | `409 LOAN_LIMIT`; nothing changes on the copy |
| 14 school days from Sunday 2026-09-27 (Sunday–Thursday school week, 6 October holiday on a Tuesday, start day not counted) | `DueOn = 2026-10-18`, a Sunday; Fridays, Saturdays and the holiday row are skipped |
| Returned 10 school days late, 50 piasters a day, cap 20.00 EGP | Fine 500 piasters (5.00 EGP) as one charge; mid-term break days not counted |
| Return scanned twice | Second scan finds no open loan: `200` with `AlreadyReturned: true`, no second fine |
| A copy with no open loan is scanned at return (shelved wrongly) | Copy set `Available`, event logged; no loan or fine created |
| Lost book found two months later, replacement already paid | Replacement charge reversed by a credit line; the copy returns to `Available`; overdue fine stays |
| Guardian requests the loans of another child, or a barcode of another school | `404 NOT_FOUND`; lookups carry `TenantId` and the guardian link |
| Loans imported from a spreadsheet with no due date | Due date set from the loan date and policy; no fine created for days before the import |
| Data at 100×: university library with 50,000 copies and 2,000 loans a day | Desk operations are two conditional updates by primary key plus one insert; the overdue job reads the partial index `(TenantId, DueOn) WHERE "ReturnedAt" IS NULL` in pages |
| Twice / parallel: two librarians check out the same copy to two students | The conditional copy update lets one through; the other gets `409 COPY_ON_LOAN`, and its counter increment rolls back with it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function Checkout(Ctx: TCtx, Barcode: string, MemberId: string) {
  const Today = LocalToday(Ctx.Zone)
  const Cal = await LoadDayCalendar(Ctx.TenantId, Ctx.CalendarId, Today, new Date(Date.parse(Today) + 366 * 86_400_000).toISOString().slice(0, 10))
  return db.transaction(async (Tx) => {
    const [Member] = await Tx.update(LibraryMembers).set({ OpenLoans: sql`${LibraryMembers.OpenLoans} + 1` })
      .where(and(eq(LibraryMembers.TenantId, Ctx.TenantId), eq(LibraryMembers.Id, MemberId), eq(LibraryMembers.Status, "Active"), lt(LibraryMembers.OpenLoans, LibraryMembers.MaxOpenLoans)))
      .returning({ LoanSchoolDays: LibraryMembers.LoanSchoolDays })
    if (!Member) {
      const [Exists] = await Tx.select({ Id: LibraryMembers.Id }).from(LibraryMembers).where(and(eq(LibraryMembers.TenantId, Ctx.TenantId), eq(LibraryMembers.Id, MemberId)))
      throw Exists ? new AppError("LOAN_LIMIT", 409) : new AppError("NOT_FOUND", 404)
    }
    const [Copy] = await Tx.update(BookCopies).set({ Status: "OnLoan", HoldMemberId: null })
      .where(and(eq(BookCopies.TenantId, Ctx.TenantId), eq(BookCopies.Barcode, NormaliseBarcode(Barcode)),
        or(eq(BookCopies.Status, "Available"), and(eq(BookCopies.Status, "OnHold"), eq(BookCopies.HoldMemberId, MemberId)))))
      .returning({ Id: BookCopies.Id, TitleId: BookCopies.TitleId })
    if (!Copy) throw new AppError("COPY_ON_LOAN", 409)
    await Tx.update(Holds).set({ Status: "Fulfilled" })
      .where(and(eq(Holds.TenantId, Ctx.TenantId), eq(Holds.TitleId, Copy.TitleId), eq(Holds.MemberId, MemberId), eq(Holds.Status, "Ready")))
    const { DueOn } = AddWorkingDays(Cal, Today, Member.LoanSchoolDays)
    const [Loan] = await Tx.insert(Loans).values({ TenantId: Ctx.TenantId, CopyId: Copy.Id, MemberId, LoanedAt: Ctx.Now, DueOn, RenewCount: 0 }).returning()
    return Loan
  })
}
```

`LibraryMembers` caches the member's policy values (`MaxOpenLoans`, `LoanSchoolDays`) when the policy or the student's grade changes, so checkout needs no policy join. `LocalToday`, `LoadDayCalendar` and `AddWorkingDays` are the calendar module of `backend/data/working-days-holidays-calendar.md` (start day not counted); the calendar is read before the transaction, so no lock is held during it. An unknown barcode and a copy on loan both answer `409 COPY_ON_LOAN` at the desk; the librarian's search screen distinguishes them. Typechecked against drizzle-orm 0.45.

Other stacks: the same two conditional updates and the partial unique index; never count open loans with a `SELECT` before inserting.

## Verify

- [ ] `[M]` Two parallel checkouts of one copy create one loan; the loser's member counter is unchanged.
- [ ] `[M]` A guardian cannot read another child's loans (404).
- [ ] `[S]` A due date never falls on a Friday, Saturday or holiday row.
- [ ] `[S]` Returning a late book twice creates one fine, capped at `FineCapMinor`.
- [ ] `[S]` A return with a waiting hold puts the copy `OnHold` for the first member in line.
- [ ] `[A]` Teacher statistics contain no individual titles per student.

## Pitfalls

- **Status on the title instead of the copy** → three copies show as one "borrowed" book → copies with barcodes.
- **Due date = loan date + 14 calendar days** → books due on Fridays and holidays, fines for closed days → school-day calendar.
- **Fine recomputed on every page view** → amounts change after payment → one charge created at return.
- **Teachers browsing a child's reading list** → private reading habits exposed → counts only.

## Related

`domains/education/fees-installments.md` · `domains/education/parent-portal.md` · `domains/education/report-cards.md` · `backend/data/working-days-holidays-calendar.md` · `domains/booking/waitlists.md` · `backend/data/concurrency.md` · `domains/egypt/arabic-text-search.md`
