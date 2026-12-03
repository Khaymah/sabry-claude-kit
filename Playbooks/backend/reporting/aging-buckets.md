# Aging buckets

- **Situation:** any "how old is it" report: stock aging (slow-moving and dead stock), open tickets or requests by age, overdue tasks, unpaid bills by days overdue, "0–30 / 31–60 / 61–90 / 90+", aging as of month end, "the buckets don't add up to the total", aging in working days.
- **Skip when:** customer and supplier balances: receivables aging by due date and allocations is fully covered in `domains/accounting/accounts-receivable.md` (and payables in `domains/accounting/accounts-payable.md`); this file is the shared bucket mechanics and the other kinds of aging.
- **Decision:** an aging report is computed as of a stated date D (tenant zone, default today) from dated history, not current state: an item counts if it was open at the end of D, its age is the whole number of local days (or working days from the tenant calendar) between its named basis date and D, buckets are tenant configuration with contiguous integer bounds validated on save, and the buckets plus the total come from one grouped statement, so they always add up. Bucket bounds and labels are defaults when the project has none; the as-of rule, the tenant filter and buckets that cover every age exactly once are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Aging as of today with fixed buckets |
| Standard | Aging as of any past date, configurable buckets, working-day aging, layered stock aging |
| Advanced | Monthly aging snapshots and aging trends |

## Rules

### Minimum — always, never cut

- Each report names its basis date and shows it in the header: `ReceivedAt` of the stock layer, `CreatedAt` of a ticket, `DueDate` of a bill.
- Age is a local-date difference: `D − (Basis AT TIME ZONE Zone)::date` for timestamps, `D − Basis` for `date` columns; never `(now() − Basis) / 24 hours`.
- Items with age ≤ 0 (not yet due) are their own `Current` column, not the first bucket.
- Buckets are contiguous, non-overlapping integer ranges starting at 1, the last open-ended (default `1–30`, `31–60`, `61–90`, `91+`); a saved configuration with a gap or an overlap → `400 VALIDATION_FAILED`.
- "Open at D" comes from dates: created on or before D and closed after D (or not closed); a ticket closed on 15 April is open in an aging as of 31 March run in May.
- One statement returns bucket rows and the total (`GROUPING SETS`), per currency for money; quantities and money are never mixed in one total.
- Negative balances (stock below zero, unapplied credit) are a separate column, never netted into a bucket.
- Tenant and scope filter before grouping (`backend/auth/scoped-access.md`); the as-of date is a valid date not after today and at most 10 years back → else `400 VALIDATION_FAILED`.

### Standard — adds

- Stock aging is by remaining quantity per receipt layer, not by the product's first receipt: under FIFO the oldest layers are consumed first, so what remains is the newest (`domains/inventory/inventory-valuation.md`); under average cost, quantities are aged by layer and valued at the average cost as of D, and the header says which.
- Working-day aging (tickets, requests) counts days from the tenant calendar (`WorkingHours`, `Holidays` from `backend/workflows/sla-timers.md`); default weekend Friday and Saturday.
- Bucket configurations are versioned; an export records the configuration it used.
- Each bucket cell drills to its items with the same as-of rule (`backend/reporting/drill-down.md`).

### Advanced — adds

- Month-end aging snapshots (`backend/reporting/report-snapshots.md`) give the trend "share over 90 days" by month without recomputing history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bill due 30 April, aging as of 30 April | Age 0 → `Current`; as of 1 May → `1–30` |
| Ticket created 31 March 23:30 Cairo (21:30 UTC), aging as of 1 April | Basis local date 31 March; age 1 |
| Aging as of 31 March, run in May; ticket closed 15 April | Counted as open, in the bucket for its age on 31 March |
| Buckets `0–30`, `30–60` or `1–30`, `45–60` | `400 VALIDATION_FAILED` (overlap; gap) |
| 100 units received January, 50 in March, 120 sold, FIFO, as of 30 April | 30 units remain from the March layer, aged from the March date; nothing in the January layer |
| Stock of an item is −5 after an unposted receipt | Shown in the negative column with a warning; buckets hold only positive layers |
| Working-day aging: ticket opened Thursday, as of Sunday, weekend Friday–Saturday | 1 working day |
| Branch manager requests aging for another tenant's branch id | `404 BRANCH_NOT_FOUND` |
| `AsOf=2099-01-01` or `AsOf=1990-01-01` | `400 VALIDATION_FAILED` |
| Data at 100×: 1M open tickets | As of today: partial index `(TenantId, CreatedAt) WHERE "ClosedAt" IS NULL`; as of a past date: `(TenantId, CreatedAt)` with `"ClosedAt" IS NULL OR "ClosedAt" > D`; one grouped query either way |
| Twice / parallel: tickets close while the report runs | One statement reads one snapshot, so buckets always sum to the total shown |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const BucketsSchema = z.array(z.object({ Label: z.string().min(1).max(20), From: z.number().int().min(1).max(3650), To: z.number().int().min(1).max(3650).nullable() })).min(1).max(10)
  .refine((B) => B[0].From === 1 && B.every((X, I) => (I === B.length - 1 ? X.To === null : X.To !== null && X.To >= X.From && B[I + 1].From === X.To + 1)), { message: "Buckets must start at 1, be contiguous and end open" })

