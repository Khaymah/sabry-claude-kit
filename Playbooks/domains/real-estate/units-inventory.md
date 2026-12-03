# Real-estate units inventory

- **Situation:** a developer or brokerage sells units in projects, phases and buildings; unit status (available, hold, reserved, sold); "الوحدة اتحجزت لعميلين", two sales agents holding the same apartment, price lists per phase, availability grid per building.
- **Skip when:** the project only lists units for third parties without selling them (`domains/real-estate/property-listings.md`), or the developer's ERP owns unit status and this app only reads it.
- **Decision:** a unit's status lives in one column changed only by guarded transitions (`UPDATE … WHERE "Status" = <expected> RETURNING`), so the database lets exactly one claim win; every hold, reservation and release is also an append-only `UnitClaims` row carrying the price snapshot. Statuses, hold length and codes the owner stated or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One project, a few agents, status changed from an admin screen |
| Standard | Several projects or phases, many agents or brokers, holds with expiry, price lists |
| Advanced | Public launches with hundreds of buyers at once, broker portals, several developers on one platform |

## Rules

### Minimum — always, never cut

- Hierarchy `Projects → Phases → Buildings → Units`, every row carries `TenantId`; `Units (TenantId, Id, ProjectId, BuildingId, Code, UnitType, Bedrooms, AreaM2x100, PriceMinor, Status, HoldExpiresAt)` with `ProjectId` copied from the building so matching filters by project on one index (`domains/real-estate/lead-unit-matching.md`); unit `Code` is text, unique per `(TenantId, BuildingId, Code)` (`"B12-0304"` is not a number).
- `Units.Status` is one of `Available`, `Held`, `Reserved`, `Contracted`, `Blocked` (developer withheld), `Handed`. Allowed transitions are one table in code (`domains/commerce/order-state-machine.md`).
- Every status change is a conditional `UPDATE` with the expected status in `WHERE`; no row back is `409 UNIT_NOT_AVAILABLE` (default code). Never read the status, check it in JS, then write (`backend/data/concurrency.md`).
- Price is `PriceMinor bigint` in piasters: a 12,500,000 EGP unit is 1,250,000,000 minor units, above 2^31 (`backend/data/money.md`). Area is an integer in the smallest unit you sell by (cm² or m² × 100), never a float.
- A buyer and a sale always read the unit through the tenant filter; a broker sees only units released to his brokerage (`backend/auth/scoped-access.md`).

### Standard — adds

