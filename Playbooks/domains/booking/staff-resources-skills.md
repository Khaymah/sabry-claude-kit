# Staff skills and resource assignment

- **Situation:** "اي حد فاضي" (any available staff), a service only some staff can do, staff-specific duration or price, a service that needs staff plus a room or device, fair distribution between staff, the customer prefers one person, a staff member calls in sick and their day must move.
- **Skip when:** every service maps to exactly one fixed resource; `domains/booking/availability.md` and `domains/booking/double-booking.md` are enough.
- **Decision:** who can deliver which service is effective-dated data (`StaffServices` with optional duration and price overrides); "any staff" is resolved by the server at booking time to a concrete staff id by one stated rule (fewest bookings that day, then lowest id), trying the next candidate when the exclusion constraint rejects one; the booking row always stores concrete resource ids plus a duration and price snapshot. The ordering rule, override semantics and codes the owner stated or the project uses win, while the constraint, tenant filter and server-side verification of every resource stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few staff, customer picks a person or "any", one resource per booking |
| Standard | Skills with dates, per-staff duration and price, rooms or devices, reassignment on absence |
| Advanced | Skill levels with price tiers, staff across branches, optimisation of gaps |

## Rules

### Minimum — always, never cut

- `StaffServices (TenantId, StaffId, ServiceId, DurationMinutes, PriceMinor, ActiveFrom, ActiveTo)` unique `(TenantId, StaffId, ServiceId, ActiveFrom)`; `NULL` duration or price means the service default.
- A requested staff id is loaded with `TenantId`: not found is `404 STAFF_NOT_FOUND`; found but without an active skill on the booking's local date is `409 STAFF_CANNOT_PERFORM` (default codes).
- The booking stores `StaffId` (and `RoomId` or `DeviceId` when needed), `DurationMinutes` and `PriceMinor` copied at booking; later skill or price changes never rewrite it.
- Overlap is stopped by the exclusion constraint of `domains/booking/double-booking.md` (`CREATE EXTENSION btree_gist`, `EXCLUDE USING gist ("TenantId" WITH =, "ResourceId" WITH =, tstzrange("OccupiedFrom", "OccupiedUntil", '[)') WITH &&) WHERE ("Status" IN ('Held', 'Confirmed'))`), never by a read-then-insert check.
- "Any staff" tries candidates in the stated order, each insert inside a savepoint (a nested `Tx.transaction`), because after a `23P01` the outer transaction is aborted; all candidates rejected is `409 SLOT_TAKEN`.
- Candidates are capped (default 10 per request); the cap is a performance limit, not a business rule.
- A service needing several resources inserts one occupancy row per resource in one transaction, ordered by resource id (`domains/booking/double-booking.md` Advanced); any rejection rolls back the whole combination.

### Standard — adds

- Candidate list = staff with an active skill, minus those busy in the occupied range, ordered by that day's booking count, from two queries: skills joined with a grouped count of bookings for the day, and busy intervals for the range. Never one query per staff.
- Slot listing per service shows a slot when any candidate is free; when prices differ per staff, the list shows the price of the staff that would be assigned, or a range.
- "Prefer X" falls back to any staff; "only X" never does. The choice is stored on the booking.
- Absence: marking a staff member absent lists their affected bookings; each is moved by one `UPDATE` of `StaffId` to a candidate (the constraint checks it), and bookings with no candidate are flagged and the customer told. Nothing is cancelled automatically.
- Removing a skill or its expiry flags future bookings that depend on it; they stay valid until staff act.
- Room or device pools ("any room of type X") use the same resolution and ordering.

### Advanced — adds

