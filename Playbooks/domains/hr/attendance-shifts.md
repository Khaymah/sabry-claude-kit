# Attendance and shifts

- **Situation:** check-in / check-out, fingerprint or face devices (ZKTeco and similar), mobile check-in, shifts and rosters, night shifts that cross midnight, late arrival and early leave, forgotten punches, "البصمة مش متسجلة", "الوردية الليلية اتحسبت يومين".
- **Skip when:** the project only imports a finished monthly attendance sheet from another system; then validate the import (`backend/files/import-export.md`) and start at `domains/hr/overtime.md` or `domains/hr/payroll-runs.md`.
- **Decision:** raw punches are append-only rows deduplicated by the device's own id; a derived `AttendanceDays` row per employee per **shift date** (the Africa/Cairo date the shift starts) is rebuilt by an idempotent job from the shift assigned on that date, so a 22:00–06:00 shift is one day, and lateness, early leave and missing punches come from versioned tenant rules. Grace minutes, matching windows and status names below are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One fixed shift, punches from one source, attendance shown but not deducted from pay |
| Standard | Several shifts or night shifts, devices plus mobile, lateness deductions or overtime feeding payroll |
| Advanced | Rotating rosters, split or flexible shifts, many branches and devices, anti buddy-punching |

## Rules

### Minimum — always, never cut

- `Punches (TenantId, EmployeeId, PunchedAt timestamptz, Source, DeviceId, ExternalId)` with unique `(TenantId, Source, ExternalId)`: a device re-sending its log inserts nothing new (`ON CONFLICT DO NOTHING`).
- Never update or delete a punch. A forgotten or wrong punch is a `PunchCorrections` row (requested time, reason, requester, approver, status); the day is recomputed from punches plus approved corrections.
- A shift template stores local `StartTime` and `EndTime` (`time`); `EndTime <= StartTime` means it ends the next calendar day. Instants are computed from the shift date and the tenant's IANA zone (`backend/data/time-zones.md`), never with a hard-coded `+02:00`.
- Web and mobile check-ins use the server's receive time; a client-sent time is ignored. Device punches keep the device time and store the device's measured clock offset.
- A day with an in-punch and no out-punch is `MissingOut`: never zero hours, never silently a full day. What it becomes after the correction deadline is a tenant policy.
- Every query and device endpoint resolves the tenant from the device key or session, then the employee by code inside that tenant (`backend/data/multi-tenancy.md`). Device keys travel in a header, are stored as a hash and compared by hash lookup, never in URLs or logs.
- Edge bounds on a device push: at most 5,000 rows, `ExternalId` ≤ 64 chars, `PunchedAt` within the last 31 days and not more than 5 minutes ahead of server time; a larger or out-of-range batch is 400, never partially trusted.

### Standard — adds

- Shift assignments carry `EffectiveFrom` / `EffectiveTo`; each shift date uses the assignment active on that date, so a mid-month change never rewrites past days.
- Punch matching: a punch belongs to the shift whose window `[Start − EarlyWindow, End + LateWindow]` contains it; if two windows overlap, the nearest scheduled boundary wins. Punches within a dedup window of each other (default 2 minutes) collapse into the first.
- Late minutes = first in − start, counted only when above `GraceMinutes`; whether a late arrival counts from the start or from the end of grace is a stated rule column. Early leave is symmetric. Rules have `EffectiveFrom`.
- `AttendanceDays` is upserted per `(TenantId, EmployeeId, ShiftDate)` (unique) by a job with that `singletonKey` on a queue created with a `singleton` or `exclusive` policy (`backend/reliability/background-jobs.md`); any new punch, correction, shift or holiday change enqueues the affected dates.
- Weekly off days and public holidays come from tenant calendar tables per year; a punch on a day without a shift is recorded as `WorkedOnOffDay` and routed to `domains/hr/overtime.md`.
- Once a payroll period is approved, its days are frozen; a later correction for that period becomes a payroll adjustment in the next run (`domains/hr/payroll-runs.md`).
- Approving corrections follows manager scope (`backend/auth/scoped-access.md`); nobody approves their own.

### Advanced — adds

