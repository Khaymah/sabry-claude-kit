# Channel manager, OTAs and overbooking

- **Situation:** selling rooms on Booking.com, Expedia, Agoda or tour-operator extranets through a channel manager; pushing availability, rates and restrictions; OTA reservations, modifications and cancellations arriving by webhook; "اتحجزت من بوكينج والاوتيل كامل", deliberate overbooking, walking a guest to another hotel, rate parity, OTA commission, virtual cards from Expedia Collect.
- **Skip when:** the channel manager is also the PMS and owns inventory (we only read). Selling physical products on marketplaces: `domains/commerce/channel-inventory-sync.md`. Inventory and rate tables: `domains/hospitality/room-inventory-rates.md`.
- **Decision:** our `RoomTypeInventory` is the only truth and channels receive absolute values (availability = max(0, `Capacity − OutOfOrder − Sold − ChannelBuffer`), never the overbook allowance) pushed by a job from per-cell dirty versions; an OTA reservation is already confirmed to the guest, so import never rejects it: it is deduplicated by `(ConnectionId, ExternalId)` and applied only when its revision is newer, takes its nights through the same conditional update, and any night that cannot be taken is recorded as `Oversold`, which pushes 0 for that night and alerts the desk to relocate a guest. Buffers, codes and walk compensation are the owner's settings; the single truth, idempotent import and never dropping a confirmed OTA booking are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One channel manager, a few room types, availability and one rate pushed |
| Standard | Several OTAs, rate plans and restrictions mapped, modifications and cancellations, commission and virtual cards |
| Advanced | Many properties, direct connects to OTAs, revenue system pushing prices, high ARI volume |

## Rules

### Minimum — always, never cut

- Mapping rows `ChannelRoomMap (ConnectionId, RoomTypeId, ExternalRoomCode)` and `ChannelRateMap (ConnectionId, RatePlanId, ExternalRateCode)`, unique both ways. A message with an unmapped code is stored as `NeedsAttention`, acknowledged, takes no inventory and alerts staff; never guessed by name.
- Inbound messages are verified on the raw body and deduplicated in `ProcessedWebhooks (Provider, ConnectionId, EventId)` (`security/incoming-webhook-verification.md`); the tenant comes from the connection, never from the payload.
- `ChannelReservations (TenantId, ConnectionId, ExternalId, Revision, ReservationId, Status)` unique on `(TenantId, ConnectionId, ExternalId)`; a message is applied only when its revision (or `ModifiedAt`) is newer than the stored one; an older one is logged and ignored. A modify or cancel for an unknown `ExternalId` is treated as the full current state.
- Import takes nights with the hotel's overbook allowance; nights still short increment `Oversold` and are marked `InventoryState = 'Oversold'` on `ReservationNights`; the reservation gets `Overbooked = true`. A confirmed OTA booking is never answered with an error or dropped.
- Cancellations and shortened stays release each night from the counter it was taken from (`Sold` or `Oversold`), in the same transaction.
- OTA reservations keep the amounts the channel sent per night (what the guest was charged) and the channel's currency, not our current rates; a difference from our rate is flagged, not "fixed".
- Push absolute values read at send time; no channel call inside a database transaction (`backend/reliability/outbound-calls.md`). Connection credentials encrypted, never in logs or URLs.

### Standard — adds

- ARI dirty state per `(ConnectionId, RoomTypeId, RatePlanId, StayDate)` bumped in the same transaction as any inventory, rate or restriction change; one pusher per connection by lease; batches at the channel's limit; stop-sell and 0 availability are pushed first (same mechanics as `domains/commerce/channel-inventory-sync.md`).
- `ChannelBuffer` per connection holds the last rooms back for direct sales; `OverbookLimit` is never pushed.
- Rate parity: channel rates are derived from BAR by mapped rules and materialised; a daily report compares each channel's published rate with ours.
- Commission per reservation from the message or a dated contract row, posted to an OTA payable monthly (hotel collect). OTA-collect bookings are paid by the OTA's virtual card: store only the channel manager's token and the card's activation date, charge after that date through the gateway, never store card numbers (`domains/payments-egypt/saved-cards-tokenization.md`).
- Overbooked arrivals appear on a morning list; resolving one creates `Walks (ReservationId, ToHotel, Nights, CompensationMinor, Reason)`: the hotel pays the first night elsewhere and transport by policy, the reservation is cancelled with reason `Walked`, no cancellation or no-show fee is charged, and the channel is told through its no-show/relocation flow within its deadline.
- When a room frees on an oversold night (a cancellation, a room back from out of order), a job converts one `Oversold` night to `Sold` with the same conditional take and clears `Overbooked` once all its nights are `Sold`, oldest booking first.
- A daily pull of the channel's reservation list for the last 7 days catches missed messages through the same idempotent import; sync lag above 15 minutes alerts.

### Advanced — adds

