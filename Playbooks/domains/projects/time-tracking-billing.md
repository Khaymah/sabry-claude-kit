# Time tracking and billing clients by the hour

- **Situation:** start/stop timers on tasks, a timer left running overnight, billing clients from tracked hours (time and materials), rounding to 6 or 15 minutes, a not-to-exceed cap, monthly retainers of prepaid hours, writing time down before invoicing, "these hours were already invoiced", realisation reports (what we billed vs what the time was worth).
- **Skip when:** weekly timesheet entry, approval, rates stamped at approval and the invoiced lock (`domains/hr/project-timesheets.md` owns them and this file builds on them); fixed-fee projects billed by milestones (`domains/projects/milestone-billing.md`).
- **Decision:** a timer is one `RunningTimers` row per user started and stopped by the server clock; stopping deletes it and writes time entries split at the tenant's local midnight (at most 16 hours, longer timers are capped and flagged) through the timesheet path; billing claims approved, billable, uninvoiced entries onto a draft invoice by a conditional update, computes each line from the stamped rate and the agreement's rounding increment in integer minor units, and a not-to-exceed cap or retainer balance is consumed by a guarded relative update, never by a check in code. Rounding, caps, statuses and codes are defaults when the project has none and the client agreement wins; billed-once entries, integer money, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Timers that create entries; invoices from approved billable hours |
| Standard | Billing agreements with rounding, minimums, caps and retainers; write-downs with reasons; realisation |
| Advanced | Several rate cards per client and role, multi-currency agreements, client portal approval of pre-bills |

## Rules

### Minimum — always, never cut

- `RunningTimers(TenantId, UserId, ProjectId, TaskId, StartedAt)` with primary key `(TenantId, UserId)`: one running timer per user; starting a new one stops the previous one in the same transaction.
- `StartedAt` and the stop time are the database's `now()`, never a client timestamp; edits to the result go through the normal entry edit while the timesheet is `Draft`.
- Stop splits the interval at local midnight in the tenant zone (`backend/data/time-zones.md`, DST-safe) and adds one entry per work date through the timesheet's `AddEntry` (24-hour cap per day, project open, membership, `409 TIMESHEET_NOT_DRAFT`); zero-minute parts are dropped.
- A timer running 16 hours is capped at 16 hours and its entries flagged `NeedsReview`; a job stops such timers so forgotten ones never create three-day entries.
- Invoicing claims entries with `UPDATE "TimeEntries" SET "InvoiceId" = $i WHERE "TenantId" = $t AND "ProjectId" = $p AND "Billable" AND "ApprovedAt" IS NOT NULL AND "InvoiceId" IS NULL AND "WorkDate" < $periodEnd RETURNING …`; only returned rows become lines, so an entry lands on one invoice.
- Line amount = `BilledMinutes × BillRateMinor / 60`, half-up once per entry (`backend/data/money.md`), with the rate stamped at approval; non-billable entries are never invoiced, even at zero.

### Standard — adds

- `BillingAgreements(TenantId, ProjectId, Model, RoundingMinutes, MinimumMinutes, CapMinor, BilledToDateMinor, RetainerMinutes, Currency)`, models `TimeAndMaterials | NotToExceed | Retainer`; terms come from the signed client contract (`domains/procurement/contract-lifecycle.md`).
- `BilledMinutes` rounds each entry up to the agreement's increment (none by default), then applies the minimum; the raw minutes stay on the entry, the billed minutes and amount on the invoice line.
- Not-to-exceed: `UPDATE "BillingAgreements" SET "BilledToDateMinor" = "BilledToDateMinor" + $a WHERE … AND "BilledToDateMinor" + $a <= "CapMinor"`; time beyond the cap is written down to the cap on the draft (recorded, visible) or held for a client change order, never silently dropped.
- Retainer: each month's prepaid minutes are consumed first, the overage billed at the stamped rate; unused minutes expire or roll over only as the agreement says, stored per month.
- A reviewer may write a draft line down or up with a reason; write-downs above the owner's threshold go through `backend/workflows/approvals.md`. Realisation = billed ÷ standard value per project and person.
- Voiding a draft releases its entries (`InvoiceId = NULL`) in the same transaction; once issued, entries are locked (`409 ENTRY_INVOICED`) and corrections follow the timesheet's reversing-entry rule and a credit note (`domains/accounting/credit-notes.md`).
- VAT is added on the invoice from the dated rate (`domains/billing/vat-egypt.md`); the invoice number comes from `NextNumber` at issue, not at draft.

### Advanced — adds

