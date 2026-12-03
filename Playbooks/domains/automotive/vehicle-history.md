# Vehicle identity and history

- **Situation:** a car record in a workshop, dealer, rental, fleet or insurance system: VIN or chassis number (رقم الشاسيه), engine number, plate number (رقم اللوحة) that changes when the car is relicensed or sold, owners over time, odometer readings (العداد) and suspected rollback (عداد مرجوع), the car's service history, the same car entered twice.
- **Skip when:** vehicles are only a free-text field on an invoice; rental fleet availability itself is `domains/booking/rentals-equipment-vehicles.md` (it can reuse this identity).
- **Decision:** a vehicle is identified by its normalised VIN (17 characters) or, when it has none, its chassis number, unique per tenant; plates and owners are effective-dated rows (`VehiclePlates`, `VehicleOwnerships`) with at most one current row each, so "who had plate X on date D" is a range query and a plate change never rewrites history; odometer readings are append-only rows whose drops are flagged, never rejected or overwritten. Field names and flags are defaults when the project has none; normalisation at the edge, the unique keys and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One workshop or showroom, a vehicle per customer, plate and VIN stored |
| Standard | Plate and owner history, odometer history with checks, service history shown to the current owner, duplicate merge |
| Advanced | Fleet or insurer scale, VIN decoding service, recall campaigns by VIN range, shared history across branches or partners |

## Rules

### Minimum — always, never cut

- Normalise at the edge: NFKC, upper-case, Arabic-Indic and Persian digits to ASCII, spaces, dashes and dots removed. 17 characters → VIN, must match `[A-HJ-NPR-Z0-9]` (no `I`, `O`, `Q`) → else `400 VALIDATION_FAILED` (`vin_invalid`); anything else is a chassis number of 5–30 `[A-Z0-9]`.
- The VIN check digit (position 9) is mandatory only for North American and some other markets: a mismatch is stored as `CheckDigitOk = false` and shown as a warning, never a rejection, because many cars sold in Egypt do not use it.
- `Vehicles(TenantId, IdentityKind ('VIN','Chassis'), IdentityKey, Make, Model, ModelYear, EngineNo, Colour, MergedIntoId)` with unique `(TenantId, IdentityKind, IdentityKey) WHERE "MergedIntoId" IS NULL`; creating an existing car → `409 VEHICLE_EXISTS` with its id, so staff open it instead.
- Plates are entered with a picker (up to three Arabic letters in reading order plus digits), not one free-text box, because mixed right-to-left typing reorders letters; `PlateKey` = letters folded by `NameKeyV2` (`domains/egypt/arabic-text-search.md`) + `-` + ASCII digits.
- `VehiclePlates(TenantId, VehicleId, PlateKey, ValidFrom, ValidTo)`: partial unique `(TenantId, PlateKey) WHERE "ValidTo" IS NULL` and `(TenantId, VehicleId) WHERE "ValidTo" IS NULL`. A plate change closes the current row and inserts the new one in one transaction with the vehicle row locked.
- Every query filters `TenantId`; a vehicle of another tenant → `404`. Customer-facing lookups need plate plus phone or VIN, never plate alone.

### Standard — adds

- `VehicleOwnerships(TenantId, VehicleId, CustomerId, ValidFrom, ValidTo)`, same one-current rule (partial unique `(TenantId, VehicleId) WHERE "ValidTo" IS NULL`); a sale closes the old row. The current owner sees the car's service history (dates, km, operations), never a previous owner's name, phone or invoice amounts.
- `OdometerReadings(TenantId, VehicleId, ReadingKm, ReadAt, Source ('JobCard','Survey','Sale','Customer'), SourceId, Flag)` append-only; `ReadingKm` an integer 0–2,000,000; one reading per `(Source, SourceId)`.
- A reading below the highest earlier effective reading is stored with `Flag = 'Rollback'` and alerts a manager; an average above 2,000 km per day since the last reading is `Flag = 'Suspect'` (likely a typo). The car is never refused because of a flag.
- Cluster or speedometer replacement is an `OdometerResets(VehicleId, At, OldKm, NewKm)` row entered by a manager; effective km after it = reading + (`OldKm` − `NewKm`).
- Duplicate cars (a typo in the VIN, a chassis number later found to be a VIN) are merged by a job that moves plates, owners, readings and job cards to the survivor in one transaction and sets `MergedIntoId` on the other (`domains/crm/contacts-dedup.md`).

### Advanced — adds

- VIN decoding (make, model, engine) from an external service runs after commit through the Outbox and fills empty fields only; staff edits win.
- Recall campaigns select vehicles by make, model and VIN serial range, then notify current owners (`domains/automotive/service-reminders-mileage.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| VIN typed `1m8-gdm9a xkp042788` | Normalised to `1M8GDM9AXKP042788`; check digit `X` matches |
| VIN with the letter `O` (`...O42788`) | `400 VALIDATION_FAILED` (`vin_invalid`); staff are told `O` is never used, probably `0` |
| European VIN whose position 9 is not a valid check digit | Saved with `CheckDigitOk = false` and a warning |
| Old car with an 11-character chassis number | Saved as `IdentityKind = 'Chassis'` |
| Plate `ط ب ع ١٢٣٤` and `طبع 1234` | Same `PlateKey`; the second is the same car |
| Plate reissued to another car after the first was scrapped | Allowed once the first row has `ValidTo`; "who had it on 1 March 2024" returns the car valid on that date |
| Odometer 85,000 km, last reading 120,000 km | Stored with `Flag = 'Rollback'`, manager alerted, the job card goes on |
| Reading 1,200,000 km a week after 60,000 km | `Flag = 'Suspect'`; staff asked to confirm; `2,000,001` → `400` |
| Customer portal looks up a plate that belongs to another customer's car | `404 VEHICLE_NOT_FOUND`; no owner data |
| Data at 100×: 5M vehicles, 50M readings | Lookups by unique `(TenantId, IdentityKind, IdentityKey)` and the partial plate index; readings indexed `(TenantId, VehicleId, EffectiveKm)`, the highest one read with `ORDER BY "EffectiveKm" DESC LIMIT 1`, never a full scan |
| Twice / parallel: the same job card saves its check-in reading twice | Unique `(TenantId, Source, SourceId)`: one row, one alert at most |
| Twice / parallel: two receptionists create the same car at once | Unique key: one insert wins, the other gets `409 VEHICLE_EXISTS` with the id |
| Twice / parallel: plate change and a sale for the same car at once | The vehicle row lock serialises them; each closes only the current row it sees |

## Example — Standard, Bun + Hono + Drizzle

```ts
const VinPattern = /^[A-HJ-NPR-Z0-9]{17}$/
const VinLetters = "ABCDEFGHJKLMNPRSTUVWXYZ"
const VinValues = [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4, 5, 7, 9, 2, 3, 4, 5, 6, 7, 8, 9]
const VinWeights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2]

