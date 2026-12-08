# Hotel group blocks and rooming lists

- **Situation:** a conference, wedding, tour operator or Umrah/sports group books 20–600 rooms (بلوك جروب): tentative vs definite blocks, cutoff date, rooming list from the organiser, group rate, guests picking up rooms from the block, unused rooms released, attrition penalty, one free room per 20, master bill for the company and extras paid by each guest.
- **Skip when:** fewer than about 10 rooms booked as ordinary reservations sharing a `BookingId` (`domains/hospitality/reservations-folio.md`). A travel agency managing its own allotment at someone else's hotel: `domains/travel/allotments-pricing.md`.
- **Decision:** a group is `GroupBlocks` plus `GroupBlockNights (BlockId, RoomTypeId, StayDate, Blocked, PickedUp)`; turning a block definite takes all its room nights from hotel inventory in one all-or-nothing transaction; each rooming-list reservation draws from the block with `PickedUp + 1 <= Blocked` (never from hotel inventory a second time); at the cutoff a job releases `Blocked − PickedUp` back to hotel inventory once, in one transaction; contract terms (cutoff, attrition, free rooms, deposits) are snapshotted on the block. Statuses, terms and codes the owner or contract states win; atomic counters, all-or-nothing definite and one release per block are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Occasional groups, one room type, rooming list typed by staff |
| Standard | Contracts with cutoff and attrition, rooming list import, master folio, deposits |
| Advanced | Conferences of hundreds of rooms, sub-blocks per tour operator, blocks over several properties |

## Rules

### Minimum — always, never cut

- `GroupBlocks (TenantId, PropertyId, Code, Status, Arrival, Departure, CutoffDate, RatePlanId, ContractSnapshot, Version)`; statuses `Tentative` (no inventory, optional `OptionUntil`) → `Definite` → `CutOff` → `Closed`, or `Cancelled`.
- `Tentative → Definite` takes every `(RoomTypeId, StayDate)` with `TakeRoomNights` (`domains/hospitality/room-inventory-rates.md`), room types sorted by id, in one transaction; any short night → `409 ROOM_TYPE_SOLD_OUT { RoomTypeId, Dates }` and the block stays tentative.
- Pickup = `UPDATE "GroupBlockNights" SET "PickedUp" = "PickedUp" + 1 WHERE <block, type, nights> AND "PickedUp" + 1 <= "Blocked" RETURNING`; fewer rows than nights → `409 BLOCK_FULL { Dates }`. Booking outside the block (from general inventory at the group rate) is a separate permission.
- A group reservation cancelled before cutoff returns its nights to the block (`PickedUp − 1`); after cutoff, to hotel inventory (`Sold − 1`).
- Group rates come from the block's rate plan and are snapshotted per night on each reservation; the rooming list never carries prices.
- Every query filters `TenantId` and the user's properties; another tenant's block → `404 GROUP_BLOCK_NOT_FOUND`.

### Standard — adds

