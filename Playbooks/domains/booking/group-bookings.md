# Group bookings (appointments, sessions, courts)

- **Situation:** one person books for several people: a bride and 8 friends at a salon (حجز عروسة وصحابها), a family at a clinic, a school or company group on a tour or class, 3 courts for a corporate match day, "عايز احجز لـ 12 فرد", one member drops out, the group shrinks below the minimum, one deposit for everybody.
- **Skip when:** hotel room blocks and rooming lists (`domains/hospitality/group-bookings.md`); a restaurant party at one table (`domains/restaurants/table-reservations.md`); event tickets bought together (`domains/booking/events-ticketing-seats.md`).
- **Decision:** a group is a `BookingGroups` header (organiser, size, minimum, price and policy snapshot, one payment) plus one ordinary booking per member and resource, all created in one transaction through the same exclusion constraint or seat counter, all or nothing; member changes are guarded updates on the header (`Size − 1 >= MinSize`) together with the member's own cancellation, and money moves per member against the group's payment with the remainder explicit. Size limits, minimums, per-head pricing, refund shares and codes are the owner's or the project's when stated; all-or-nothing creation, the constraint and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff enter groups by hand; members are plain bookings linked by `GroupId` |
| Standard | Online group booking, all-or-nothing slots, organiser deposit, member cancellation with a minimum |
| Advanced | Quotes for big groups, tiered per-head prices, member links, rooms plus staff per member |

## Rules

### Minimum — always, never cut

