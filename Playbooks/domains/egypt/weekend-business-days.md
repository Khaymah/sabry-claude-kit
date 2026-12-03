# Banking days, settlement dates and weekends across countries

- **Situation:** "the money arrives in 2 business days", gateway settlement T+1 or T+2, a payout run that falls on a Friday or a bank holiday, a transfer requested after the bank's cut-off, a supplier in Dubai whose weekend is Saturday–Sunday while ours is Friday–Saturday, "الفلوس مانزلتش ليه", banks closed on a day the company works, value dates on statements.
- **Skip when:** counting working days for internal deadlines (`backend/data/working-days-holidays-calendar.md` is the module and the tables), SLA hours (`backend/workflows/sla-timers.md`), or matching settlement reports to payments (`domains/fintech/reconciliation.md`). This file decides which calendar governs money dates and how dates roll.
- **Decision:** a date that depends on a bank, gateway or another country is computed on that party's calendar (a `WorkCalendars` row per bank country or provider, filled with its own weekend and announced bank holidays), never on the company's working calendar; requests after the configured cut-off or on a non-banking day start on the next banking day; a scheduled money date that lands on a non-banking day rolls by one named rule (`Following`, `Preceding`, `ModifiedFollowing`); and the expected date is stored on the record and compared with the actual date when it arrives. The calendar math is the shared module (`IsWorkingDay`, `AddWorkingDays`); cut-offs, lags and roll rules are defaults when the project has none, set from the owner's bank and provider contracts.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Payouts or refunds with a promised arrival date |
| Standard | Gateway settlements, scheduled payout runs, bank cut-offs, expected vs actual dates |
| Advanced | Several countries or banks, cross-border transfers where both calendars must be open |

## Rules

### Minimum — always, never cut

- Use the shared calendar module and tables of `backend/data/working-days-holidays-calendar.md`; no second "is business day" function. A bank calendar is a `WorkCalendars` row (`Name = 'Bank EG'`, zone `Africa/Cairo`) with its own `WorkingHours` weekdays and `Holidays` rows.
- Never assume the company's days are the bank's days: an Egyptian shop may work Saturday while banks are closed Friday and Saturday, and banks have holidays the shop does not.
- Bank holidays are dated rows entered from the Central Bank's (or the provider's) announcement; lunar ones stay provisional until announced. Nothing is hard-coded.
- Dates are local `date`s in the calendar's zone; the cut-off is compared with the local time in that zone, never the server's (`backend/data/time-zones.md`).
- The promised date shown to a customer is computed once, stored (`ExpectedValueOn`), and shown with "business days" wording; it moves only through an explicit, audited recompute.

### Standard — adds

