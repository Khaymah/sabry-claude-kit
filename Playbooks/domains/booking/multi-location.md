# Multi-location booking

- **Situation:** a clinic, salon, gym or court chain with several branches (فروع): the customer picks a branch, a doctor works in Maadi on Saturday and in Zayed on Sunday, each branch with its own rooms, hours, holidays, prices and cancellation rules, a branch in Riyadh or Dubai, a branch manager who must see only his branch, moving a booking to another branch, closing a branch.
- **Skip when:** one location only; each branch is a separate tenant with nothing shared (then plain `domains/booking/availability.md` per tenant).
- **Decision:** rooms and equipment belong to one location, while a staff member is one resource across all locations whose presence is defined by `StaffLocationShifts` rows that cannot overlap (exclusion constraint), so the booking constraint on the staff resource stops the same person being booked in two branches at once; a booking stores its `LocationId` and is accepted only if a shift at that location covers it, checked in the same transaction with the shift row locked. Location settings (zone, hours, holidays, prices, policy) override tenant defaults and are snapshotted on the booking. Names, override order and codes are the owner's or the project's when stated; the constraints, the shift lock and the location scope are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three branches, staff fixed to one branch |
| Standard | Staff rotating between branches, per-branch prices, holidays and policies, branch-scoped managers |
| Advanced | Branches in several time zones, travel time between branches, moving bookings across branches, nearest-branch search |

## Rules

### Minimum — always, never cut

- `Locations (TenantId, Name, TimeZone, Status)`; `Resources.LocationId` is required for rooms, chairs, courts and devices; staff resources have no fixed location.
- `StaffLocationShifts (TenantId, StaffId, LocationId, StartsAt, EndsAt)` with `EXCLUDE USING gist ("TenantId" WITH =, "StaffId" WITH =, tstzrange("StartsAt", "EndsAt", '[)') WITH &&)` (`btree_gist`): one person, one place at a time.
- Bookings carry `LocationId`; a booking with staff is accepted only if a shift of that staff at that location covers `[OccupiedFrom, OccupiedUntil)`, checked in the insert transaction with the shift row locked `FOR SHARE`; else `409 STAFF_NOT_AT_LOCATION`.
- The location of every resource and service in a request is verified against the booking's location on the server; a room of branch A in a branch B booking → `409 RESOURCE_WRONG_LOCATION`; another tenant's location id → `404`.
- Branch users act only on their allowed locations (`backend/auth/scoped-access.md`): every query, update and report filters `LocationId IN (allowed)`; a booking of another branch is `404`, never `403`.

### Standard — adds

- Settings resolve location override → tenant default: hours, holidays (`backend/data/working-days-holidays-calendar.md` per location), price, deposit and cancellation policy; the resolved values are snapshotted on the booking.
- Each location has its own `TimeZone` (default `Africa/Cairo`); slots, cut-offs, reminders and "today" in reports use the booking's location zone (`backend/data/time-zones.md`), never the server's or the tenant's head office.
- Shrinking or deleting a shift locks it `FOR UPDATE` and is refused with `409 SHIFT_HAS_BOOKINGS` while held or confirmed bookings of that staff at that location fall outside the new range; staff resolve them first.
- Moving a booking to another branch is one `UPDATE` of `LocationId`, resources and range on the same row, re-checking the target shift and constraints; price and policy are re-quoted only by the owner's rule, shown before confirming.
- Closing a location sets `Status = 'Closing'`: no new bookings; future bookings are listed for explicit move or business cancellation (`domains/booking/cancellations.md`), never cancelled silently.

### Advanced — adds