export function VinCheckDigit(Vin: string) {
  const Sum = [...Vin].reduce((S, Ch, I) => S + (/\d/.test(Ch) ? Number(Ch) : VinValues[VinLetters.indexOf(Ch)]) * VinWeights[I], 0)
  const R = Sum % 11
  return R === 10 ? "X" : String(R)
}

export function NormaliseVehicleId(Raw: string) {
  const S = Raw.normalize("NFKC").toUpperCase().replace(/[٠-٩]/g, (D) => String(D.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (D) => String(D.charCodeAt(0) - 0x06f0)).replace(/[\s.\-]/g, "")
  if (S.length === 17) {
    if (!VinPattern.test(S)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Vin", Code: "vin_invalid" }])
    return { Kind: "VIN" as const, Key: S, CheckDigitOk: VinCheckDigit(S) === S[8] }
  }
  if (!/^[A-Z0-9]{5,30}$/.test(S)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Vin", Code: "chassis_invalid" }])
  return { Kind: "Chassis" as const, Key: S, CheckDigitOk: null }
}

export async function RecordOdometer(Tx: TTx, TenantId: string, VehicleId: string, ReadingKm: number, Source: string, SourceId: string) {
  if (!Number.isInteger(ReadingKm) || ReadingKm < 0 || ReadingKm > 2_000_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "ReadingKm", Code: "out_of_range" }])
  const [V] = await Tx.select({ Id: Vehicles.Id, OffsetKm: Vehicles.OdometerOffsetKm }).from(Vehicles)
    .where(and(eq(Vehicles.TenantId, TenantId), eq(Vehicles.Id, VehicleId))).for("update")
  if (!V) throw new AppError("VEHICLE_NOT_FOUND", 404)
  const [Last] = await Tx.select({ Km: OdometerReadings.EffectiveKm, At: OdometerReadings.ReadAt }).from(OdometerReadings)
    .where(and(eq(OdometerReadings.TenantId, TenantId), eq(OdometerReadings.VehicleId, VehicleId))).orderBy(desc(OdometerReadings.EffectiveKm)).limit(1)
  const Effective = ReadingKm + V.OffsetKm
  const Days = Last ? Math.max(1, (Date.now() - Last.At.getTime()) / 86_400_000) : 1
  const Flag = Last && Effective < Last.Km ? "Rollback" : Last && (Effective - Last.Km) / Days > 2_000 ? "Suspect" : null
  const Inserted = await Tx.insert(OdometerReadings).values({ TenantId, VehicleId, ReadingKm, EffectiveKm: Effective, Source, SourceId, Flag })
    .onConflictDoNothing().returning({ Id: OdometerReadings.Id })
  if (!Inserted.length) return { Flag: null, Replayed: true }
  if (Flag) await Enqueue(Tx, TenantId, "OdometerAlert", { VehicleId, Flag })
  return { Flag, Replayed: false }
}
```

`Vehicles.OdometerOffsetKm` is the sum of `OldKm − NewKm` over its resets, changed in the same transaction as each reset row. `OdometerReadings` has unique `(TenantId, Source, SourceId)` and an index `(TenantId, VehicleId, EffectiveKm)`. A retried job card or survey hits the unique key: no second row and no second alert.

Other stacks: the same keys and dated rows; a VIN library may decode, but the stored key is your normalised string.

## Verify

- [ ] `[M]` `1M8GDM9AXKP042788` gives check digit `X`; a VIN with `I`, `O` or `Q` is rejected.
- [ ] `[M]` Two creates of the same VIN in parallel: one 201, one 409.
- [ ] `[S]` After a plate change, the old plate resolves to the car only for dates inside its range.
- [ ] `[S]` A lower odometer reading is stored and flagged, not rejected.
- [ ] `[A]` A merge moves every child row and leaves no orphan pointing at the merged vehicle.

## Pitfalls

- **Plate as the vehicle's key** → history lost on relicensing and two cars sharing a reused plate → VIN or chassis key, plates dated.
- **Rejecting a VIN whose check digit fails** → cars imported from Europe or Asia cannot be entered → warn only.
- **`UPDATE "Vehicles" SET "Odometer" = …`** → rollback evidence destroyed → append-only readings.
- **Showing the full service history with previous owners' names** → personal data leak on resale → operations and km only.

## Related

`domains/automotive/workshop-job-cards.md` · `domains/automotive/service-reminders-mileage.md` · `domains/automotive/car-sales-installments.md` · `domains/egypt/arabic-text-search.md` · `domains/crm/contacts-dedup.md` · `domains/booking/rentals-equipment-vehicles.md`