- Several channel managers per property are allowed only with disjoint mappings; one room type is pushed by one connection.
- Revenue systems write ordinary rates, which flow through the same dirty versions; prices never go to OTAs directly from the revenue tool, or parity and our truth split.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Last Deluxe room sold on the website and on Booking.com in the same minute | Website wins the conditional take; the OTA import records the night `Oversold`, `Overbooked = true`, 0 pushed for that night, desk alerted to walk or upgrade |
| OTA modification (revision 3) arrives before the original booking (revision 1) | Revision 3 is applied as the full state; revision 1 arrives later, is older, ignored and logged |
| The same cancellation delivered twice | Second hits `ProcessedWebhooks`; `200` with no change, nights released once |
| Message with room code `DLX-SEA` not mapped | Stored `NeedsAttention`, acknowledged, no inventory taken, alert; after mapping, staff applies it, then the take runs |
| Webhook with a forged signature, or a `ConnectionId` of another tenant | `401 WEBHOOK_SIGNATURE_INVALID`, checked with the secret of the connection in the path; nothing stored |
| OTA sends 2,000.00 per night while BAR is 2,200.00 | Stored as sent; parity flag on the reservation; the guest is not billed the difference |
| Expedia virtual card activates on the arrival date | The charge job waits for `ActivatesOn`; earlier attempts are not made |
| Channel API down for 6 hours | Dirty rows accumulate (one per cell, not per change); lag alert at 15 min; on recovery stop-sells drain first |
| Data at 100×: 50 properties × 15 room types × 3 plans × 550 days × 4 channels (5M cells) | Partial index `(ConnectionId) WHERE "Version" > "PushedVersion"`; a 366-day season change coalesces into the channel's maximum batch per call |
| Twice / parallel: two workers push the same connection | The lease `UPDATE` lets one in; the other exits without calling the channel |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ChannelReservations = pgTable("ChannelReservations", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), ConnectionId: uuid("ConnectionId").notNull(),
  ExternalId: text("ExternalId").notNull(), Revision: bigint("Revision", { mode: "bigint" }).notNull(), ReservationId: uuid("ReservationId"), Status: text("Status").notNull(),
}, (T) => [uniqueIndex("ChannelReservationsExternal").on(T.TenantId, T.ConnectionId, T.ExternalId)])

export async function ClaimRevision(Tx: TTx, TenantId: string, ConnectionId: string, ExternalId: string, Revision: bigint) {
  const [Row] = await Tx.insert(ChannelReservations).values({ TenantId, ConnectionId, ExternalId, Revision, Status: "Received" })
    .onConflictDoUpdate({ target: [ChannelReservations.TenantId, ChannelReservations.ConnectionId, ChannelReservations.ExternalId], set: { Revision }, setWhere: sql`${ChannelReservations.Revision} < ${String(Revision)}::bigint` })
    .returning({ Id: ChannelReservations.Id, ReservationId: ChannelReservations.ReservationId })
  return Row ?? null
}

export async function TakeNightsOrOversell(Tx: TTx, TenantId: string, RoomTypeId: string, Arrival: string, Departure: string) {
  const Inv = RoomTypeInventory
  const Range = and(eq(Inv.TenantId, TenantId), eq(Inv.RoomTypeId, RoomTypeId))
  const Taken = await Tx.update(Inv).set({ Sold: sql`${Inv.Sold} + 1`, Version: sql`${Inv.Version} + 1` })
    .where(and(Range, gte(Inv.StayDate, Arrival), lt(Inv.StayDate, Departure), sql`${Inv.Sold} + 1 <= ${Inv.Capacity} - ${Inv.OutOfOrder} + ${Inv.OverbookLimit}`))
    .returning({ StayDate: Inv.StayDate })
  const Got = new Set(Taken.map((R) => R.StayDate))
  const Short = NightsBetween(Arrival, Departure).filter((D) => !Got.has(D))
  const Oversold = Short.length ? await Tx.update(Inv).set({ Oversold: sql`${Inv.Oversold} + 1`, Version: sql`${Inv.Version} + 1` })
    .where(and(Range, inArray(Inv.StayDate, Short))).returning({ StayDate: Inv.StayDate }) : []
  const Unloaded = Short.filter((D) => !Oversold.some((O) => O.StayDate === D))
  return { Sold: [...Got], Oversold: Oversold.map((O) => O.StayDate), Unloaded }
}
```

`ClaimRevision` returns `null` for a stale or repeated revision, and the handler stops there. The caller writes each night's `InventoryState` from the returned lists, sets `Overbooked` when `Oversold` or `Unloaded` is not empty (a night beyond the loaded horizon), and enqueues the ARI push and the desk alert through the outbox in the same transaction. `NightsBetween` is from `domains/hospitality/room-inventory-rates.md`.

## Verify

- [ ] `[M]` An OTA booking for a sold-out night is stored, flagged overbooked, and 0 is pushed for that night.
- [ ] `[M]` Replaying the same webhook 5 times changes inventory once.
- [ ] `[M]` Cancelling an oversold reservation decrements `Oversold`, not `Sold`.
- [ ] `[S]` A revision older than the stored one changes nothing.
- [ ] `[S]` Pushed availability never includes `OverbookLimit` (test with a non-zero limit).
- [ ] `[A]` A 366-day rate change for one plan reaches each channel in at most (cells ÷ batch limit) calls.

## Pitfalls

- **Rejecting an OTA booking with 409 because the hotel is full** → the guest arrives with a confirmation we never stored → accept, oversell, walk.
- **Deltas pushed to channels ("−1 room")** → drift after any lost message → absolute values.
- **Applying messages in arrival order** → an old modification overwrites the latest dates → revision guard.
- **Pushing the overbook allowance** → OTAs sell the buffer every peak night → physical availability only.

## Related

`domains/hospitality/room-inventory-rates.md` · `domains/commerce/channel-inventory-sync.md` · `security/incoming-webhook-verification.md` · `backend/reliability/outbound-calls.md` · `architecture/events-side-effects.md` · `domains/hospitality/reservations-folio.md`