- Flexible shifts: core hours plus a required daily duration; split shifts as two segments of one shift date.
- Mobile check-in requires a geofence or office network per branch, and a selfie stored privately when the owner asks for anti buddy-punching.
- Device health: a device silent for longer than its sync interval raises an alert, so a dead device is not read as a branch of absentees.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Shift 22:00–06:00 on Thursday; in 21:55 Thursday, out 06:05 Friday | One `AttendanceDays` row, `ShiftDate` = Thursday, worked 8 h 10 m; Friday has no partial day |
| The night Egypt moves clocks (summer time start or end) inside a night shift | Scheduled and worked minutes come from instants, so the shift is 7 h or 9 h; whether pay uses scheduled or actual is the tenant's stated rule |
| In-punch, no out-punch by the correction deadline | Status `MissingOut`, flagged on the manager's list; payroll applies the tenant's policy, never 0 or a full day by accident |
| Two in-punches 40 seconds apart (double tap on the device) | Collapsed inside the dedup window; the first is the check-in |
| Device syncs three days of punches late | Affected shift dates are recomputed; dates in an approved payroll period produce an adjustment for the next run instead |
| Arrival 09:14 with 15 grace minutes on a 09:00 shift; arrival 09:16 | 09:14 is on time; 09:16 is late by 16 or 1 minutes per the stored rule, never guessed |
| Employee moved from day to night shift on the 15th | Days up to the 14th keep the old shift; from the 15th the new one; past `AttendanceDays` unchanged |
| Mobile check-in from a phone whose clock is two hours off | Server receive time is used; the phone's time is stored only for diagnosis |
| Punch from a device key of tenant A carrying an employee code that exists only in tenant B | Rejected as unknown employee; no cross-tenant lookup |
| Data at 100×: 5,000 employees, 4 punches a day, five years (≈36M punches), devices pushing 50 batches/s at shift start | One multi-row insert per batch; recompute jobs enqueued in one batched outbox write per batch, deduplicated by `(EmployeeId, ShiftDate)` first; index `(TenantId, EmployeeId, PunchedAt)`; reports read `AttendanceDays` by `(TenantId, ShiftDate)`, never raw punches |
| Twice / parallel: the device pushes the same batch twice at once | Unique `(TenantId, Source, ExternalId)` keeps one copy; the recompute for each `(EmployeeId, ShiftDate)` is deduplicated by `singletonKey`, and a second run upserts the same row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Punches = pgTable("Punches", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  EmployeeId: uuid("EmployeeId").notNull(),
  PunchedAt: timestamp("PunchedAt", { withTimezone: true }).notNull(),
  Source: text("Source").notNull(),
  ExternalId: text("ExternalId").notNull(),
}, (T) => [
  uniqueIndex("PunchesExternal").on(T.TenantId, T.Source, T.ExternalId),
  index("PunchesEmployeeTime").on(T.TenantId, T.EmployeeId, T.PunchedAt),
])

const NextDate = (D: string) => new Date(Date.parse(`${D}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

export function ShiftWindow(ShiftDate: string, StartTime: string, EndTime: string, Zone: string) {
  const EndDate = EndTime <= StartTime ? NextDate(ShiftDate) : ShiftDate
  return { Start: fromZonedTime(`${ShiftDate}T${StartTime}`, Zone), End: fromZonedTime(`${EndDate}T${EndTime}`, Zone) }
}

export async function IngestPunches(TenantId: string, Source: string, Rows: { EmployeeId: string; PunchedAt: Date; ExternalId: string }[]) {
  if (Rows.length === 0) return
  if (Rows.length > 5_000) throw new AppError("BATCH_TOO_LARGE", 400)
  await db.transaction(async (Tx) => {
    const Inserted = await Tx.insert(Punches).values(Rows.map((R) => ({ ...R, TenantId, Source })))
      .onConflictDoNothing().returning({ EmployeeId: Punches.EmployeeId, PunchedAt: Punches.PunchedAt })
    const Keys = new Map<string, { EmployeeId: string; ShiftDate: string }>()
    for (const R of Inserted) for (const ShiftDate of CandidateShiftDates(R.PunchedAt)) Keys.set(`${R.EmployeeId}:${ShiftDate}`, { EmployeeId: R.EmployeeId, ShiftDate })
    await EnqueueMany(Tx, [...Keys].map(([Key, Data]) => ({ Name: "RecomputeAttendance", Data: { TenantId, ...Data }, SingletonKey: `Attendance:${Key}` })))
  })
}
```

`CandidateShiftDates` returns the punch's Cairo-local date and the day before. One outbox write covers the whole batch; the `AttendanceDays` unique key is the real guard, `SingletonKey` only saves work on a `singleton`/`exclusive` queue.

Other stacks: the same model; Luxon or `Temporal` instead of `date-fns-tz` for zone math.

## Verify

- [ ] `[M]` Re-posting the same device batch leaves the punch count unchanged.
- [ ] `[M]` A 22:00–06:00 shift produces one day with the start date; no code path uses a fixed UTC offset.
- [ ] `[S]` A correction approved for a date in an approved payroll period creates an adjustment, not an edit to that period.
- [ ] `[S]` Running the recompute job twice for one date gives identical rows.
- [ ] `[A]` A device that stops syncing raises an alert within its interval.

## Pitfalls

- **Grouping punches by their UTC or local calendar date** → night shifts split in two, half-days absent → group by shift date from the assignment.
- **Storing shift end as a duration from start** → DST nights end an hour off the posted schedule → store local start and end times.
- **Editing punches to fix mistakes** → no trail, disputes unprovable → correction rows with approver.
- **Pairing punches in/out by order only** → one missed punch flips every later pair → match by shift window.

## Related

`backend/data/time-zones.md` · `backend/reliability/background-jobs.md` · `backend/data/audit-log.md` · `domains/hr/overtime.md` · `domains/hr/payroll-runs.md` · `domains/booking/availability.md`
