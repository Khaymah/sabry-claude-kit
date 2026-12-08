# Work orders and dispatch

- **Situation:** field service companies (صيانة تكييفات، اجهزة منزلية، مصاعد، مولدات، فلاتر مياه، كاميرات) taking calls by phone, WhatsApp or portal, opening a work order (امر شغل) for a customer site and device, dispatching technicians, the technician app sending "on the way", "arrived", working offline in basements, second visits after parts arrive, the customer cancelling while the technician is on the road, call-out fees.
- **Skip when:** repairs inside our own workshop with the device brought in (`domains/field-service/repair-shop-intake.md`, `domains/automotive/workshop-job-cards.md`); internal plant maintenance (`domains/manufacturing/maintenance-cmms.md`); residents' building tickets (`domains/real-estate/maintenance-requests.md`).
- **Decision:** a work order is the customer's problem (site, asset, type, priority, coverage) with its own guarded status machine; each trip is a `WorkOrderVisits` row with one technician, a time window and a forward-only status, and at most one live visit per work order (partial unique index); every app event is an append-only `VisitEvents` row unique per `ClientEventId` and moves the visit only forward by rank, never out of a final state; completion happens only through the signed service report. Statuses, ranks, fees and codes are defaults when the project has none; the owner's process wins, while the guarded transitions, the event key, technician scoping and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A dispatcher, a few technicians, work orders on a board, statuses typed by the dispatcher |
| Standard | Technician app with offline events, multi-visit work orders, call-out fees, live dispatch board |
| Advanced | Auto-assignment, customer tracking link, geofenced arrival, several branches and contractors |

## Rules

### Minimum — always, never cut

- `WorkOrders (TenantId, Number, CustomerId, SiteId, AssetId, ContractId, Type, Priority, Status, Coverage, ReportedAt, Version)`; `Number` from `DocumentCounters` / `NextNumber` (`WO-2026-000123`, `backend/data/ids-and-numbers.md`), taken last in the creating transaction.
- The site and asset are loaded with `TenantId` and must belong to the work order's customer; a foreign or mismatched id → `404 SITE_NOT_FOUND` / `404 ASSET_NOT_FOUND`.
- Work order status: `New → Scheduled → InProgress → (OnHoldParts | OnHoldCustomer) → InProgress → Completed → Closed`, plus `Cancelled` before `Completed`; each change is `UPDATE … WHERE "Status" = <expected> RETURNING`; an illegal move → `409 INVALID_TRANSITION` (`backend/workflows/state-machines.md`).
- Partial unique `WorkOrderVisits (TenantId, WorkOrderId) WHERE "Status" IN ('Unassigned','Scheduled','Dispatched','EnRoute','OnSite')`: a second live visit → `409 VISIT_ALREADY_OPEN`.
- A technician reads and posts events only for visits assigned to him (technician id from the session, never the body); another technician's or tenant's visit → `404 VISIT_NOT_FOUND`.
- Edits by dispatchers carry `Version`; a stale save → `409 EDIT_CONFLICT` with the current row (`backend/data/concurrency.md`).

### Standard — adds

- Visit ranks: `Unassigned 0 → Scheduled 1 → Dispatched 2 → EnRoute 3 → OnSite 4 → Completed | Incomplete 5`, `Cancelled` final. App events (`Dispatched` acknowledgement, `EnRoute`, `OnSite`) are applied with `WHERE "StatusRank" < $rank AND "Status" NOT IN (finals)`; `Departed` is stored for history and moves no status; a late or repeated event is stored and ignored for status (`domains/logistics/tracking-status.md`).
- `OccurredAt` comes from the device, clamped to the server time when more than 5 minutes ahead; both times are stored.
- `Completed` and `Incomplete` are set only by submitting the service report (`domains/field-service/service-reports-signature.md`); `Incomplete` carries an outcome (`NeedsParts`, `CustomerAbsent`, `NoAccess`, `NeedsQuote`) that moves the work order to the matching hold and lets the dispatcher open the next visit.
- First `OnSite` of a work order moves it `Scheduled → InProgress`; side effects (customer SMS "the technician arrived", SLA response stop) go through the Outbox keyed by the event (`architecture/events-side-effects.md`, `domains/field-service/sla-response-times.md`).
- Cancelling a work order with a visit `EnRoute` cancels the visit, notifies the technician in the app, and charges the call-out fee only if the owner's policy says so; `OnSite` cannot be cancelled, it ends as `Incomplete`.
- Call-out or inspection fee (رسوم المعاينة) on chargeable work orders is a line created at the first `OnSite`, waived by rule when the customer accepts the repair.
- A possible duplicate (same asset or site, same problem code, open in the last 7 days) is shown to the call-centre agent; linking is manual, never an automatic merge.
- The dispatch board updates by SSE `{ Type, EntityId, Version }` events (`backend/api/realtime-sse.md`).

### Advanced — adds

- Customer tracking link with technician name and ETA only, by an unguessable token, expiring at visit end (`domains/logistics/tracking-status.md`).
- Geofenced arrival suggests `OnSite` within 150 m of the site; the technician confirms (`mobile/background-location.md`).
- Subcontracted technicians see only the work orders given to their company.

## Edge cases

