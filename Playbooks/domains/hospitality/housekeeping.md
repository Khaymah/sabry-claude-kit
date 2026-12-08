# Hotel housekeeping and room status

- **Situation:** housekeeping (الهاوس كيبنج): room status board, dirty/clean/inspected, attendants updating rooms from their phones, daily cleaning lists for departures and stay-overs, supervisor inspection, out-of-order rooms for maintenance, "الاوضة مكتوبة نضيفة وهي لسه متوسخة", discrepancies between the front desk and the floor, do-not-disturb.
- **Skip when:** the PMS's own housekeeping module is used and we only show its statuses. Maintenance work orders themselves: a ticketing tool; this file covers only the room's sellability.
- **Decision:** a room has two independent statuses: occupancy, derived from in-house room assignments and never typed by housekeeping, and housekeeping status (`Dirty`, `Clean`, `Inspected`, `Pickup`), changed only by guarded transitions with a `Version` and a per-transition permission; out-of-order periods are `RoomAssignments` rows (so the room-overlap constraint keeps guests out) that also raise `RoomTypeInventory.OutOfOrder` for each date in the same transaction; daily tasks are generated once per business date after night audit with a unique key. Status names, permissions and codes the owner or project already uses win; derived occupancy, guarded transitions and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Small hotel, one supervisor updates statuses on a screen |
| Standard | Attendants on phones, inspection step, daily task lists, out-of-order rooms |
| Advanced | Large resort, live board for hundreds of rooms, workload credits, offline phones |

## Rules

### Minimum — always, never cut

- `Rooms.HkStatus` is one of `Dirty`, `Clean`, `Inspected`, `Pickup` (a light touch-up of an inspected room); `Rooms.Occupancy` (`Vacant`/`Occupied`) is set only by check-in, check-out and room moves (`domains/hospitality/check-in-check-out.md`).
- Every status change locks the room row (`FOR UPDATE`, tenant and property filter), then checks `Version` and the allowed-from list before updating; a stale version → `409 EDIT_CONFLICT` with the current row; a transition not allowed → `409 HK_TRANSITION_NOT_ALLOWED`.
- Allowed transitions and who may make them are data: attendant `Dirty|Pickup → Clean`, supervisor `Clean → Inspected` and `Inspected → Pickup`; check-out sets `Dirty`. A missing permission → `403`.
- Housekeeping users see room number, statuses, arrival/departure/VIP/DND flags and notes only, never guest names beyond what the owner allows, IDs, phone numbers or folios (`security/personal-data.md`).
- Queries filter `TenantId` and the user's properties; a room of another property or tenant → `404 ROOM_NOT_FOUND`.

### Standard — adds

- Out of order (OOO, not sellable: broken AC, renovation) = a `RoomAssignments` row with `Status = 'OutOfOrder'`, `ReservationId` null, a reason and dates, plus `"OutOfOrder" = "OutOfOrder" + 1` on the room type's inventory for each date, in one transaction. A guest assignment overlapping it → `409 ROOM_UNAVAILABLE`; inventory with no free room → `409 CAPACITY_BELOW_SOLD`. Ending it early ends the row and decrements the remaining dates.
- Out of service (OOS: short fix, still sellable) only blocks assignment for the day; inventory unchanged.
- After night audit rolls the date, one statement generates `HousekeepingTasks (PropertyId, BusinessDate, RoomId, Kind, AttendantId, Status)` from in-house assignments: departing today → `Departure`, staying → `Stayover`, arriving today with a non-ready room → `ArrivalPriority`; unique `(TenantId, RoomId, BusinessDate, Kind)` so a rerun adds nothing. Stay-over rooms become `Dirty` in the same step.
- A check-out during the day upgrades that room's `Stayover` task to `Departure` (upsert on the unique key).
- Discrepancies: the attendant reports what they see (`Vacant`, `Occupied`, `Luggage`); a mismatch with occupancy creates a `RoomDiscrepancies` row for the front desk (a guest who left without checking out, or someone sleeping in a "vacant" room). Occupancy is never changed by the report.
- DND and "service refused" are task states with a time, so the report shows rooms not serviced and why.
- Status changes are audited (who, from, to, when) (`backend/data/audit-log.md`).

