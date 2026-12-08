# Livestock and flock records

- **Situation:** cattle and buffalo with ear tags, sheep and goats, dairy herds, poultry flocks (broilers, layers) and fish ponds counted by head; births, purchases, deaths (النافق), sales, transfers between barns, vaccinations and treatments, milk yields, feed use; "the count in the barn is 40 less than the system", "milk from a treated cow went to the collection centre", mortality jumped overnight.
- **Skip when:** the farm only grows crops (`domains/agriculture/crop-cycles.md`); a butcher or meat shop selling by weight (`integrations/scales-barcode-scanners.md`). Feed and medicine stock follow `domains/inventory/stock-ledger.md` and `domains/inventory/batches-expiry.md`.
- **Decision:** animals and flocks change only through append-only events (birth, purchase, death, sale, cull, transfer, count adjustment, treatment, weight, milk); a flock's head count is the sum of its signed `HeadDelta` events with a cached count updated by a guarded relative update that can never go below zero, a correction is a new event pointing to the one it corrects, and a treatment sets milk and meat withdrawal dates from dated drug-label rows so a sale for slaughter or a milk delivery inside the withdrawal is refused. Withdrawal periods, notifiable diseases and mortality thresholds are rows the farm's veterinarian confirms; codes and names are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One farm, head counts per flock or a register of tagged animals |
| Standard | Treatments with withdrawal periods, daily mortality, milk records, feed issues, physical counts |
| Advanced | Several farms and barns, breeding records, feed conversion and cost per kilo, offline barn app |

## Rules

### Minimum — always, never cut

- Tagged animals: `Animals(Id, TenantId, FarmId, TagNo, Species, Sex, BirthDate, DamId null, Status: Alive | Sold | Dead | Slaughtered, MilkBlockedUntil, MeatBlockedUntil)` with partial unique `(TenantId, TagNo) WHERE "Status" = 'Alive'` (tags are reused after an animal leaves); `AnimalEvents(Id, TenantId, AnimalId, Kind, EventAt, Data jsonb, CorrectsId null, RecordedBy, ClientMutationId)`.
- Counted groups: `Flocks(Id, TenantId, FarmId, HouseId, Species, PlacedOn, HeadCount bigint CHECK >= 0, MeatBlockedUntil, Status: Active | Depleted)`; `FlockEvents(Id, TenantId, FlockId, EventOn date, Kind: Placement | Mortality | Cull | Sale | TransferIn | TransferOut | CountAdjustment | Correction, HeadDelta int, Reason, CorrectsId null, RecordedBy, ClientMutationId)`.
- A negative event is `UPDATE "Flocks" SET "HeadCount" = "HeadCount" + $delta WHERE "TenantId" = $t AND "Id" = $f AND "HeadCount" + $delta >= 0 RETURNING` in the same transaction as the event; no row → `409 HEADCOUNT_NEGATIVE`.
- Events are never updated or deleted (no `UPDATE`/`DELETE` for the app role); a wrong entry gets a `Correction` event with the opposite delta and a reason.
- Every query and UPDATE filters `TenantId` and the user's farms; an animal, flock or event id outside them → `404`. Deltas are integers within bounds (mortality per event ≤ the flock's count, placement ≤ 1,000,000 head; weights in grams, milk in millilitres).
- Unique `(TenantId, ClientMutationId)` on both event tables, so the barn app's retries record once.

### Standard — adds

- Treatments: `DrugLabelRules(ProductId, Species, MilkWithdrawalHours, MeatWithdrawalDays, EffectiveFrom, Source)`; a treatment event sets `MilkBlockedUntil = GREATEST(current, EventAt + hours)` and `MeatBlockedUntil` the same way (for a flock, on the flock row).
- A milk collection record for a blocked animal → `409 WITHDRAWAL_ACTIVE` (the milk is recorded as discarded instead); a sale or slaughter while `MeatBlockedUntil` is in the future → `409 WITHDRAWAL_ACTIVE`, no override by the barn staff.
- Medicines and feed leave the store by `MoveStock(Reason = "Consumption", ReferenceType = "AnimalEvent" | "FlockEvent")`, batch-tracked for medicines.
- Daily mortality per flock: a job compares the day's `Mortality` with the vet's threshold (per species and age) and escalates to the vet and the farm manager once per flock and day (`backend/workflows/reminders-escalations.md`); suspected notifiable diseases follow the vet's reporting procedure, recorded as an event.
- Physical counts: the counted number becomes a `CountAdjustment` event of `Counted − HeadCount`, read under the flock row lock, with the counter's name; adjustments over the owner's threshold need a manager's approval (`domains/inventory/stock-adjustment-approvals.md`).
- Sales record head and live weight from the weighbridge ticket when trucks leave (`domains/agriculture/weighbridge-trading.md`).
- `EventOn` is the Cairo date the event happened, which may be earlier than the time it was keyed in; events more than 7 days back need a supervisor.

### Advanced — adds