export async function TicketAging(Actor: TActor, AsOf: string, Buckets: z.infer<typeof BucketsSchema>, Zone: string) {
  const { End } = DayBounds(AsOf, Zone)
  const Ranges = sql.join(Buckets.map((B, I) => sql`(${I}::int, ${B.Label}::text, ${B.From}::int, ${B.To}::int)`), sql`, `)
  return ReportDb.execute<{ BucketNo: number | null; Label: string | null; Count: number; IsTotal: boolean }>(sql`
    WITH Open AS (
      SELECT (${AsOf}::date - ("CreatedAt" AT TIME ZONE ${Zone})::date) AS "Age"
      FROM "Tickets"
      WHERE ${InScope(Tickets, Actor.Scope)} AND "CreatedAt" < ${End} AND ("ClosedAt" IS NULL OR "ClosedAt" >= ${End})
    ), B("BucketNo", "Label", "From", "To") AS (VALUES ${Ranges}),
    Aged AS (
      SELECT CASE WHEN O."Age" <= 0 THEN -1 ELSE B."BucketNo" END AS "BucketNo",
        CASE WHEN O."Age" <= 0 THEN 'Current' ELSE B."Label" END AS "Label"
      FROM Open O LEFT JOIN B ON O."Age" BETWEEN B."From" AND coalesce(B."To", 2147483647)
    )
    SELECT "BucketNo", "Label", count(*)::int AS "Count", grouping("BucketNo") = 1 AS "IsTotal"
    FROM Aged GROUP BY GROUPING SETS (("BucketNo", "Label"), ())
    ORDER BY "BucketNo" NULLS LAST`)
}
```

`AsOf` is validated before this call (a date, not after today, at most 10 years back) and `Buckets` comes from the tenant's saved configuration parsed with `BucketsSchema`. Every bound travels as a parameter inside `VALUES`; nothing from the request reaches the SQL text. "Open at the end of D" uses the next local midnight (`DayBounds(AsOf).End`) for both creation and closing, so a ticket closed at 23:59 on D is closed at D. Buckets with no tickets are filled with zero by the caller from the configuration.

Other stacks: the same `VALUES` bucket join works from Prisma `$queryRaw` or Laravel `DB::select`; spreadsheet-style `IF` chains in SQL are replaced by the bucket table.

## Verify

- [ ] `[M]` The sum of bucket counts plus `Current` equals the total row for every fixture.
- [ ] `[M]` An aging as of a past date does not change when an item is closed later.
- [ ] `[M]` Saving buckets with a gap or an overlap is rejected.
- [ ] `[S]` FIFO stock aging puts remaining units in their receipt layer's bucket.
- [ ] `[S]` Working-day aging skips Fridays, Saturdays and holidays from the calendar.
- [ ] `[A]` Month-end aging snapshots chart the share over 90 days by month.

## Pitfalls

- **Aging from today's status for a past date** → historical aging changes after every closure → as-of from dates.
- **Hours ÷ 24** → an item created late at night is a day younger or older → local-date difference.
- **Stock aged by the product's first receipt** → fast sellers look like dead stock → layer aging.
- **Buckets as `IF` chains in each report** → overlapping edges, items in two buckets → one validated bucket table.

## Related

`domains/accounting/accounts-receivable.md` · `domains/inventory/inventory-valuation.md` · `backend/workflows/sla-timers.md` · `backend/reporting/drill-down.md` · `backend/reporting/report-snapshots.md` · `backend/data/time-zones.md`