### Advanced — adds

- The board is pushed through `backend/api/realtime-sse.md` (`{ Type: "RoomStatus", EntityId, Version }`); clients refetch the room, never trust the event body.
- Workload: room credits per kind (departure 1.5, stay-over 1) and sections per attendant; assignment balances credits in one batch update.
- Phones offline in basements queue changes with the `Version` they saw; on reconnect a stale change gets `409` and the app shows the newer status instead of overwriting it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attendant marks Clean while the supervisor's screen still shows Dirty and they mark Inspected | Supervisor's update has the old `Version` and `Clean` is required first → `409 EDIT_CONFLICT` with the current row; nothing overwritten |
| Supervisor sets a `Dirty` room straight to `Inspected`; an attendant without `HkInspect` tries the same | Supervisor: `409 HK_TRANSITION_NOT_ALLOWED` with the current row; attendant: `403` before any read |
| OOO on room 412 for 3 nights, a future arrival already assigned to it | `23P01` → `409 ROOM_UNAVAILABLE`; the desk moves that reservation first, then OOO succeeds |
| OOO for 10 rooms of a type when only 6 are unsold on a date | `CHECK` fails → `409 CAPACITY_BELOW_SOLD { Dates }`; no OOO rows, no inventory change |
| Guest checks out at 11:00 from a room whose stay-over was already cleaned | Task becomes `Departure`, room `Dirty`; the attendant sees it at the top of the list |
| Attendant reports "vacant, no luggage" for an occupied room | `RoomDiscrepancies` row (possible skip); front desk calls the guest; occupancy and folio untouched |
| Housekeeping app requests `/rooms/412?include=guest` or a room id of another property | The response has no guest fields; the foreign room → `404 ROOM_NOT_FOUND` |
| Data at 100×: 2,000-room resort, 300 phones refreshing the board | SSE events plus one indexed query `(TenantId, PropertyId, BusinessDate, AttendantId)` per refetch; no polling of the full board every few seconds |
| Twice / parallel: task generation runs twice for one business date | Unique `(TenantId, RoomId, BusinessDate, Kind)`: the second run inserts nothing |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const HousekeepingTasks = pgTable("HousekeepingTasks", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), PropertyId: uuid("PropertyId").notNull(),
  BusinessDate: date("BusinessDate", { mode: "string" }).notNull(), RoomId: uuid("RoomId").notNull(), Kind: text("Kind").notNull(),
  AttendantId: uuid("AttendantId"), Status: text("Status").notNull().default("Open"),
}, (T) => [uniqueIndex("HousekeepingTasksOnce").on(T.TenantId, T.RoomId, T.BusinessDate, T.Kind), index("HousekeepingTasksBoard").on(T.TenantId, T.PropertyId, T.BusinessDate, T.AttendantId)])

const Transitions: Record<string, { From: string[]; Permission: string }> = {
  Clean: { From: ["Dirty", "Pickup"], Permission: "HkClean" },
  Inspected: { From: ["Clean"], Permission: "HkInspect" },
  Pickup: { From: ["Inspected"], Permission: "HkInspect" },
}

export async function SetHkStatus(U: { TenantId: string; Id: string; PropertyIds: string[]; Permissions: Set<string> }, RoomId: string, To: string, Version: number) {
  const Rule = Transitions[To]
  if (!Rule) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "To", Code: "invalid_enum" }])
  if (!U.Permissions.has(Rule.Permission)) throw new AppError("FORBIDDEN", 403)
  return db.transaction(async (Tx) => {
    const [Room] = await Tx.select({ HkStatus: Rooms.HkStatus, Version: Rooms.Version }).from(Rooms)
      .where(and(eq(Rooms.TenantId, U.TenantId), inArray(Rooms.PropertyId, U.PropertyIds), eq(Rooms.Id, RoomId))).for("update")
    if (!Room) throw new AppError("ROOM_NOT_FOUND", 404)
    if (Room.Version !== Version) throw new AppError("EDIT_CONFLICT", 409, { Current: Room })
    if (!Rule.From.includes(Room.HkStatus)) throw new AppError("HK_TRANSITION_NOT_ALLOWED", 409, { Current: Room })
    await Tx.update(Rooms).set({ HkStatus: To, Version: Version + 1 }).where(and(eq(Rooms.TenantId, U.TenantId), eq(Rooms.Id, RoomId)))
    await WriteAudit(Tx, { TenantId: U.TenantId, ActorId: U.Id, Action: "Room.HkStatusChanged", EntityType: "Room", EntityId: RoomId, Changes: { HkStatus: [Room.HkStatus, To] } })
    await PublishChange(Tx, { TenantId: U.TenantId, Type: "RoomStatus", EntityId: RoomId, Version: Version + 1, Audience: "Housekeeping" })
    return { Id: RoomId, Version: Version + 1 }
  })
}