- Breeding: inseminations, pregnancy checks, calvings linking `DamId`; calving interval reports.
- Feed conversion ratio and cost per kilo of live weight per flock from feed movements and sale weights.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 120 dead recorded on a flock with 100 left | `409 HEADCOUNT_NEGATIVE`; nothing recorded |
| Worker keyed 500 dead instead of 50 | `Correction` event +450 with a reason; both events stay; the count is right |
| Cow treated with an antibiotic of 72 h milk withdrawal at 08:00 Monday | Milk collection for her before Thursday 08:00 → `409 WITHDRAWAL_ACTIVE`; recorded as discarded milk |
| Sale for slaughter of a steer inside its meat withdrawal | `409 WITHDRAWAL_ACTIVE { Until }` |
| Tag 0457 sold last year is put on a newborn calf | Allowed: the partial unique covers alive animals only; history keeps both animals apart by id |
| Physical count 9,860, system 9,900 | `CountAdjustment` −40 with the counter's name; above the threshold it waits for approval |
| Mortality 3× the vet's threshold overnight | One escalation to the vet and manager for that flock and day |
| User of farm A records a death on farm B's flock or another tenant's | `404 FLOCK_NOT_FOUND` |
| Data at 100×: 40 broiler houses × 25,000 birds, dairy herd of 3,000 milked twice a day for years | Flock counts are one guarded update per event; milk records in one table indexed `(TenantId, AnimalId, EventAt)`, not partitioned (the `(TenantId, ClientMutationId)` key has no date, and a partitioned table's unique key must hold the partition column); daily reports from per-day aggregates |
| Twice / parallel: two workers record the same mortality from two phones | Different mutation ids are two events (real duplicates are caught at the daily count); the same mutation re-sent is one event |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RecordFlockEvent(Ctx: TCtx, In: { FlockId: string; Kind: "Mortality" | "Cull" | "Sale" | "TransferOut" | "Placement" | "TransferIn"; Head: number; EventOn: string; Reason?: string; ClientMutationId: string }) {
  if (!Number.isInteger(In.Head) || In.Head < 1 || In.Head > 1_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Head", Code: "out_of_range" }])
  const Delta = ["Placement", "TransferIn"].includes(In.Kind) ? In.Head : -In.Head
  return db.transaction(async (Tx) => {
    const [Flock] = await Tx.select({ Id: Flocks.Id }).from(Flocks)
      .where(and(eq(Flocks.TenantId, Ctx.TenantId), eq(Flocks.Id, In.FlockId), inArray(Flocks.FarmId, Ctx.BranchIds), eq(Flocks.Status, "Active"))).for("update")
    if (!Flock) throw new AppError("FLOCK_NOT_FOUND", 404)
    const [Event] = await Tx.insert(FlockEvents).values({ TenantId: Ctx.TenantId, FlockId: In.FlockId, EventOn: In.EventOn, Kind: In.Kind, HeadDelta: Delta, Reason: In.Reason ?? null, RecordedBy: Ctx.UserId, ClientMutationId: In.ClientMutationId })
      .onConflictDoNothing().returning({ Id: FlockEvents.Id })
    if (!Event) return { Duplicate: true }
    if (In.Kind === "Sale") await AssertNoWithdrawal(Tx, Ctx.TenantId, In.FlockId)
    const Updated = await Tx.update(Flocks).set({ HeadCount: sql`${Flocks.HeadCount} + ${Delta}` })
      .where(and(eq(Flocks.TenantId, Ctx.TenantId), eq(Flocks.Id, In.FlockId), sql`${Flocks.HeadCount} + ${Delta} >= 0`))
      .returning({ HeadCount: Flocks.HeadCount })
    if (Updated.length === 0) throw new AppError("HEADCOUNT_NEGATIVE", 409)
    return { Duplicate: false, HeadCount: Updated[0].HeadCount }
  })
}

export const ApplyTreatment = (Tx: TTx, TenantId: string, AnimalId: string, EventAt: Date, MilkHours: number, MeatDays: number) =>
  Tx.update(Animals).set({
    MilkBlockedUntil: sql`GREATEST(${Animals.MilkBlockedUntil}, ${EventAt.toISOString()}::timestamptz + make_interval(hours => ${MilkHours}))`,
    MeatBlockedUntil: sql`GREATEST(${Animals.MeatBlockedUntil}, ${EventAt.toISOString()}::timestamptz + make_interval(days => ${MeatDays}))`,
  }).where(and(eq(Animals.TenantId, TenantId), eq(Animals.Id, AnimalId), eq(Animals.Status, "Alive"))).returning({ Id: Animals.Id })
```

The flock is loaded and locked through the tenant and farm filter first, so a foreign id is `404` before any insert, and parallel events on one flock queue on that lock; a `HEADCOUNT_NEGATIVE` throw rolls the event back. The event table also has a composite foreign key `(TenantId, FlockId)` to `Flocks`. `AssertNoWithdrawal` throws `409 WITHDRAWAL_ACTIVE` when the flock's `MeatBlockedUntil` is in the future. Withdrawal hours and days come from the `DrugLabelRules` row in force on the treatment date; the treatment event stores them. The block runs from the treatment's `EventAt`, not from when it was keyed in; `GREATEST` ignores a null, and the `Date` goes into raw SQL as `toISOString()` with `::timestamptz`.

Other stacks: the same signed events and guarded cache in any SQL database.

## Verify

- [ ] `[M]` Parallel mortality events can never push a flock's count below zero.
- [ ] `[M]` Sum of `HeadDelta` per flock equals `HeadCount` after a mixed test; the app role cannot update an event.
- [ ] `[S]` Milk collection and slaughter sale are refused inside the withdrawal and accepted after it.
- [ ] `[S]` A second treatment with a shorter withdrawal does not shorten the block (`GREATEST`).
- [ ] `[A]` Feed conversion per flock matches feed movements ÷ weight gained for a seeded cycle.

## Pitfalls

- **Head count typed over the old one** → deaths and theft disappear → signed events and a guarded cache.
- **Withdrawal kept in the vet's notebook** → treated milk reaches the collection centre → dates on the animal, checked at collection and sale.
- **Unique tag numbers forever** → farms cannot reuse tags → unique among alive animals.

## Related

`domains/agriculture/crop-cycles.md` · `domains/agriculture/weighbridge-trading.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/stock-adjustment-approvals.md` · `backend/workflows/reminders-escalations.md`