- Skill levels (`Senior`, `Junior`) carry their own price tier; the customer picks a tier, the server picks the person.
- Staff working in several branches get a travel buffer between bookings in different branches, as part of the occupied range.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Any staff": 3 qualified, 2 busy | Assigned to the third; if a parallel booking takes them first, the savepoint rolls back and the next candidate is tried; none left → `409 SLOT_TAKEN` |
| Customer posts a `StaffId` of another tenant | `404 STAFF_NOT_FOUND` |
| Customer posts a `StaffId` without the skill | `409 STAFF_CANNOT_PERFORM` |
| Skill `ActiveTo` is yesterday, booking for tomorrow | Not a candidate; explicit request gets `409 STAFF_CANNOT_PERFORM` |
| Staff override 60 minutes, service default 45 | That staff's slots use 60; the booking stores 60 |
| Staff deactivated with 30 future bookings | Listed for reassignment; none cancelled; slots for that staff disappear |
| Two staff with equal load | Lowest id wins, so the choice and the tests are deterministic |
| Staff plus room: staff free, every room taken | The whole combination rolls back; next staff with a free room is tried up to the cap; else `409 SLOT_TAKEN` |
| Old bookings with `StaffId NULL` from a previous "any" design | `NULL` never conflicts under `=` in the exclusion constraint, so they block nothing: a migration assigns them or lists them before go-live |
| Data at 100×: 300 staff, "any" search for one slot | One skills query on index `(TenantId, ServiceId)`, one grouped bookings query for the day on index `(TenantId, ResourceId, StartsAt)`, at most 10 insert attempts; never one query per staff member |
| Twice / parallel: two customers book "any staff" for the same slot with two staff free | Each ends with a different staff member; the second's first try hits `23P01` and moves on; never both on one person |

## Example — Standard, Bun + Hono + Drizzle

```ts
const PgCode = (E: unknown) => { const C = (E as { cause?: { errno?: string; code?: string } }).cause; return C?.errno ?? C?.code ?? (E as { code?: string }).code }

export async function BookAnyStaff(Input: TAnyStaffBooking, Now: Date) {
  const Candidates = await CandidateStaff(Input.TenantId, Input.ServiceId, Input.LocalDate, Input.OccupiedFrom, Input.OccupiedUntil, 10)
  if (!Candidates.length) throw new AppError("SLOT_TAKEN", 409)
  return db.transaction(async (Tx) => {
    for (const C of Candidates) {
      try {
        return await Tx.transaction(async (Sp) => {
          const [Row] = await Sp.insert(Bookings).values({
            TenantId: Input.TenantId, CustomerId: Input.CustomerId, ServiceId: Input.ServiceId, ResourceId: C.StaffId,
            StartsAt: Input.StartsAt, EndsAt: new Date(Input.StartsAt.getTime() + C.DurationMinutes * 60_000),
            OccupiedFrom: Input.OccupiedFrom, OccupiedUntil: new Date(Input.StartsAt.getTime() + (C.DurationMinutes + Input.BufferAfterMinutes) * 60_000),
            DurationMinutes: C.DurationMinutes, PriceMinor: C.PriceMinor, Status: "Confirmed", StaffChoice: "Any",
          }).returning()
          return Row
        })
      } catch (Err) {
        if (PgCode(Err) !== "23P01") throw Err
      }
    }
    throw new AppError("SLOT_TAKEN", 409)
  })
}
```

`CandidateStaff` returns staff with an active skill on `LocalDate`, the effective duration and price (`COALESCE` of override and service default) and orders them by that day's booking count, then `StaffId`, with a `LIMIT`. The nested `Tx.transaction` is a savepoint, so one rejected insert does not abort the outer transaction.

## Verify

- [ ] `[M]` A booking for a staff id of another tenant returns `404` and inserts nothing.
- [ ] `[M]` 10 parallel "any staff" bookings for one slot with 3 qualified staff: exactly 3 succeed, each on a different person.
- [ ] `[S]` Marking a staff member absent moves bookings that have a free candidate and flags the rest; none are cancelled.
- [ ] `[S]` Changing a staff price leaves existing bookings' `PriceMinor` unchanged.
- [ ] `[A]` A branch-to-branch pair of bookings without the travel buffer is rejected.

## Pitfalls

- **Catching `23P01` and trying the next insert in the same transaction** → "current transaction is aborted" → savepoint per attempt.
- **Storing "any" as `NULL` staff** → the constraint ignores it and the slot is double-sold → resolve to a concrete id at booking.
- **Picking the candidate in the browser** → customers choose busy or unqualified staff → server resolution.
- **One availability query per staff member** → slow at scale → two set queries.

## Related

`domains/booking/availability.md` · `domains/booking/double-booking.md` · `domains/booking/cancellations.md` · `domains/healthcare/doctor-schedules.md` · `backend/data/concurrency.md` · `backend/data/multi-tenancy.md`