- `UnitClaims (TenantId, UnitId, Kind, PartyId, AgentId, PriceMinor, PriceListId, ExpiresAt, Status, CreatedAt)` written in the same transaction as the status change. A partial unique index on `(TenantId, UnitId) WHERE "Status" = 'Active'` makes "one active claim per unit" a constraint, not an `if`.
- Hold = `Held` with `ExpiresAt` (default 48 h, owner's value wins). An expired hold counts as free: the claim `WHERE` accepts `Status = 'Held' AND "HoldExpiresAt" < now()`, and a job marks expired claims every few minutes so lists stay honest.
- Hold → `Reserved` only when the reservation payment is confirmed (cleared, not "cheque received"); the reservation keeps the hold's price snapshot.
- Price lists are versioned rows `(PhaseId, EffectiveFrom)`; a claim stores the `PriceListId` and `PriceMinor` it was made at. Publishing a new price list never changes an existing claim.
- Limits per agent (max active holds, default 3) are a conditional count inside the claim transaction, with the agent's row locked.
- Release (`Held`/`Reserved` → `Available`) writes a claim row with the reason and actor (`backend/data/audit-log.md`); a unit returning from a cancelled contract comes back only through `domains/real-estate/contracts.md`.

### Advanced — adds

- Launch day: buyers queue with a priority (EOI number, payment time); a worker assigns units in queue order, one transaction per buyer; the public grid reads a cached projection refreshed on each change.
- Merging or splitting units closes the old rows as `Merged`/`Split` and creates new ones linked by `SourceUnitIds`; never edit a sold unit's code or area in place.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hold expired 1 minute ago, another agent claims | Second claim succeeds; the first agent's claim is marked `Expired` in the same transaction |
| Reservation payment clears after the hold expired and the unit went to someone else | No reservation; the payment is refunded through the refund flow, never attached to a different unit silently |
| Reservation payment clears after expiry, unit still free | Re-claimed atomically at the original snapshot price if the owner allows, else at the current price list |
| New price list published while 40 units are held | Holds keep their snapshot price until they expire or convert |
| Unit `Blocked` by management while an agent's hold is active | Block transition requires `Available` or cancels the hold with a reason; never two parallel truths |
| Area entered as `"125.5"` m² with `m² × 100` storage | Stored as `12550`; `"125.555"` is a 400 |
| Hold "until end of day" | End of the day in `Africa/Cairo`, stored as a UTC instant (`backend/data/time-zones.md`) |
| Old units imported with status `Sold` and no claim row | Migrated with a synthetic `Contracted` claim marked `Imported`; new rules apply only to new transitions |
| Data at 100×: 50,000 units, grid per building, counts per status | Index `(TenantId, BuildingId, Status)`; status counts via one `GROUP BY`; grid pages by building, never the whole project |
| Broker holds a unit id not released to his brokerage | The scoped `WHERE` matches nothing: `409 UNIT_NOT_AVAILABLE`, same as a taken unit, nothing about the unit is returned |
| Twice / parallel: two agents press "hold" on the same unit in the same second | One conditional `UPDATE` matches; the other gets `409 UNIT_NOT_AVAILABLE` with the current status |
| Same agent double-taps "hold" | Second call finds the unit `Held` by the same agent and returns the existing claim (`200`), no second row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function HoldUnit(TenantId: string, UnitId: string, Agent: TAgent, PartyId: string) {
  const AgentId = Agent.Id
  return db.transaction(async (Tx) => {
    const [Unit] = await Tx.update(Units)
      .set({ Status: "Held", HeldBy: AgentId, HoldExpiresAt: sql`now() + interval '48 hours'` })
      .where(and(
        eq(Units.TenantId, TenantId), eq(Units.Id, UnitId), VisibleToAgent(Units, Agent),
        or(eq(Units.Status, "Available"), and(eq(Units.Status, "Held"), lt(Units.HoldExpiresAt, sql`now()`))),
      ))
      .returning()
    if (!Unit) {
      const [Mine] = await Tx.select().from(UnitClaims)
        .where(and(eq(UnitClaims.TenantId, TenantId), eq(UnitClaims.UnitId, UnitId), eq(UnitClaims.AgentId, AgentId), eq(UnitClaims.Status, "Active")))
      if (Mine) return Mine
      throw new AppError("UNIT_NOT_AVAILABLE", 409)
    }
    await Tx.update(UnitClaims).set({ Status: "Expired" })
      .where(and(eq(UnitClaims.TenantId, TenantId), eq(UnitClaims.UnitId, UnitId), eq(UnitClaims.Status, "Active")))
    const [Claim] = await Tx.insert(UnitClaims).values({
      TenantId, UnitId, AgentId, PartyId, Kind: "Hold", Status: "Active",
      PriceMinor: Unit.PriceMinor, PriceListId: Unit.PriceListId, ExpiresAt: Unit.HoldExpiresAt,
    }).returning()
    return Claim
  })
}
```

`VisibleToAgent` adds the brokerage release filter for brokers (`backend/auth/scoped-access.md`), so a unit not released to him matches nothing and answers like a taken unit. Other stacks: the same conditional update and partial unique index; Prisma `updateMany` with the status condition and a `count` check.

## Verify

- [ ] `[M]` 20 parallel holds on one unit → exactly one `Held`, 19 × 409.
- [ ] `[M]` `grep` finds no unit status write without the expected status in `WHERE`.
- [ ] `[S]` A new price list leaves every active claim's `PriceMinor` unchanged.
- [ ] `[S]` After the hold expiry, another agent's hold succeeds and the old claim reads `Expired`.
- [ ] `[A]` Launch-day queue of 500 buyers for 100 units assigns each unit once, in queue order.

## Pitfalls

- **Status as free text edited in an admin form** → a sold unit shows available → transitions only through guarded functions.
- **Price read from the unit at contract time** → buyer pays the new list price → snapshot on the claim.
- **Expiry only by a cron** → a unit stays blocked until the job runs → the claim `WHERE` treats expired holds as free.
- **`integer` price column** → overflow above 21.4 million EGP → `bigint`.

## Related

`backend/data/concurrency.md` · `backend/data/money.md` · `domains/inventory/reservations.md` · `domains/real-estate/payment-plans.md` · `domains/real-estate/contracts.md` · `backend/auth/scoped-access.md`
