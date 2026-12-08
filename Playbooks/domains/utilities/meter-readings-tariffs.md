# Meter reading routes and tariff classes

- **Situation:** a utility operator (water company, electricity distributor, gas, a compound or industrial-zone operator) collects meter readings from readers walking routes with a handheld (كشاف / قارئ العدادات), photos of the dial, "the meter was locked", customer self-reads by photo, smart-meter feeds, meter exchange after a fault, a reading lower than last month, residential vs commercial tariff classes, a new tariff decree from a date, "القراية اتكتبت من المكتب".
- **Skip when:** consumption math, roll-over, CT multipliers, tier pricing, estimates and cumulative correction are already `domains/real-estate/utility-meter-billing.md` (this file adds capture and classes on top); producing statements and disconnection (`domains/utilities/postpaid-billing-cycles.md`); readings arriving as device telemetry (`domains/iot/telemetry-ingest.md`).
- **Decision:** each period opens one `ReadingTasks` row per meter on a reader's route; a reading is accepted only against its open task, moves forward from the meter's baseline (the last valid reading or a later `MeterReplacements` row), a lower value passes only as a plausible roll-over or because a replacement row explains it, and a value above the task's ceiling needs a second identical entry plus a photo and is stored `Suspect`; the reader never sees the expected value. Each account has a dated tariff class, and tariffs are dated tier rows per `(Kind, TariffClass)` entered from the regulator's decree or the owner's contract. Names, codes and factors are defaults when the project has none; forward-only readings, dated tariffs confirmed with the regulator or owner, and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One reader, one tariff class, readings typed into the back office |
| Standard | Routes and handhelds offline, photos, skip codes, meter exchanges, several tariff classes |
| Advanced | Smart-meter feeds next to manual reads, customer self-reads, reader fraud analytics, retroactive tariff decrees |

## Rules

### Minimum — always, never cut

- Readings use `MeterReadings` of `domains/real-estate/utility-meter-billing.md` (integer thousandths, unique `(TenantId, MeterId, ReadDate)`, `Status` `Valid` / `Suspect` / `Rejected`; this file adds `ReaderId`); `ReadDate` is the tenant-local date of the visit (`backend/data/time-zones.md`).
- Forward only: a value below the baseline is accepted only when the dial wrapped (`10^Digits × 1000 − Base + Value` within the ceiling) or a `MeterReplacements (TenantId, MeterId, ReplacedOn, OldMeterId, OldFinalMilli, NewInitialMilli, Reason, WorkOrderId)` row (`MeterId` is the new meter) dated on or before it sets a new baseline; otherwise `409 READING_DECREASED` and nothing is stored.
- A replacement row is written by the field crew's work order with the old meter's final reading and the new meter's initial reading, both photographed; the bill sums both segments (old final minus old previous, plus new value minus new initial).
- Tariffs: `UtilityTariffs` carries `TariffClass` (`Residential`, `Commercial`, `Industrial`, `Agricultural`, `Government`, the regulator's list) and stays non-overlapping per `(TenantId, Kind, TariffClass)` (`backend/data/effective-dating.md`); tier values are entered from the decree and confirmed with the regulator or the owner, never constants in code.
- `AccountTariffClasses (TenantId, AccountId, TariffClass, ValidFrom, ValidTo)` is effective-dated too: a class change from a date splits consumption by days like a tariff change.
- Every read and write filters `TenantId`; a reader sees and submits only his own open tasks; another reader's or tenant's meter is `404 READING_TASK_NOT_FOUND`.

### Standard — adds

- `ReadingTasks (TenantId, MeterId, PeriodKey, ReaderId, Status, Digits, MaxDailyMilli)` unique `(TenantId, MeterId, PeriodKey)`, created when the cycle's window opens; `MaxDailyMilli` (dial thousandths, before the meter's multiplier) is the owner's factor (default 3) × the meter's average daily consumption of the last three valid periods, with a floor for new meters.
- The handheld downloads the route (stops in walk order, at most 500 per download) without expected values or last readings; showing them invites readings copied from the screen ("قراية مكتبية").
- Above the ceiling: `409 READING_NEEDS_CONFIRMATION` until the reader enters the same value again with a dial photo; then it is stored `Suspect` and the bill waits for review.
- Skip codes instead of a reading: `NoAccess`, `Locked`, `MeterDamaged`, `Unsafe`, `MeterNotFound`, `Demolished`; the meter is estimated (`domains/real-estate/utility-meter-billing.md`) and `MeterDamaged` opens a replacement work order.
- Readings sync through the offline outbox (`mobile/offline-sync.md`); a resent identical reading for a done task returns the stored row; a different value for a done task is `409 READING_EXISTS` and goes to the supervisor.
- Every reading stores the handheld's GPS fix and time; a fix more than 100 m from the meter's location, or a whole route read in minutes, is flagged for the supervisor.
- Tariff decrees published after their effective date: new dated rows; issued bills are never re-priced, the difference is an adjustment charge on the next statement only if the owner decides so.

