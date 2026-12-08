# Delivery assignment

- **Situation:** assigning orders or deliveries to our own drivers, dispatcher board, "two dispatchers assigned the same order", reassign to another driver, auto-assign the nearest driver, driver accepts or rejects a job.
- **Skip when:** every delivery goes to a third-party courier (`domains/commerce/shipping.md`, `domains/logistics/carrier-labels.md`); there are no drivers of our own.
- **Decision:** one delivery has at most one active assignment, enforced by a partial unique index and a guarded `UPDATE … WHERE "Status" = 'Unassigned'`; reassignment is a new assignment row that ends the old one in the same transaction, so the database, not the dispatcher screen, decides who won.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One dispatcher assigns by hand from a list |
| Standard | Several dispatchers, driver accept/reject, reassign, driver capacity |
| Advanced | Auto-assignment by distance and load, offers that expire, batching several drops per route |

## Rules

### Minimum — always, never cut

- Assigning is a conditional update: `UPDATE "Deliveries" SET "DriverId" = $d, "Status" = 'Assigned' WHERE "Id" = $id AND "TenantId" = $t AND "Status" = 'Unassigned' RETURNING`; no row → `409 ALREADY_ASSIGNED` (default code; keep the project's) with the current driver.
- The driver must belong to the same tenant, be `Active`, and have valid documents and an open shift (`domains/logistics/fleet-drivers.md`); checked in the same statement or transaction, not from the dispatcher's cached list.
- A driver sees and acts only on deliveries assigned to them; every driver endpoint filters by `DriverId = caller` and tenant (`backend/auth/rbac.md`).
- Assign, unassign and reassign need a server-checked dispatcher permission; ids are UUIDs validated at the edge, reasons ≤ 300 chars.
- Every assign, unassign and reassign writes a history row with actor and reason (`backend/data/audit-log.md`).

### Standard — adds

- `DeliveryAssignments(Id, DeliveryId, DriverId, Status, OfferedAt, AcceptedAt, EndedAt, EndReason)` with a partial unique index on `(TenantId, DeliveryId) WHERE "EndedAt" IS NULL`: two active assignments for one delivery cannot exist.
- Reassign in one transaction: end the current assignment with a guarded `UPDATE … WHERE "EndedAt" IS NULL AND "DriverId" = $old`, insert the new one. If the old driver already moved it to `PickedUp`, reassign is `409 DELIVERY_IN_PROGRESS` unless a supervisor forces a handover, which records both drivers.
- The dispatcher board sends the `Version` it saw; a stale version is `409 EDIT_CONFLICT` with the current state (`backend/data/concurrency.md`).
- Driver capacity (max open deliveries, max weight) is checked with a conditional increment on `Drivers.OpenCount`, never by counting in JS, and decremented in the same transaction when the delivery is delivered, failed, rejected or unassigned; the COD cash limit is checked the same way against expected cash and answers `409 DRIVER_CASH_LIMIT` (`domains/logistics/cod-settlement.md`).
- Rejecting a job ends the assignment with `EndReason = 'Rejected'` and returns the delivery to `Unassigned` in the same transaction; the same driver is not re-offered it automatically.
- Notify the driver after commit through the outbox (`domains/messaging/push.md`); a lost push never undoes the assignment.

### Advanced — adds

- Auto-assign offers a job to one driver at a time with `ExpiresAt` (default 30 s); a job expires unanswered offers and moves to the next candidate; accepting an expired offer is `409 OFFER_EXPIRED`.
- Candidate choice reads last known location newer than N minutes; drivers with stale location are skipped, not assumed nearby.
- Batching: a `Routes` row groups deliveries for one driver with a stop order; reassigning one stop removes it from the route, not the whole route.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two dispatchers assign the same delivery to different drivers within a second | First conditional update wins; second gets `409 ALREADY_ASSIGNED` with the winner's name; one assignment row active |
| Driver accepts an offer after the dispatcher reassigned it | Accept is a guarded update on the assignment `WHERE "EndedAt" IS NULL`; no row → `409 ASSIGNMENT_ENDED`, driver app removes the job |
| Reassign after the old driver scanned pickup | `409 DELIVERY_IN_PROGRESS`; supervisor handover records both drivers and who holds the parcel and the COD cash |
| Driver's shift ends with 3 open deliveries | Shift end is blocked or the deliveries return to `Unassigned` with reason `ShiftEnded`; never silently left on an off-duty driver |
| Driver suspended (document expired) while holding jobs | Open, not-yet-picked-up jobs return to `Unassigned`; picked-up ones stay and alert the supervisor |
| Driver id from another tenant sent by the dispatcher | The tenant-filtered driver update matches no row → `409 DRIVER_NOT_AVAILABLE`, the same answer as an unknown driver, so nothing leaks; no assignment |
| Assignment at 23:55 Cairo on the last day of a shift schedule | Shift validity checked on `timestamptz` against the shift's Cairo window, not the server's UTC date |
| Data at 100×: 50k open deliveries, 2k drivers, 30 assigns/s | Board reads keyset pages of 100 on index `(TenantId, ZoneId, Status, CreatedAt, Id)`, selecting only board columns; assignment touches two rows by primary key plus one `Shifts (TenantId, DriverId) WHERE "Status" = 'Open'` probe |
| Twice / parallel: the driver app retries "accept" after a timeout | The second accept finds the assignment already `Accepted` by this driver and returns 200 with the same state |
| Capacity 5, two assignments race for the fifth slot | Conditional increment `WHERE "OpenCount" < "MaxOpen"` lets one through; the other gets `409 DRIVER_NOT_AVAILABLE` (default code; keep the project's) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AssignDelivery(Ctx: TCtx, DeliveryId: string, DriverId: string, Now: Date) {
  RequirePermission(Ctx, "Dispatch.Assign")
  const { TenantId, UserId: ActorId } = Ctx
  return db.transaction(async (Tx) => {
    const [Driver] = await Tx.update(Drivers)
      .set({ OpenCount: sql`${Drivers.OpenCount} + 1` })
      .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId), eq(Drivers.Status, "Active"), lt(Drivers.OpenCount, Drivers.MaxOpen),
        sql`EXISTS (SELECT 1 FROM "Shifts" S WHERE S."DriverId" = ${Drivers.Id} AND S."TenantId" = ${TenantId} AND S."Status" = 'Open')`))
      .returning({ Id: Drivers.Id })
    if (!Driver) throw new AppError("DRIVER_NOT_AVAILABLE", 409)
    const [Delivery] = await Tx.update(Deliveries)
      .set({ DriverId, Status: "Assigned", Version: sql`${Deliveries.Version} + 1` })
      .where(and(eq(Deliveries.Id, DeliveryId), eq(Deliveries.TenantId, TenantId), eq(Deliveries.Status, "Unassigned")))
      .returning()
    if (!Delivery) throw new AppError("ALREADY_ASSIGNED", 409)
    await Tx.insert(DeliveryAssignments).values({ TenantId, DeliveryId, DriverId, Status: "Offered", OfferedAt: Now, AssignedBy: ActorId })
    await Tx.insert(Outbox).values({ TenantId, AggregateId: DeliveryId, Topic: "DriverAssigned", Payload: { DeliveryId, DriverId } })
    return Delivery
  })
}
```

A failed delivery update throws, which rolls back the capacity increment. `Status = 'Active'` covers documents because the daily job of `domains/logistics/fleet-drivers.md` suspends drivers with expired ones; the open-shift `EXISTS` sits in the same guarded statement. The partial unique index on active assignments is the second wall if a code path forgets the status guard.

Other stacks: the same two conditional updates in one transaction; Prisma `updateMany` and check `count`.

## Verify

- [ ] `[M]` 10 parallel assign calls for one delivery with 10 drivers: exactly one succeeds, nine get 409.
- [ ] `[M]` A driver cannot read or update a delivery assigned to another driver (404).
- [ ] `[S]` Reassign ends the old assignment and creates one new active row; the partial unique index rejects a manual second insert.
- [ ] `[S]` Driver at capacity cannot receive a sixth job under a concurrent test.
- [ ] `[A]` An offer not answered in 30 s moves to the next driver; a late accept gets 409.

## Pitfalls

- **Checking `DriverId IS NULL` in JS then updating** → two drivers drive to the same customer → status in the `WHERE`.
- **Reassign by overwriting `DriverId`** → no record of who held the parcel or the cash → assignment rows.
- **Driver list cached on the dispatcher screen** → assigning suspended drivers → validate at write time.

## Related

`domains/logistics/fleet-drivers.md` · `domains/logistics/tracking-status.md` · `backend/data/concurrency.md` · `backend/data/audit-log.md` · `backend/auth/rbac.md` · `domains/messaging/push.md`