- `MoneyCalendars` config per provider: `CalendarId`, `CutOffLocal` (default 14:00, from the bank or provider), `LagBankingDays` (T+N as contracted). Expected date = start (today, or the next banking day if after cut-off or not a banking day) + N banking days.
- Scheduled runs (weekly payouts, installment due dates that trigger a debit) roll with the rule stored on the schedule: default `Following`; `ModifiedFollowing` when the run must stay in the same month (month-end salaries usually roll back, per the owner's payroll rule).
- Reconciliation compares `ExpectedValueOn` with the statement's value date; one banking day late is a warning, more is an alert (`domains/fintech/reconciliation.md`).
- Customer messages say "2 business days" and show the computed date; a provisional bank holiday inside the span marks the date provisional.

### Advanced — adds

- Cross-border: a transfer settles on a day open in both the sending and receiving bank calendars (and the currency's own clearing calendar where the bank names one); intersect the calendars, never pick one.
- Per-provider calendars when a gateway's settlement days differ from the banks' (some settle on days banks close).

## Weekends by country (confirm each year)

| Country | Usual banking weekend (2026-12) | Note |
|---|---|---|
| Egypt | Friday–Saturday | Many private businesses rest Friday only; the Central Bank announces bank holidays separately from public holidays |
| Saudi Arabia | Friday–Saturday | Since 2013 |
| UAE | Saturday–Sunday | Federal change from 1 January 2022; Friday is a working day (shorter for government) |
| Kuwait, Qatar, Bahrain, Oman | Friday–Saturday | Confirm per bank |

## Edge cases

| Case | Expected behaviour |
|---|---|
| Egyptian bank calendar, request Thursday 11:00, cut-off 14:00, T+1 | Expected Sunday (Friday and Saturday closed) |
| Same request at 15:00 | Starts Sunday; expected Monday |
| Request Friday (bank closed), T+0 | Starts Sunday; expected Sunday |
| Bank holiday row on 1 July 2026, request Tuesday 30 June 2026, T+1 | Expected Thursday 2 July |
| Weekly payout scheduled for Friday 3 July 2026, rule `Following` / `Preceding` | Runs Sunday 5 July / Thursday 2 July |
| Month-end salary on Saturday 31 October 2026, rule `ModifiedFollowing` | Following would be 1 November (next month) → rolls back to Thursday 29 October |
| UAE supplier paid on Saturday 4 July 2026 | UAE calendar closed → Monday 6 July; Friday 3 July was open in the UAE but closed in Egypt, so a cross-border transfer waits for a day open in both |
| Central Bank adds an unexpected bank holiday next week | Admin adds the row; records whose stored expected date is affected are listed; an extend-only recompute is offered |
| Bank calendar saved with no banking weekday | `400 VALIDATION_FAILED` at save; the roll function also stops after 31 days with `409 CALENDAR_HAS_NO_WORKING_DAYS` |
| A tenant reads another tenant's provider calendar by id | `404 CALENDAR_NOT_FOUND` (loaded with `TenantId`, shared platform calendars are read-only copies) |
| Data at 100×: expected dates for 100,000 refunds in one batch | One calendar load from cache; pure in-memory roll and add, under a second for the batch |
| Twice / parallel: payout run job triggered twice for the rolled date | Unique run key `(TenantId, ScheduleId, RunDate)`; the second trigger finds the run and exits |

## Example — Standard, Bun

```ts
import { IsWorkingDay, AddWorkingDays, type TDayCalendar } from "@app/calendar/WorkingDays"

const Shift = (Day: string, By: number) => new Date(Date.parse(`${Day}T00:00:00Z`) + By * 86_400_000).toISOString().slice(0, 10)

export function RollToBankingDay(Cal: TDayCalendar, Day: string, Rule: "Following" | "Preceding" | "ModifiedFollowing") {
  const Step = (From: string, By: 1 | -1) => {
    let D = From
    for (let I = 0; !IsWorkingDay(Cal, D); I++) {
      if (I > 31) throw new AppError("CALENDAR_HAS_NO_WORKING_DAYS", 409)
      D = Shift(D, By)
    }
    return D
  }
  if (Rule === "Preceding") return Step(Day, -1)
  const Next = Step(Day, 1)
  return Rule === "ModifiedFollowing" && Next.slice(0, 7) !== Day.slice(0, 7) ? Step(Day, -1) : Next
}

export function ExpectedValueDate(Cal: TDayCalendar, LocalDay: string, LocalTime: string, CutOff: string, LagDays: number) {
  const Start = LocalTime >= CutOff || !IsWorkingDay(Cal, LocalDay) ? RollToBankingDay(Cal, Shift(LocalDay, 1), "Following") : LocalDay
  return AddWorkingDays(Cal, Start, LagDays).DueOn
}
```

`LocalDay` and `LocalTime` (`HH:MM`) come from the injected clock in the calendar's zone. Checked under Bun 1.4 with `IsWorkingDay` and `AddWorkingDays` copied from `working-days-holidays-calendar.md`: every dated row of the table above (Egyptian Friday–Saturday bank calendar with a 1 July holiday row, UAE Saturday–Sunday calendar, the October 2026 month-end case) and a calendar with no banking day throwing.

## Verify

- [ ] `[M]` Money dates (payout, refund arrival, settlement) read a bank or provider calendar id, never the company calendar.
- [ ] `[M]` A request at 15:00 Cairo with a 14:00 cut-off starts on the next banking day in a test run with `TZ=UTC`.
- [ ] `[S]` Each schedule stores its roll rule; month-end with `ModifiedFollowing` stays in the month.
- [ ] `[A]` A cross-border transfer date is open in both calendars.

## Pitfalls

- **Company calendar for bank dates** → "money arrives Saturday" promises that banks cannot keep → bank calendar.
- **Hard-coded Friday weekend** → wrong for UAE counterparties and after any weekend change → weekday rows per calendar.
- **Rolling forward across month end for salaries** → salaries paid in the next month → `ModifiedFollowing` where the owner requires it.

## Related

`backend/data/working-days-holidays-calendar.md` · `backend/data/time-zones.md` · `domains/fintech/payouts.md` · `domains/fintech/reconciliation.md` · `domains/hr/payroll-bank-files.md` · `domains/mena/multi-country-localisation.md`