- Cutoff in the property zone: a job at the start of the day after `CutoffDate` claims the block with `UPDATE … SET "Status" = 'CutOff' WHERE "Status" = 'Definite'` and releases every unpicked night in the same transaction; a second run finds nothing to claim.
- Block size changes are audited: an increase takes more hotel nights (conditional); a decrease releases them and may not go below `PickedUp` → `409 BLOCK_BELOW_PICKUP`.
- Rooming list import (CSV or Excel) is idempotent per `(BlockId, RowKey)` (`backend/files/idempotent-imports.md`): at most 1,000 rows, names in Latin as on the passport, each row validated and reported; IDs are still captured per adult at check-in (`domains/hospitality/guest-registration-id.md`).
- A master folio (payer `Company`) receives room and tax by routing; extras route to each guest's own window (`domains/hospitality/reservations-folio.md`).
- `ContractSnapshot` holds cutoff days, attrition (e.g. pay for at least 80% of contracted room nights), free rooms (e.g. 1 per 20 paid, per night), deposit schedule, all copied from the signed contract. After departure, attrition = max(0, contracted × AttritionBps ÷ 10,000 − room nights actually sold to the group, i.e. its non-cancelled reservations' nights, no-shows as the contract says) × group rate, posted once to the master folio with a source key.
- Free rooms are an allowance line on the master folio computed from paid room nights, not a zero-rate reservation, so revenue and tax reports stay right.
- Deposits follow the schedule as payment requests; an overdue deposit alerts sales and may cancel a tentative block on `OptionUntil` by job.

### Advanced — adds

- Sub-blocks per tour operator or agent draw from the parent block with the same conditional counter; the parent's `Blocked` is the ceiling.
- Group arrival: pre-assign rooms in one batch the day before, print keys in bulk, check in by list with per-guest ID capture.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Making a 40-room block definite when one night has only 38 free | `409 ROOM_TYPE_SOLD_OUT { RoomTypeId, Dates }`; no night taken; block stays `Tentative` |
| 21st name on the rooming list of a 20-room block | `409 BLOCK_FULL`; staff with permission books it from general inventory at the group rate, or the organiser waits |
| Guest of the group cancels 10 days before cutoff | Room returns to the block (`PickedUp − 1`); hotel inventory unchanged |
| The same guest cancels after cutoff | Room returns to hotel inventory (`Sold − 1`); the block is not involved |
| Cutoff job runs twice, or late after a server outage | The status claim lets one run release; the late run still releases exactly `Blocked − PickedUp` per night |
| Sales manager reduces the block from 50 to 30 with 35 picked up | `409 BLOCK_BELOW_PICKUP`; nothing changed |
| Contract: 100 rooms × 3 nights, attrition 80%, actual pickup 210 room nights | 240 − 210 = 30 room nights × group rate posted once to the master folio |
| Rooming list with 5,000 rows, names of 300 characters, or another tenant's block id | `400 VALIDATION_FAILED` for size and lengths (per row in the import report); `404 GROUP_BLOCK_NOT_FOUND` |
| Data at 100×: 600-room conference, rooming list of 600 rows | Import in transactions of 50 rows; each pickup is one conditional `UPDATE` on a handful of block-night rows; no per-guest scan of hotel inventory |
| Twice / parallel: two clerks pick up the last block room | Row lock serialises the two conditional updates; one succeeds, the other `409 BLOCK_FULL` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const GroupBlocks = pgTable("GroupBlocks", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), PropertyId: uuid("PropertyId").notNull(),
  Status: text("Status").notNull(), CutoffDate: date("CutoffDate", { mode: "string" }).notNull(),
})

export const GroupBlockNights = pgTable("GroupBlockNights", {
  TenantId: uuid("TenantId").notNull(), BlockId: uuid("BlockId").notNull(), RoomTypeId: uuid("RoomTypeId").notNull(),
  StayDate: date("StayDate", { mode: "string" }).notNull(), Blocked: integer("Blocked").notNull(), PickedUp: integer("PickedUp").notNull().default(0),
}, (T) => [primaryKey({ columns: [T.TenantId, T.BlockId, T.RoomTypeId, T.StayDate] }), check("GroupBlockNightsPickup", sql`${T.PickedUp} BETWEEN 0 AND ${T.Blocked}`)])

export async function PickUp(Tx: TTx, TenantId: string, BlockId: string, RoomTypeId: string, Arrival: string, Departure: string) {
  const [Block] = await Tx.select({ Status: GroupBlocks.Status }).from(GroupBlocks)
    .where(and(eq(GroupBlocks.TenantId, TenantId), eq(GroupBlocks.Id, BlockId))).for("share")
  if (!Block) throw new AppError("GROUP_BLOCK_NOT_FOUND", 404)
  if (Block.Status !== "Definite") throw new AppError("BLOCK_NOT_OPEN", 409, { Status: Block.Status })
  const N = GroupBlockNights
  const Rows = await Tx.update(N).set({ PickedUp: sql`${N.PickedUp} + 1` })
    .where(and(eq(N.TenantId, TenantId), eq(N.BlockId, BlockId), eq(N.RoomTypeId, RoomTypeId), gte(N.StayDate, Arrival), lt(N.StayDate, Departure), sql`${N.PickedUp} + 1 <= ${N.Blocked}`))
    .returning({ StayDate: N.StayDate })
  const Nights = NightsBetween(Arrival, Departure)
  if (Rows.length !== Nights.length) {
    const Got = new Set(Rows.map((R) => R.StayDate))
    throw new AppError("BLOCK_FULL", 409, { Dates: Nights.filter((D) => !Got.has(D)) })
  }
}