export async function GenerateDailyTasks(Tx: TTx, TenantId: string, PropertyId: string, BusinessDate: string) {
  await Tx.execute(sql`
    UPDATE "Rooms" R SET "HkStatus" = 'Dirty', "Version" = R."Version" + 1
    FROM "RoomAssignments" A
    WHERE A."TenantId" = ${TenantId} AND A."RoomId" = R."Id" AND A."Status" = 'InHouse' AND R."TenantId" = ${TenantId} AND R."PropertyId" = ${PropertyId} AND R."HkStatus" <> 'Dirty'`)
  await Tx.execute(sql`
    INSERT INTO "HousekeepingTasks" ("TenantId", "PropertyId", "BusinessDate", "RoomId", "Kind")
    SELECT A."TenantId", R."PropertyId", ${BusinessDate}::date, A."RoomId",
      CASE WHEN A."Status" = 'Assigned' THEN 'ArrivalPriority' WHEN A."ToDate" = ${BusinessDate}::date THEN 'Departure' ELSE 'Stayover' END
    FROM "RoomAssignments" A JOIN "Rooms" R ON R."Id" = A."RoomId" AND R."TenantId" = A."TenantId"
    WHERE A."TenantId" = ${TenantId} AND R."PropertyId" = ${PropertyId}
      AND (A."Status" = 'InHouse' OR (A."Status" = 'Assigned' AND A."FromDate" = ${BusinessDate}::date AND R."HkStatus" NOT IN ('Clean', 'Inspected')))
    ON CONFLICT DO NOTHING`)
}
```

`Dirty` is not in the transition map on purpose: only check-out and the daily generation set it. Rooms are marked `Dirty` before tasks are generated, so an arriving room that a departing guest still occupies gets its `ArrivalPriority` task. `PublishChange` is the `Events` helper of `backend/api/realtime-sse.md`. `GenerateDailyTasks` runs in night audit's final step (`domains/hospitality/night-audit.md`), so its two statements commit with the date roll.

## Verify

- [ ] `[M]` Occupancy cannot be changed by any housekeeping endpoint.
- [ ] `[M]` An update with an old `Version` returns 409 and leaves the row unchanged.
- [ ] `[S]` OOO over an assigned room fails with `ROOM_UNAVAILABLE`; OOO on a fully sold date fails with `CAPACITY_BELOW_SOLD`.
- [ ] `[S]` Running task generation twice for one date leaves one task per room and kind.
- [ ] `[S]` The housekeeping API response for a room contains no guest identity fields (snapshot test).
- [ ] `[A]` 300 simulated phones receive a status change within 2 seconds through SSE.

## Pitfalls

- **One status column mixing "occupied" and "clean"** → a cleaned room shows vacant while the guest is in it → two independent statuses.
- **Last write wins from phones** → an inspected room flips back to dirty from an old screen → `Version` and allowed-from list.
- **OOO as a flag on the room only** → the room stays sellable on OTAs and gets assigned → assignment row plus inventory `OutOfOrder`.

## Related

`domains/hospitality/check-in-check-out.md` · `domains/hospitality/night-audit.md` · `domains/hospitality/room-inventory-rates.md` · `backend/workflows/state-machines.md` · `backend/api/realtime-sse.md` · `backend/data/concurrency.md`
