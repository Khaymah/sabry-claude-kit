# Maintenance requests

- **Situation:** residents or renters open maintenance tickets (طلب صيانة / شكوى) for a unit or a common area: categories and priority, assigning technicians, SLA timers, waiting on the resident, photos, who pays (owner, renter, developer warranty, building fund), "الطلب مفتوح من اسبوع".
- **Skip when:** a generic support helpdesk with no units, technicians or costs; use the project's ticketing or a SaaS helpdesk.
- **Decision:** a ticket is a state machine with guarded transitions; SLA deadlines are computed at creation (and on priority change) from the category's targets in business hours of `Africa/Cairo`, pause only in `WaitingOnResident`, and are stored as the shared `SlaClocks` rows of `backend/workflows/sla-timers.md`, not recomputed on read; costs are line rows assigned to exactly one payer with a reason, and a charge to a renter or owner above the approval threshold needs an approval row. Categories, SLA targets, working hours and thresholds the owner states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One building, tickets logged by staff, no SLA |
| Standard | Residents' app or portal, technicians, SLA targets, cost allocation |
| Advanced | Many compounds, vendor contracts, preventive maintenance schedules, SLA penalties to vendors |

## Rules

### Minimum — always, never cut

- `Tickets (TenantId, UnitId | AreaId, Category, Priority, Status, ReportedBy, AssignedTo, Version)`; one of `UnitId` or `AreaId` is required (`CHECK`).
- A resident sees and opens tickets only for units he is linked to; the unit id from the request is checked against his memberships (`backend/auth/scoped-access.md`).
- Status: `Open → Assigned → InProgress → (WaitingOnResident) → Resolved → Closed`, plus `Cancelled`; changes are guarded `UPDATE … WHERE "Status" = <expected>`; illegal → `409`.
- Every status change, reassignment and cost line writes a history row (`backend/data/audit-log.md`).
- Photos go through `backend/files/uploads.md`; private, served by signed URL; at most 10 per ticket, 10 MB each.
- Only users with the technician role accept or work a ticket, and a technician accepts for himself (id from the session, never the body); assigning someone else needs the manager role.

### Standard — adds

- Clocks are `SlaClocks` rows (`backend/workflows/sla-timers.md`) with `EntityType = 'MaintenanceTicket'` and metrics `FirstResponse` and `Resolution`, started in the creating transaction from `SlaPolicies` per category and priority and the tenant's calendar (working days, Friday off, official holidays); screens read their stored `DueAt`.
- Pause: entering `WaitingOnResident` pauses both clocks and leaving it resumes them (`ResumeClock`). No other status pauses the clock; `Resolved` stops them.
- Breach is the shared job of `sla-timers.md`: a guarded `UPDATE … WHERE "Id" IN (SELECT "Id" … ORDER BY "DueAt" LIMIT 1000 FOR UPDATE SKIP LOCKED)` per batch sets `BreachedAt` once, and the escalation chain is notified once (`domains/messaging/notifications.md`).
- Reopen within N days (default 7) of `Resolved` returns the same ticket to `InProgress` with a `ReopenCount`; after that, a new ticket linked to the old one.
- Cost lines `TicketCosts (TenantId, TicketId, Kind, AmountMinor, Payer, Reason, ApprovedBy)`, `AmountMinor` a positive integer under the tenant's per-line ceiling; `Payer` in `Renter`, `Owner`, `Developer`, `BuildingFund`. Warranty: if `UnitHandoverDate + WarrantyMonths >= ReportedDate` (Cairo dates) and the category is covered, default payer is `Developer`.
- A charge to a renter or owner above the threshold stays `PendingApproval` until the payer or manager approves; approved charges become invoice lines or rent fees (`domains/real-estate/rent-collection.md`).
- Possible duplicates (same unit, same category, open, last 48 h) are shown to staff as a suggestion; merging is a manual action that links, never deletes.

### Advanced — adds