export async function ReleaseAtCutoff(TenantId: string, BlockId: string) {
  return db.transaction(async (Tx) => {
    const [Claimed] = await Tx.update(GroupBlocks).set({ Status: "CutOff" })
      .where(and(eq(GroupBlocks.TenantId, TenantId), eq(GroupBlocks.Id, BlockId), eq(GroupBlocks.Status, "Definite"))).returning({ Id: GroupBlocks.Id })
    if (!Claimed) return 0
    const N = GroupBlockNights
    const Free = await Tx.select({ RoomTypeId: N.RoomTypeId, StayDate: N.StayDate, Free: sql<number>`${N.Blocked} - ${N.PickedUp}` }).from(N)
      .where(and(eq(N.TenantId, TenantId), eq(N.BlockId, BlockId), sql`${N.Blocked} > ${N.PickedUp}`)).orderBy(N.RoomTypeId, N.StayDate).for("update")
    if (Free.length === 0) return 0
    await Tx.update(N).set({ Blocked: sql`${N.PickedUp}` }).where(and(eq(N.TenantId, TenantId), eq(N.BlockId, BlockId)))
    const Values = sql.join(Free.map((F) => sql`(${F.RoomTypeId}::uuid, ${F.StayDate}::date, ${F.Free}::int)`), sql`, `)
    await Tx.execute(sql`UPDATE "RoomTypeInventory" I SET "Sold" = I."Sold" - V."Free", "Version" = I."Version" + 1
      FROM (VALUES ${Values}) AS V("RoomTypeId", "StayDate", "Free")
      WHERE I."TenantId" = ${TenantId} AND I."RoomTypeId" = V."RoomTypeId" AND I."StayDate" = V."StayDate"`)
    return Free.length
  })
}
```

The status claim makes the release run once, and a pickup holds a share lock on the block row, so the cutoff claim waits for pickups in flight (which are then counted) and later pickups get `409 BLOCK_NOT_OPEN`: after cutoff, group reservations take hotel inventory directly. A thrown `BLOCK_FULL` rolls back the nights already picked in the same transaction. `NightsBetween` is from `domains/hospitality/room-inventory-rates.md`.

## Verify

- [ ] `[M]` Making a block definite on a short night changes no inventory row.
- [ ] `[M]` 30 parallel pickups on a 20-room block: 20 succeed, `PickedUp = 20`, hotel `Sold` unchanged by pickups.
- [ ] `[S]` Running the cutoff release twice returns hotel `Sold` to the same value as running it once.
- [ ] `[S]` Importing the same rooming list twice creates no extra reservations.
- [ ] `[S]` The attrition charge posts once and equals the contract formula.
- [ ] `[A]` A sub-block cannot exceed its parent's remaining rooms under parallel pickups.

## Pitfalls

- **Pickups taking hotel inventory again** → each group room counted twice and the hotel shows full while rooms sit empty → draw from the block.
- **Forgetting the cutoff release** → unpicked block rooms never return to sale → a claimed, idempotent job.
- **Free rooms as zero-rate reservations** → occupancy and tax reports wrong → allowance on the master folio.

## Related

`domains/hospitality/room-inventory-rates.md` · `domains/hospitality/reservations-folio.md` · `domains/hospitality/guest-registration-id.md` · `backend/files/idempotent-imports.md` · `domains/travel/allotments-pricing.md` · `backend/data/concurrency.md`