- `BookingGroups (TenantId, OrganizerCustomerId, Size, MinSize, MaxSize, PricePerHeadMinor, DepositMinor, PaidMinor, Status, HoldExpiresAt, PolicySnapshot, Version)`; members are `Bookings` rows with `GroupId`, so availability, reminders and reports need no special case.
- Create every member booking in one transaction, inserting in `ResourceId, StartsAt` order; any `23P01` rolls back the whole group → `409 GROUP_SLOT_TAKEN` with suggested alternatives. Never commit a half group.
- Capacity resources (classes, tours, lanes) take all seats with one conditional increment `"Taken" + $size <= "Capacity"` (`domains/booking/double-booking.md`), never one per member.
- Bounds at the edge: size 2–50 for online booking (owner's ceiling), member names 1–80 characters of plain text, at most one phone per member normalised by `NormalizePhone`; above the ceiling the request becomes a quote for staff.
- Prices, per-head tiers, deposit and policy come from service rows on the server and are snapshotted on the header; the client sends services, resources, times and member count only.
- The organiser sees the whole group; a member link (opaque token) shows only that member's booking; every query filters `TenantId`.

### Standard — adds

- Group hold: members are `Held` with the header's `HoldExpiresAt` until the organiser pays the group deposit (`domains/booking/deposits-prepayment.md`); confirmation flips the header and all members in one transaction.
- Member cancellation: `UPDATE "BookingGroups" SET "Size" = "Size" - 1, "Version" = "Version" + 1 WHERE "Id" = $g AND "Size" - 1 >= "MinSize"` plus the member's cancel in the same transaction; no row → `409 GROUP_BELOW_MINIMUM` (the organiser may cancel the whole group instead).
- Per-head refunds: the deposit is allocated over the original size in integer piasters with the remainder on the last member (`backend/data/money.md`); a member's refundable share follows the snapshot window of `domains/booking/cancellations.md`.
- Whole-group cancel is one transaction over the header and every active member, ordered by id; one refund row for the refundable total.
- Adding a member later is a single-member insert through the constraint plus a guarded `Size + 1 <= MaxSize`, priced at the snapshot's per-head price.
- No-shows are per member (`domains/booking/no-show-policies.md`); strikes go to the organiser only if the owner says so.

### Advanced — adds

- Tiered prices (10+ people −10%) are snapshotted at the size when booked; dropping below a tier re-prices by the snapshot's stated rule, shown before the member is removed.
- A member needing staff plus a room books both resources in the same transaction, ordered by `ResourceId`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bride + 8 friends, 3 stylists, one stylist taken at 16:00 | Whole insert rolls back: `409 GROUP_SLOT_TAKEN`, alternatives such as 16:30 for all; nothing held |
| Tour of 30 seats, 25 taken, group of 6 | Conditional increment fails: `409 SLOT_FULL`; no partial seats |
| Group of 10 with minimum 8, third member cancels | Size 8 → 7 rejected: `409 GROUP_BELOW_MINIMUM`; the member stays booked |
| Deposit 1,000.00 for 3 members, one cancels in the free window | Shares 333.33, 333.33, 333.34; the cancelling member's 333.33 is refunded; sum always 1,000.00 |
| Request for 120 people online | `400 VALIDATION_FAILED` with `Details` on `Members` (`out_of_range`, max 50) and a "request a quote" path |
| Member name `<img src=x onerror=…>` | Stored as plain text, rendered escaped in staff screens and exports (`security/xss-user-content.md`, `security/csv-formula-injection.md`) |
| Member link token used to cancel the whole group | Member tokens reach one booking only: `404` for the group action |
| Organiser posts another tenant's resource id inside the member list | `404 RESOURCE_NOT_FOUND` before any insert; the whole request fails |
| Data at 100×: 2,000 groups a day, up to 50 members each | One multi-row insert per group (≤ 50 rows) in resource order; member lists read by index `(TenantId, GroupId)`; the header carries `Size` so nothing counts members on hot paths |
| Twice / parallel: two members cancel at the same moment at size = minimum + 1 | Both guarded header updates queue on the row: the first succeeds, the second gets `409 GROUP_BELOW_MINIMUM` |
| Twice / parallel: organiser double-taps "book group" | `Idempotency-Key` returns the first group; without it the second hits `23P01` on its own members → `409 GROUP_SLOT_TAKEN` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function CreateGroup(TenantId: string, OrganizerId: string, Plan: TGroupPlan, Clock: TClock) {
  if (Plan.Members.length < 2 || Plan.Members.length > 50) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Members", Code: "out_of_range", Params: { Min: 2, Max: 50 } }])
  const Priced = await PriceGroup(TenantId, Plan, Clock.Now())
  try {
    return await db.transaction(async (Tx) => {
      const [Group] = await Tx.insert(BookingGroups).values({
        TenantId, OrganizerCustomerId: OrganizerId, Size: Plan.Members.length, MinSize: Priced.MinSize, MaxSize: Priced.MaxSize,
        PricePerHeadMinor: Priced.PerHeadMinor, DepositMinor: Priced.DepositMinor, PaidMinor: 0n, Status: "Held",
        HoldExpiresAt: Priced.HoldExpiresAt, PolicySnapshot: Priced.Policy, Version: 1,
      }).returning()
      const Rows = [...Priced.Slots].sort((A, B) => A.ResourceId.localeCompare(B.ResourceId) || A.StartsAt.getTime() - B.StartsAt.getTime())
      await Tx.update(Bookings).set({ Status: "Expired" })
        .where(and(eq(Bookings.TenantId, TenantId), inArray(Bookings.ResourceId, [...new Set(Rows.map((S) => S.ResourceId))]), eq(Bookings.Status, "Held"), lte(Bookings.HoldExpiresAt, Clock.Now())))
      await Tx.insert(Bookings).values(Rows.map((S) => ({
        TenantId, GroupId: Group.Id, Kind: "Booking", ResourceId: S.ResourceId, ServiceId: S.ServiceId, CustomerId: OrganizerId,
        StartsAt: S.StartsAt, EndsAt: S.EndsAt, OccupiedFrom: S.OccupiedFrom, OccupiedUntil: S.OccupiedUntil,
        Status: "Held", HoldExpiresAt: Priced.HoldExpiresAt, PriceMinor: Priced.PerHeadMinor, DepositMinor: 0n, PaidMinor: 0n, Currency: Priced.Currency,
      })))
      return Group
    })
  } catch (Err) {
    if (PgCode(Err) === "23P01") throw new AppError("GROUP_SLOT_TAKEN", 409)
    throw Err
  }
}

export async function CancelMember(TenantId: string, GroupId: string, BookingId: string, Now: Date) {
  return db.transaction(async (Tx) => {
    const [G] = await Tx.update(BookingGroups).set({ Size: sql`${BookingGroups.Size} - 1`, Version: sql`${BookingGroups.Version} + 1` })
      .where(and(eq(BookingGroups.TenantId, TenantId), eq(BookingGroups.Id, GroupId), inArray(BookingGroups.Status, ["Held", "Confirmed"]), sql`${BookingGroups.Size} - 1 >= ${BookingGroups.MinSize}`))
      .returning()
    if (!G) throw new AppError("GROUP_BELOW_MINIMUM", 409)
    const [B] = await Tx.update(Bookings).set({ Status: "Cancelled", CancelledAt: Now })
      .where(and(eq(Bookings.TenantId, TenantId), eq(Bookings.GroupId, GroupId), eq(Bookings.Id, BookingId), inArray(Bookings.Status, ["Held", "Confirmed"]), gt(Bookings.StartsAt, Now)))
      .returning({ Id: Bookings.Id })
    if (!B) throw new AppError("BOOKING_NOT_CANCELLABLE", 409)
    await Enqueue(Tx, TenantId, "Group.MemberCancelled", { GroupId, BookingId })
    return G
  })
}
```

`PriceGroup` loads services and resources through the tenant filter (`404` for a foreign id) and computes ranges, per-head price and the hold from service rows. A missing group id also lands on `GROUP_BELOW_MINIMUM` here; the handler first loads the group through the tenant filter to answer `404`. The refund share of the cancelled member is computed by the job from the snapshot.

## Verify

- [ ] `[M]` A group where one member's slot is taken leaves zero bookings behind.
- [ ] `[M]` 20 parallel groups competing for the same 3 stylists produce only whole groups.
- [ ] `[S]` Cancelling down to the minimum works; one more returns `GROUP_BELOW_MINIMUM`.
- [ ] `[S]` Per-member deposit shares sum exactly to the deposit.
- [ ] `[A]` Dropping below a price tier shows and applies the snapshot's re-price rule.

## Pitfalls

- **Inserting members one request at a time** → half a group booked, the rest taken → one transaction.
- **Counting members with `COUNT(*)` before allowing a cancel** → two cancels both pass → guarded header update.
- **Splitting a deposit with float division** → shares never add up → integer split with the remainder on the last member.

## Related

`domains/booking/double-booking.md` · `domains/booking/deposits-prepayment.md` · `domains/booking/cancellations.md` · `domains/hospitality/group-bookings.md` · `backend/data/money.md` · `backend/data/concurrency.md`