| Case | Expected behaviour |
|---|---|
| App sends `OnSite` (offline at 10:05) after the dispatcher already reset the visit to `Dispatched` at 10:10 | Event stored; rank 4 > 2, so the visit moves to `OnSite` with `OccurredAt` 10:05 |
| `EnRoute` arrives after `OnSite` (sync order) | Stored in history; status stays `OnSite` |
| App resends the same `ClientEventId` 3 times | One event row; the answer is the current visit |
| Customer cancels while the technician is `EnRoute` | Visit `Cancelled`, technician notified, fee per policy; a later `OnSite` from the app is stored and ignored (final state) |
| Technician posts an event for a colleague's visit, or another tenant's | `404 VISIT_NOT_FOUND` |
| Dispatcher opens a second visit while one is still `OnSite` | `409 VISIT_ALREADY_OPEN` |
| Device clock 2 hours ahead | `OccurredAt` clamped to server time; the original kept for audit |
| Same AC unit reported twice in 3 days | Agent sees the open work order and links the call to it; no automatic merge |
| Work order created with a site of another customer | `404 SITE_NOT_FOUND`, nothing created, no number consumed (rolled back) |
| Data at 100×: 3,000 visits a day, 400 technicians, board open on 30 screens | Board reads index `(TenantId, Status, WindowStart)` for today's Cairo day bounds; updates by SSE, no polling of full lists; `VisitEvents` (about 15k rows a day) stays one table on its unique `(TenantId, ClientEventId)` and `(VisitId, OccurredAt)`, since a month-partitioned table could not keep that unique key |
| Twice / parallel: two dispatchers cancel and reschedule the same work order at once | `Version` check: one wins, the other gets `409 EDIT_CONFLICT` with the current data |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Rank: Record<string, number> = { Dispatched: 2, EnRoute: 3, OnSite: 4, Departed: 0 }
const Finals = ["Completed", "Incomplete", "Cancelled"]

export async function ApplyVisitEvent(TenantId: string, TechnicianId: string, VisitId: string, Ev: { ClientEventId: string; Kind: string; OccurredAt: Date }, Now: Date) {
  const R = Rank[Ev.Kind]
  if (R === undefined) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Kind", Code: "invalid_enum" }])
  const At = Ev.OccurredAt.getTime() > Now.getTime() + 5 * 60_000 ? Now : Ev.OccurredAt
  return db.transaction(async (Tx) => {
    const [Visit] = await Tx.select({ Id: WorkOrderVisits.Id, WorkOrderId: WorkOrderVisits.WorkOrderId }).from(WorkOrderVisits)
      .where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, VisitId), eq(WorkOrderVisits.TechnicianId, TechnicianId)))
    if (!Visit) throw new AppError("VISIT_NOT_FOUND", 404)
    const Fresh = await Tx.insert(VisitEvents).values({ TenantId, VisitId, ClientEventId: Ev.ClientEventId, Kind: Ev.Kind, OccurredAt: At, ActorId: TechnicianId })
      .onConflictDoNothing().returning({ Id: VisitEvents.Id })
    if (Fresh.length && R > 0) {
      const [Moved] = await Tx.update(WorkOrderVisits).set({
        Status: Ev.Kind, StatusRank: R, Version: sql`${WorkOrderVisits.Version} + 1`,
        ArrivedAt: Ev.Kind === "OnSite" ? sql`COALESCE(${WorkOrderVisits.ArrivedAt}, ${At.toISOString()}::timestamptz)` : WorkOrderVisits.ArrivedAt,
      }).where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, VisitId), lt(WorkOrderVisits.StatusRank, R), not(inArray(WorkOrderVisits.Status, Finals))))
        .returning({ Version: WorkOrderVisits.Version })
      if (Moved && Ev.Kind === "OnSite") {
        await Tx.update(WorkOrders).set({ Status: "InProgress", Version: sql`${WorkOrders.Version} + 1` })
          .where(and(eq(WorkOrders.TenantId, TenantId), eq(WorkOrders.Id, Visit.WorkOrderId), eq(WorkOrders.Status, "Scheduled")))
      }
      if (Moved) await PublishChange(Tx, { TenantId, Type: "Visit", EntityId: VisitId, Version: Moved.Version, Audience: "Dispatch" })
    }
    const [Current] = await Tx.select().from(WorkOrderVisits).where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, VisitId)))
    return Current
  })
}
```

A `Date` inside a raw `sql` template is not serialised by the `postgres` driver (it throws `ERR_INVALID_ARG_TYPE`), hence the ISO string and cast; typed builders such as `lt(Column, Date)` map it themselves. A stale or repeated event returns `200` with the current visit, so the app stops retrying and redraws. Outbox rows for the arrival SMS and the SLA stop are written beside `PublishChange`, keyed by the event id. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16: `OnSite` then a late `EnRoute` leaves `OnSite`, and a replayed event id writes one row.

Other stacks: the same rank-guarded `UPDATE` and unique event key; mobile offline queues follow `mobile/offline-sync.md`.

## Verify

- [ ] `[M]` A technician cannot read or post to another technician's visit (`404`).
- [ ] `[M]` Two live visits for one work order are impossible (unique index), even in parallel.
- [ ] `[S]` Events replayed in reverse order end in the highest-rank status; final states never change.
- [ ] `[S]` Cancelling with the technician `EnRoute` notifies him once.
- [ ] `[A]` The tracking link stops working after the visit ends.

## Pitfalls

- **Visit status overwritten by the latest arriving event** → offline sync rewinds `OnSite` to `EnRoute` → rank guard.
- **Technician taps "Done" without a report** → no proof, no parts, disputes → completion only through the signed report.
- **One row for the whole job with technician columns** → second visits overwrite the first's times → a visit row per trip.
- **Auto-merging duplicate calls** → two different faults on one site lost → suggest, agent links.

## Related

`domains/field-service/technician-scheduling.md` · `domains/field-service/service-reports-signature.md` · `domains/field-service/sla-response-times.md` · `domains/logistics/tracking-status.md` · `backend/workflows/state-machines.md` · `mobile/offline-sync.md`
