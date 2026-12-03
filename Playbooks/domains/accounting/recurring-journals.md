# Recurring journals

- **Situation:** "قيد متكرر", the same entry every month (rent accrual, depreciation of a lump asset, management fee to a sister company, loan installment split), templates that post on the 1st or the last day, "the recurring entry posted twice", "it didn't post while the server was down", a template that ends after 12 months.
- **Skip when:** the amounts come from documents (subscriptions, payroll, depreciation schedules, prepaid schedules); those have their own generators (`domains/billing/subscriptions.md`, `domains/hr/payroll-runs.md`, `domains/accounting/fixed-assets.md`, `domains/accounting/prepayments-accruals.md`).
- **Decision:** a recurring journal is a balanced, approved template with a schedule; a daily job in the tenant zone generates each due occurrence once, keyed in the ledger by `(SourceType = 'RecurringJournal', SourceId = TemplateId, Purpose = 'Occ:<date>')`, catches up every missed date, and never moves an occurrence into another period on its own: an occurrence whose period is closed is recorded as `Blocked` for an accountant to decide. Template edits apply to future occurrences only. Frequencies, draft-or-post mode and approval rules the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of fixed monthly entries posted as drafts for review |
| Standard | Direct posting after template approval, catch-up, end conditions, auto-reversing accruals, blocked list |
| Advanced | Variable-amount templates that ask for the figure, intercompany recharges, thousands of templates |

## Rules

### Minimum — always, never cut

- `RecurringTemplates (Id, TenantId, Name, Frequency, Interval, AnchorDay, StartDate, EndDate, MaxOccurrences, Mode, AutoReverse, Status, NextDate, Version, ApprovedVersion, ApprovedBy)` and `RecurringTemplateLines (Id, TenantId, TemplateId, AccountId, CostCentreId, PartyType, PartyId, DebitMinor, CreditMinor, Memo)`.
- A template must balance and have two to 500 lines when saved → 422 `ENTRY_UNBALANCED` / 400 `VALIDATION_FAILED`; amounts are positive integer minor units with one side per line, as for journal lines (`domains/accounting/journal-entries.md`).
- Each occurrence is created through `PostDocument` (or as a draft) with the source key above; a second attempt for the same date finds the existing entry and does nothing (`domains/accounting/general-ledger.md`).
- `AnchorDay` 29–31 clamps to the month's last day (31 → 28 or 29 February); `Last` means the last day; dates are local `date` values in the tenant zone, never timestamps.
- An occurrence dated in a closed period → `RecurringOccurrences` row `Blocked` with `PERIOD_CLOSED`; the job never re-dates it. An accountant posts it into the first open period or skips it, with a reason (audited).
- Generated entries are never edited when the template changes; a wrong occurrence is reversed.
- Tenant filter on every query; a template id from another tenant → 404.

### Standard — adds

- Modes: `Draft` creates a draft entry for review; `Post` posts directly and is allowed only when `ApprovedVersion = Version` and the approver is not the editor (`backend/workflows/approvals.md`); any edit clears the approval, and the job then creates drafts until re-approved.
- `RecurringOccurrences (Id, TenantId, TemplateId, OccurrenceDate, TemplateVersion, Status, EntryId, Reason)` unique `(TenantId, TemplateId, OccurrenceDate)`: `Posted`, `Drafted`, `Blocked`, `Skipped` (`Pending` exists only inside the generating transaction).
- Catch-up: the job generates every occurrence from `NextDate` up to today in date order, each in its own transaction, then advances `NextDate` with a conditional update on `Version` (`backend/workflows/scheduled-jobs.md`).
- End: after `EndDate` or `MaxOccurrences` the template becomes `Ended`; pausing keeps `NextDate`, and resuming asks whether to generate or skip the paused dates.
- `AutoReverse`: each occurrence gets `AutoReverseOn` = the first day of the next period (accruals, `domains/accounting/prepayments-accruals.md`).
- An inactive or header account in a template blocks the occurrence with `ACCOUNT_NOT_POSTABLE` and flags the template; nothing posts partially.

### Advanced — adds