- Preventive maintenance: recurring schedules create tickets by a job with unique `(TenantId, ScheduleId, OccurrenceDate)`.
- Vendor SLA penalties are computed from stored breach data at month end, per vendor contract.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Urgent water leak reported Thursday 22:00, 4 business hours response, 24/7 category | `BusinessHoursOnly = false`: due Friday 02:00 Cairo time |
| Normal ticket Thursday 16:30, hours Sun–Thu 09:00–17:00, 4 business hours | Due Sunday 12:30; Friday and Saturday skipped |
| Ticket waiting on the resident for 2 days | Due times move by the paused business minutes; no breach during the pause |
| Priority raised from Normal to Urgent | Due times recomputed from creation time with the new targets; earlier breaches stay recorded |
| Handover 2024-03-10, 12-month warranty, reported 2025-03-10 | Covered (inclusive), default payer Developer; 2025-03-11 is not |
| Renter opens a ticket for a unit he no longer leases | `404` (not his unit, as for any foreign id, `backend/auth/rbac.md`); the lease must be active on the report date |
| Technician resolves with no cost lines on a chargeable category | Allowed; payer section stays empty; charge cannot be added after `Closed` without reopening |
| Data at 100×: 500,000 tickets, dashboard of open breaches | The open-clock partial index of `sla-timers.md` on `"DueAt"`; the breach job claims 1,000 clocks per statement; the dashboard joins open tickets to their `Resolution` clock by `(TenantId, EntityType, EntityId)` |
| Twice / parallel: two technicians press "accept" on the same ticket | Guarded `UPDATE … WHERE "Status" = 'Open' AND "AssignedTo" IS NULL`: one wins, the other gets 409 |
| Breach job runs twice | `BreachedAt IS NULL` in `WHERE`: one notification |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AcceptTicket(TenantId: string, TicketId: string, TechnicianId: string) {
  const [Row] = await db.update(Tickets)
    .set({ Status: "Assigned", AssignedTo: TechnicianId, AssignedAt: sql`now()`, Version: sql`${Tickets.Version} + 1` })
    .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, TicketId), eq(Tickets.Status, "Open"), isNull(Tickets.AssignedTo)))
    .returning()
  if (!Row) throw new AppError("TICKET_ALREADY_TAKEN", 409)
  return Row
}

export async function ResumeFromResident(Tx: TTx, TenantId: string, TicketId: string, Cal: TCalendar, Now: Date) {
  const [T] = await Tx.update(Tickets).set({ Status: "InProgress", Version: sql`${Tickets.Version} + 1` })
    .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, TicketId), eq(Tickets.Status, "WaitingOnResident"))).returning({ Id: Tickets.Id })
  if (!T) throw new AppError("TICKET_NOT_PAUSED", 409)
  const Clocks = await Tx.select({ Id: SlaClocks.Id }).from(SlaClocks)
    .where(and(eq(SlaClocks.TenantId, TenantId), eq(SlaClocks.EntityType, "MaintenanceTicket"), eq(SlaClocks.EntityId, TicketId), isNotNull(SlaClocks.PausedAt), isNull(SlaClocks.StoppedAt)))
    .orderBy(SlaClocks.Id)
  for (const C of Clocks) await ResumeClock(Tx, TenantId, C.Id, Cal, Now)
}
```

`TCalendar` and `ResumeClock` are those of `backend/workflows/sla-timers.md` (the calendar in `Africa/Cairo` local time is the only place that knows working hours and holidays); a ticket has at most two clocks, so the loop is bounded.

## Verify

- [ ] `[M]` A resident cannot read or create a ticket for another unit (404).
- [ ] `[S]` Due-time tests across Friday, an official holiday and a DST change in Cairo.
- [ ] `[S]` Pausing and resuming shifts due times by exactly the paused business minutes.
- [ ] `[S]` A renter charge above the threshold is not billable before approval.
- [ ] `[A]` Preventive schedule job run twice creates one ticket per occurrence.

## Pitfalls

- **SLA computed on read with `now()`** → dashboard and reports disagree → store due times.
- **Calendar hours in UTC** → due times shift by 2–3 hours → Cairo local calendar.
- **Free-text payer** → costs not chargeable or charged twice → one payer enum per line.
- **Auto-merging duplicates** → two different leaks lost as one → suggest, staff links.

## Related

`backend/data/time-zones.md` · `backend/auth/scoped-access.md` · `backend/files/uploads.md` · `domains/messaging/notifications.md` · `domains/real-estate/handover-snagging.md` · `domains/real-estate/rent-collection.md`