- Rate cards per client and role, effective-dated (`backend/data/effective-dating.md`), stamped at approval like the default rate.
- Pre-bills shared with the client for approval before issue; client comments become write-downs with their reason.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Timer 23:30 → 00:45 Cairo | Two entries: 30 minutes on day 1, 45 on day 2 |
| Timer 22:00 → 03:00 across the spring DST change | 4 real hours: 120 minutes on each date, not 300 |
| Timer started Monday 08:00, stopped Wednesday | Capped at 16 hours, entries flagged `NeedsReview`; the job would have stopped it at 00:00 Tuesday |
| Start a timer while another runs | Previous stopped and written first, then the new one starts; one row per user |
| Stop pressed twice | Second finds no `RunningTimers` row → `200 { Stopped: false }`; no duplicate entries |
| 7-minute entry, increment 6, minimum 15 | Billed 15 minutes; raw 7 kept on the entry |
| 37 minutes at 1,500.00/hour | 925.00 (`92500` piasters) |
| Cap 100,000.00, 98,000.00 billed, new lines worth 5,000.00 | 2,000.00 billed, 3,000.00 shown as written down to the cap, or held for a change order |
| Entry of another tenant's project claimed via a forged project id | `404 PROJECT_NOT_FOUND`; the claim's tenant filter matches nothing |
| Data at 100×: 6M entries, monthly invoicing of 2,000 projects | Claim uses index `("TenantId", "ProjectId", "WorkDate") WHERE "InvoiceId" IS NULL AND "Billable"`; lines grouped in SQL by task or person; one project per transaction |
| Twice / parallel: two users generate the same project's invoice | The conditional claim: each entry lands on one draft; the other draft gets only what is left (often nothing, then it is discarded) |
| Twice / parallel: two drafts consume the last 10,000.00 of a cap | Guarded update on `BilledToDateMinor`: one fits, the other writes the excess down |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StopTimer(Ctx: TCtx) {
  return db.transaction(async (Tx) => {
    const Parts = await Tx.execute<{ ProjectId: string; TaskId: string | null; WorkDate: string; Minutes: number; AutoCapped: boolean }>(sql`
      WITH T AS (
        DELETE FROM "RunningTimers" WHERE "TenantId" = ${Ctx.TenantId} AND "UserId" = ${Ctx.UserId}
        RETURNING "ProjectId", "TaskId", "StartedAt", LEAST(now(), "StartedAt" + interval '16 hours') AS "StoppedAt"
      )
      SELECT T."ProjectId", T."TaskId", D::date::text AS "WorkDate",
        round(extract(epoch FROM LEAST(T."StoppedAt", (D + interval '1 day') AT TIME ZONE ${Ctx.Zone}) - GREATEST(T."StartedAt", D AT TIME ZONE ${Ctx.Zone})) / 60)::int AS "Minutes",
        T."StoppedAt" - T."StartedAt" >= interval '16 hours' AS "AutoCapped"
      FROM T, generate_series((T."StartedAt" AT TIME ZONE ${Ctx.Zone})::date::timestamp, (T."StoppedAt" AT TIME ZONE ${Ctx.Zone})::date::timestamp, interval '1 day') AS D`)
    if (Parts.length === 0) return { Stopped: false }
    for (const P of Parts.filter((X) => X.Minutes > 0)) {
      await AddTimerEntry(Tx, Ctx, { ProjectId: P.ProjectId, TaskId: P.TaskId, WorkDate: P.WorkDate, Minutes: P.Minutes, Billable: true, NeedsReview: P.AutoCapped })
    }
    return { Stopped: true, Entries: Parts.filter((X) => X.Minutes > 0).length }
  })
}

export function BilledLine(Minutes: number, RateMinor: bigint, RoundingMinutes: number, MinimumMinutes: number) {
  const Rounded = RoundingMinutes > 0 ? Math.ceil(Minutes / RoundingMinutes) * RoundingMinutes : Minutes
  const BilledMinutes = Math.max(Rounded, MinimumMinutes)
  return { BilledMinutes, AmountMinor: (BigInt(BilledMinutes) * RateMinor + 30n) / 60n }
}
```

`AddTimerEntry` finds or creates the employee's timesheet for the week of `WorkDate` and runs the same checks and insert as the timesheet's `AddEntry` (`project-timesheets.md`) on this `Tx`, not in a transaction of its own, so the 24-hour cap, the `Draft` check and project membership hold for timer entries too; any failure rolls the stop back and the timer keeps running. The `DELETE … RETURNING` makes a double stop harmless. Each date's minutes are rounded on their own, so a split total can differ from the unsplit interval by a minute. Ran on PostgreSQL 16: 23:30 → 00:45 gives 30 + 45; 22:00 → 03:00 over the 24 April 2026 DST change gives 120 + 120; a parallel double stop gives one set of entries.

## Verify

- [ ] `[M]` A timer across local midnight produces two entries whose dates follow Africa/Cairo, including on DST change days.
- [ ] `[M]` Stopping twice in parallel creates one set of entries.
- [ ] `[M]` Two parallel invoice drafts for one project never share an entry.
- [ ] `[S]` 7 minutes with increment 6 and minimum 15 bills 15; the entry still shows 7.
- [ ] `[S]` A not-to-exceed cap is never passed by parallel drafts; the excess appears as a write-down.
- [ ] `[A]` A rate-card change after approval does not change approved entries' rates.

## Pitfalls

- **Client-side timer timestamps** → hours inflated by a wrong device clock → server `now()`.
- **One entry dated the start day for an overnight timer** → wrong day totals, wrong payroll day → split at local midnight.
- **Rounding applied to stored minutes** → payroll and utilisation inflated → round only on the invoice line.

## Related

`domains/hr/project-timesheets.md` · `domains/projects/milestone-billing.md` · `domains/accounting/credit-notes.md` · `backend/data/time-zones.md` · `backend/data/money.md` · `domains/billing/vat-egypt.md`