- Variable-amount templates create a `Drafted` occurrence with the accounts filled and amounts empty, and a task for the accountant; it posts only when the amounts balance.
- Intercompany templates create intercompany transactions per pair and date (`domains/accounting/intercompany.md`).
- At thousands of templates, the job claims due templates with `FOR UPDATE SKIP LOCKED` on `(TenantId, Status, NextDate)` (`backend/data/queue-tables-skip-locked.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Template anchored on the 31st, monthly | Occurrences on 31 Jan, 28 Feb (29 in leap years), 31 Mar, 30 Apr |
| Server down from 29 to 31 March, monthly template due 30 March | The 31 March run generates the 30 March occurrence; nothing is lost |
| Occurrence due 31 March, March already closed | `Blocked` with `PERIOD_CLOSED`; listed for the accountant; never posted into April silently |
| Template edited from 10,000.00 to 12,000.00 on 15 April | April 30 onwards use 12,000.00; March's entry unchanged; mode falls back to drafts until re-approved |
| Template line on an account deactivated in May | May occurrence `Blocked` with `ACCOUNT_NOT_POSTABLE`; template flagged |
| `MaxOccurrences = 12` reached | Template `Ended`; no 13th occurrence even if the job runs again |
| Old rows: recurring entries typed by hand every month before templates existed | Template starts after the last manual one (`StartDate`); no back-generation |
| Data at 100×: 20k active templates, month-end | Due templates claimed in batches of 200 with `SKIP LOCKED`; each occurrence its own short transaction; index `(TenantId, Status, NextDate)` |
| Template with 2,000 lines, a memo of 5,000 characters, or a line on another tenant's account | 400 `VALIDATION_FAILED` for limits; the foreign account fails `AssertPostable` with 422 `ACCOUNT_NOT_POSTABLE` |
| Twice / parallel: two job workers process the same template and date | Ledger unique source key and unique `(TenantId, TemplateId, OccurrenceDate)`: one entry, one occurrence row; the other worker's insert is a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
const LastDay = (Y: number, M: number) => new Date(Date.UTC(Y, M + 1, 0)).getUTCDate()

export function OccurrenceDate(Start: string, Step: number, MonthsPerStep: number, AnchorDay: number | "Last") {
  const [Y, M] = Start.split("-").map(Number)
  const Total = (M - 1) + Step * MonthsPerStep
  const Year = Y + Math.floor(Total / 12)
  const Month = Total % 12
  const Day = AnchorDay === "Last" ? LastDay(Year, Month) : Math.min(AnchorDay, LastDay(Year, Month))
  return `${Year}-${String(Month + 1).padStart(2, "0")}-${String(Day).padStart(2, "0")}`
}

export async function GenerateOccurrence(Tx: TTx, TenantId: string, T: TTemplate, Lines: TLine[], OnDate: string) {
  const [Occ] = await Tx.insert(RecurringOccurrences).values({ TenantId, TemplateId: T.Id, OccurrenceDate: OnDate, TemplateVersion: T.Version, Status: "Pending" })
    .onConflictDoNothing({ target: [RecurringOccurrences.TenantId, RecurringOccurrences.TemplateId, RecurringOccurrences.OccurrenceDate] }).returning({ Id: RecurringOccurrences.Id })
  if (!Occ) return "AlreadyDone"
  const Approved = T.Mode === "Post" && T.ApprovedVersion === T.Version
  try {
    const { EntryId } = Approved
      ? await PostDocument(Tx, TenantId, { Type: "RecurringJournal", Id: T.Id, Purpose: `Occ:${OnDate}`, Date: OnDate }, Lines)
      : await CreateDraftEntry(Tx, TenantId, { Type: "RecurringJournal", Id: T.Id, Purpose: `Occ:${OnDate}`, Date: OnDate }, Lines)
    await Tx.update(RecurringOccurrences).set({ Status: Approved ? "Posted" : "Drafted", EntryId })
      .where(and(eq(RecurringOccurrences.TenantId, TenantId), eq(RecurringOccurrences.Id, Occ.Id)))
    return "Created"
  } catch (E) {
    if (!(E instanceof AppError) || !["PERIOD_CLOSED", "PERIOD_MISSING", "ACCOUNT_NOT_POSTABLE"].includes(E.Code)) throw E
    throw new BlockedOccurrence(Occ.Id, E.Code)
  }
}
```

`OccurrenceDate` counts from the template's `StartDate` with the step number, never from the previous occurrence, so a 31st anchor returns to 31 after February. On `BlockedOccurrence` the job rolls the transaction back and, in a new one, records the occurrence as `Blocked` with the code, so no partial entry survives; the job then moves on to the next date. `CreateDraftEntry` inserts the header and lines as `Draft` under the same unique source key without posting (`domains/accounting/journal-entries.md`). `OccurrenceDate` was run with bun: a 31st anchor gives 31 Jan, 28 Feb, 31 Mar, 30 Apr and 29 Feb in a leap year.

## Verify

- [ ] `[M]` Running the job twice on the same day creates no second entry for any template.
- [ ] `[M]` A 31st-anchored monthly template produces the last day of every month for two years, including a leap February.
- [ ] `[S]` Three days of downtime are caught up in date order with no gap.
- [ ] `[S]` An occurrence in a closed period is `Blocked` and appears in the accountant's list; the closed period is untouched.
- [ ] `[A]` A variable-amount occurrence cannot post until its amounts balance.

## Pitfalls

- **Next date computed from the previous occurrence** → 31 Jan → 28 Feb → 28 Mar forever → compute from the start and step number.
- **Posting a blocked occurrence into the next open month automatically** → March expense appears in April with nobody deciding → `Blocked` list.
- **Regenerating past entries after a template edit** → filed months change → edits apply forward only.

## Related

`domains/accounting/journal-entries.md` · `domains/accounting/general-ledger.md` · `domains/accounting/prepayments-accruals.md` · `domains/accounting/intercompany.md` · `backend/workflows/scheduled-jobs.md` · `backend/workflows/recurring-tasks.md`