### Advanced — adds

- Smart-meter feeds write `Source = 'Feed'` readings with the device timestamp; a manual read for a feed meter is accepted only on a task the supervisor opened.
- Customer self-read by photo is stored `Suspect` until a reviewer or OCR with a confidence threshold confirms the digits; it never lowers a meter.
- Reader analytics: share of skips, suspect readings and readings ending in 0 or 5 per reader per month.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 5-digit dial: baseline 99,950, reading 30 | Roll-over: 80 units, within the ceiling, `Valid` |
| Baseline 12,500, reading 12,300, no replacement row | `409 READING_DECREASED`; nothing stored; supervisor queue |
| Meter swapped on 20 Nov (old final 120, new initial 0), reading 100 on 1 Dec | Baseline is the replacement row: 100 units on the new meter, plus the old segment on the bill |
| Crew installed a new meter but its work order has not synced | No task for the new meter: `404 READING_TASK_NOT_FOUND`, the handheld keeps the reading queued; once the replacement syncs the supervisor opens a task; a task whose meter has no reading or replacement row yet is `409 METER_NOT_ACTIVE` |
| Reading 4× the ceiling, typed once | `409 READING_NEEDS_CONFIRMATION`; after a matching second entry and a photo it is stored `Suspect` |
| Same reading resent by the offline outbox | Task already done, identical row found: `200` with the stored reading; no duplicate |
| Reader submits for a meter on another reader's route, or another tenant's meter id | `404 READING_TASK_NOT_FOUND`; nothing stored |
| Reading taken 23:50 Cairo on the 31st | `ReadDate` is the 31st (tenant-local), not the 1st from UTC |
| Account changes from Residential to Commercial on the 16th | Consumption split by days between the two classes' tariff rows |
| Decree effective 1 July published on 20 July | New rows from 1 July; July bills issued before the 20th stay as issued; adjustment only by the owner's decision |
| Data at 100×: 3M meters a month, 6,000 readers | Tasks created per cycle with `INSERT … SELECT … ON CONFLICT DO NOTHING`; baseline reads use `(MeterId, ReadDate DESC) WHERE "Status" = 'Valid'`; route downloads capped at 500 stops |
| Twice / parallel: the handheld's outbox and a manual retry submit the same meter at once | Task row locked `FOR UPDATE`; unique `(TenantId, MeterId, ReadDate)`; the second sees the task `Done` and gets the stored row if identical, else `409 READING_EXISTS`; a re-read by another reader needs the task reassigned, else `404 READING_TASK_NOT_FOUND` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitReading(Tx: TTx, TenantId: string, ReaderId: string, In: TInput) {
  const [Task] = await Tx.select().from(ReadingTasks)
    .where(and(eq(ReadingTasks.TenantId, TenantId), eq(ReadingTasks.MeterId, In.MeterId), eq(ReadingTasks.PeriodKey, In.PeriodKey), eq(ReadingTasks.ReaderId, ReaderId)))
    .for("update")
  if (!Task) throw new AppError("READING_TASK_NOT_FOUND", 404)
  if (Task.Status !== "Open") {
    const [Same] = await Tx.select({ Id: MeterReadings.Id, Status: MeterReadings.Status }).from(MeterReadings)
      .where(and(eq(MeterReadings.TenantId, TenantId), eq(MeterReadings.MeterId, In.MeterId), eq(MeterReadings.ReadDate, In.ReadDate), eq(MeterReadings.ValueMilli, In.ValueMilli), eq(MeterReadings.ReaderId, ReaderId)))
    if (Same) return Same
    throw new AppError("READING_EXISTS", 409)
  }
  const Before = and(eq(MeterReadings.TenantId, TenantId), eq(MeterReadings.MeterId, In.MeterId), lt(MeterReadings.ReadDate, In.ReadDate), eq(MeterReadings.Status, "Valid"))
  const [Last] = await Tx.select({ On: MeterReadings.ReadDate, Milli: MeterReadings.ValueMilli }).from(MeterReadings).where(Before).orderBy(desc(MeterReadings.ReadDate)).limit(1)
  const [Swap] = await Tx.select({ On: MeterReplacements.ReplacedOn, Milli: MeterReplacements.NewInitialMilli }).from(MeterReplacements)
    .where(and(eq(MeterReplacements.TenantId, TenantId), eq(MeterReplacements.MeterId, In.MeterId), sql`${MeterReplacements.ReplacedOn} <= ${In.ReadDate}::date`))
    .orderBy(desc(MeterReplacements.ReplacedOn)).limit(1)
  const Base = Swap && (!Last || Swap.On >= Last.On) ? Swap : Last
  if (!Base) throw new AppError("METER_NOT_ACTIVE", 409)
  const Days = BigInt(Math.max(1, (Date.parse(In.ReadDate) - Date.parse(Base.On)) / 86_400_000))
  const Used = In.ValueMilli >= Base.Milli ? In.ValueMilli - Base.Milli : 10n ** BigInt(Task.Digits) * 1000n - Base.Milli + In.ValueMilli
  const Limit = Task.MaxDailyMilli * Days
  if (In.ValueMilli < Base.Milli && Used > Limit) throw new AppError("READING_DECREASED", 409)
  const Suspect = Used > Limit
  if (Suspect && (!In.Confirmed || !In.PhotoId)) throw new AppError("READING_NEEDS_CONFIRMATION", 409)
  const [Row] = await Tx.insert(MeterReadings).values({
    TenantId, MeterId: In.MeterId, ReadDate: In.ReadDate, ValueMilli: In.ValueMilli, Source: "Manual", Status: Suspect ? "Suspect" : "Valid", PhotoId: In.PhotoId, ReaderId,
  }).onConflictDoNothing().returning({ Id: MeterReadings.Id, Status: MeterReadings.Status })
  if (!Row) throw new AppError("READING_EXISTS", 409)
  await Tx.update(ReadingTasks).set({ Status: "Done" }).where(and(eq(ReadingTasks.TenantId, TenantId), eq(ReadingTasks.Id, Task.Id)))
  return Row
}
```

Run against Postgres 16 with a 5-digit meter: 99,950 → 30 is accepted as a roll-over, a drop with no replacement is `READING_DECREASED`, the same drop after a replacement row is `Valid`, and a confirmed jump is stored `Suspect`. `In` is validated at the edge first: `ValueMilli` a non-negative integer below `10^Digits × 1000`, `ReadDate` not in the future and inside the task's window, `PhotoId` an upload of this reader. The handheld sends `Confirmed` only after the second identical entry.

Other stacks: the same task lock and baseline query in any ORM; the handheld can be Flutter or React Native with the offline outbox.

## Verify

- [ ] `[M]` No path stores a reading below the baseline without a roll-over within the ceiling or a replacement row.
- [ ] `[M]` Tariff rows for one `(Kind, TariffClass)` never overlap in dates; values trace to a decree or contract reference.
- [ ] `[S]` The route download contains no last reading or expected value.
- [ ] `[S]` Replaying a synced reading returns the stored row; a different value for the same task returns `409 READING_EXISTS`.
- [ ] `[A]` A feed meter refuses a manual reading without a supervisor task.

## Pitfalls

- **Showing last month's reading on the handheld** → readers copy and add a guess → hide it, check on the server.
- **Meter exchange handled by editing the old reading** → history and the previous bill no longer match → a replacement row with both values.
- **Tariff chosen from the unit type at bill time** → class changes rewrite history → dated class rows per account.
- **Rejecting a confirmed high reading** → real leaks never billed or found → store `Suspect` and review.

## Related

`domains/real-estate/utility-meter-billing.md` · `domains/utilities/postpaid-billing-cycles.md` · `backend/data/effective-dating.md` · `mobile/offline-sync.md` · `domains/field-service/work-orders-dispatch.md` · `backend/files/uploads.md` · `backend/data/time-zones.md`