- Travel time: shifts of one staff at different locations on the same day must be separated by `Locations` travel minutes; enforced when inserting a shift by locking that staff's shifts of the day.
- Nearest branch for the customer uses `domains/maps/geocoding-distance.md`; the customer still chooses, the server never silently switches branches.
- Cross-branch reports group by `LocationId` and the location's local business date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Doctor's Saturday shift is in Maadi; customer books him in Zayed on Saturday | `409 STAFF_NOT_AT_LOCATION`; Zayed's slot list never offered it |
| Admin schedules the doctor in Maadi 10–14 and Zayed 13–17 the same day | Second shift insert hits `23P01` → `409 SHIFT_OVERLAP` |
| Shift cut from 10–18 to 10–14 with a 15:00 booking | `409 SHIFT_HAS_BOOKINGS` listing the booking ids; nothing changes |
| Booking inserted while the shift is being shortened | Booking holds `FOR SHARE`, the edit waits for `FOR UPDATE`; the edit then sees the booking and is refused |
| Riyadh branch at 18:00 local, owner in Cairo | Stored in UTC; slots and reminders in `Asia/Riyadh`; the Cairo dashboard shows the branch label with its zone |
| Room of the Maadi branch posted in a Zayed booking | `409 RESOURCE_WRONG_LOCATION` |
| Maadi manager opens a Zayed booking id from a shared link | `404 BOOKING_NOT_FOUND`; the location scope is in the `WHERE` |
| Branch holiday on Eid only in Alexandria | Holiday row on that location; other branches stay open |
| Data at 100×: 120 branches, 3,000 staff, 2M bookings a month | Shifts indexed by the gist constraint and `(TenantId, LocationId, StartsAt)`; slot queries load shifts for the requested location and day range with one query, then bookings with `inArray` of those staff |
| Twice / parallel: two branches book the same doctor at overlapping times | The doctor is one resource: the booking constraint lets one commit, the other gets `409 SLOT_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function BookAtLocation(Ctx: TStaffCtx, Input: TSlotPlan & { LocationId: string; CustomerId: string; PriceMinor: bigint; Currency: string }) {
  if (!Ctx.LocationIds.includes(Input.LocationId)) throw new AppError("LOCATION_NOT_FOUND", 404)
  try {
    return await db.transaction(async (Tx) => {
      const [Shift] = await Tx.select({ Id: StaffLocationShifts.Id }).from(StaffLocationShifts)
        .where(and(eq(StaffLocationShifts.TenantId, Ctx.TenantId), eq(StaffLocationShifts.StaffId, Input.ResourceId), eq(StaffLocationShifts.LocationId, Input.LocationId),
          lte(StaffLocationShifts.StartsAt, Input.OccupiedFrom), gte(StaffLocationShifts.EndsAt, Input.OccupiedUntil)))
        .for("share")
      if (!Shift) throw new AppError("STAFF_NOT_AT_LOCATION", 409)
      const [Row] = await Tx.insert(Bookings).values({
        TenantId: Ctx.TenantId, Kind: "Booking", LocationId: Input.LocationId, ResourceId: Input.ResourceId, ServiceId: Input.ServiceId, CustomerId: Input.CustomerId,
        StartsAt: Input.StartsAt, EndsAt: Input.EndsAt, OccupiedFrom: Input.OccupiedFrom, OccupiedUntil: Input.OccupiedUntil,
        Status: "Confirmed", PriceMinor: Input.PriceMinor, DepositMinor: 0n, PaidMinor: 0n, Currency: Input.Currency, CreatedBy: Ctx.UserId,
      }).returning()
      return Row
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("SLOT_TAKEN", 409)
    throw Err
  }
}

export async function ShrinkShift(Ctx: TStaffCtx, ShiftId: string, NewStartsAt: Date, NewEndsAt: Date) {
  return db.transaction(async (Tx) => {
    const [S] = await Tx.select().from(StaffLocationShifts)
      .where(and(eq(StaffLocationShifts.TenantId, Ctx.TenantId), eq(StaffLocationShifts.Id, ShiftId), inArray(StaffLocationShifts.LocationId, Ctx.LocationIds))).for("update")
    if (!S) throw new AppError("SHIFT_NOT_FOUND", 404)
    const Outside = await Tx.select({ Id: Bookings.Id }).from(Bookings)
      .where(and(eq(Bookings.TenantId, Ctx.TenantId), eq(Bookings.ResourceId, S.StaffId), eq(Bookings.LocationId, S.LocationId), inArray(Bookings.Status, ["Held", "Confirmed"]),
        lt(Bookings.OccupiedFrom, S.EndsAt), gt(Bookings.OccupiedUntil, S.StartsAt), or(lt(Bookings.OccupiedFrom, NewStartsAt), gt(Bookings.OccupiedUntil, NewEndsAt))))
      .limit(50)
    if (Outside.length) throw new AppError("SHIFT_HAS_BOOKINGS", 409, { BookingIds: Outside.map((B) => B.Id) })
    await Tx.update(StaffLocationShifts).set({ StartsAt: NewStartsAt, EndsAt: NewEndsAt })
      .where(and(eq(StaffLocationShifts.TenantId, Ctx.TenantId), eq(StaffLocationShifts.Id, ShiftId)))
  })
}
```

The `FOR SHARE` on the shift and the `FOR UPDATE` in `ShrinkShift` serialise a booking against a shift edit; two bookings share the lock and still race only on the booking constraint. Range, service and price come from the location's resolved settings before this call; the room resource, when the service needs one, is inserted in the same transaction after checking its `LocationId`.

## Verify

- [ ] `[M]` The same staff cannot hold overlapping shifts in two branches (database error, mapped to 409).
- [ ] `[M]` A branch manager gets 404 for every read and write on another branch's booking.
- [ ] `[S]` A booking racing a shift shrink ends with either the booking refused or the shrink refused, never both committed.
- [ ] `[S]` A Riyadh branch shows slots and sends reminders in `Asia/Riyadh`.
- [ ] `[A]` Shifts in two branches on one day closer than the travel time are refused.

## Pitfalls

- **One staff resource per branch** → the same doctor booked in two branches at once → one resource, shifts per location.
- **Tenant-wide zone** → a Gulf branch's slots shifted by an hour or two → zone per location.
- **Deleting shifts with bookings inside** → bookings with nobody to serve them → refuse while bookings fall outside.

## Related

`domains/booking/availability.md` · `domains/booking/double-booking.md` · `domains/booking/staff-resources-skills.md` · `backend/auth/scoped-access.md` · `backend/data/time-zones.md` · `backend/data/working-days-holidays-calendar.md`
