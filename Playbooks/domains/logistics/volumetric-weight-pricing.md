# Volumetric weight and re-weighing

- **Situation:** chargeable weight from dimensions ("الوزن الحجمي"), a big light box priced like a heavy one, the volumetric divisor (5000 or 6000), merchants declaring 1 kg for a 5 kg parcel, re-weighing and measuring at the hub (scale, dimension scanner), weight adjustment charges on the merchant statement, "you charged me more than the quote", multi-piece shipments.
- **Skip when:** every parcel is priced flat per zone with no weight brackets (`domains/commerce/shipping.md`); air and sea freight by W/M or per container is `domains/logistics/freight-forwarding.md`. The rest of the price (zones, tiers, surcharges, VAT) is `domains/logistics/zones-pricing.md`.
- **Decision:** chargeable weight is computed only on the server, per piece, in integer grams: each dimension rounded up to a whole centimetre, volumetric grams = `ceil(L × W × H × 1000 / Divisor)`, chargeable = `max(actual, volumetric)` rounded up to the service's increment; the booking keeps the declared values and the quote, and a hub measurement that beats the declared chargeable weight by more than the tolerance becomes a separate `WeightAdjustments` row priced with the booked rate version, never an edit of the quote. Divisor, increment and tolerance are dated rate-version data the owner sets; integer units, server computation and the untouched booking stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Merchants declare weight and dimensions; the server computes chargeable weight at booking |
| Standard | Hub re-weighing, tolerance, adjustment lines on the merchant statement, disputes with evidence |
| Advanced | Dimension scanners and connected scales, calibration tracking, per-merchant accuracy scores and auto-holds |

## Rules

### Minimum — always, never cut

- Units follow `backend/data/units-of-measure.md` and `domains/logistics/zones-pricing.md`: weights in integer grams, dimensions in integer millimetres as measured (declared centimetres with one decimal convert once at the edge), never floats in kg.
- Edge bounds: grams 1–1,000,000 per piece, each dimension 10–3,000 mm, at most 50 pieces per shipment; anything else → `400 VALIDATION_FAILED` with `Details` per field (`Pieces.2.LengthMm`).
- `Divisor` (cm³ per kg), `IncrementG` (e.g. 500) and `PerPiece` live on the rate version, per service: common values are 5,000 for express and 6,000 for air cargo, but couriers differ; take them from the owner's or carrier's current rate card, dated.
- Round each dimension up to whole cm before multiplying (`302 mm → 31 cm`), divide once with ceiling, then round the chargeable weight up to the increment: one function, one test file, no rounding anywhere else.
- `PerPiece = true` (default for parcels): each piece is rounded on its own and the results summed; `false`: total actual vs total volumetric, rounded once. Mixing the two gives different prices for the same boxes.
- Service limits per piece (bike: e.g. 10 kg and 50 cm longest side) → `409 OVER_SERVICE_LIMIT` at booking, the code zones-pricing uses.
- Merchants see only their own measurements and adjustments; another merchant's or tenant's delivery id → `404`.

### Standard — adds

- Hub measurement is a `ParcelMeasurements(DeliveryId, PieceNo, Source, WeightG, LengthMm, WidthMm, HeightMm, DeviceId, MeasuredBy, PhotoFileId, MeasuredAt)` row; `Source` is `HubScale`, `DimScanner` or `Manual`; manual entries need a photo of the parcel on the scale.
- Tolerance (default: the larger of 200 g and 5% of the declared chargeable weight, checked before the increment rounding): within it, no adjustment and nothing shown to the merchant.
- Above it, the delivery is re-priced with its own booked `RateVersionId` and the measured chargeable weight; `DeltaMinor = Repriced − Booked` becomes a `WeightAdjustment` price line with its own VAT line (`domains/billing/vat-egypt.md`), charged to the merchant's account, never added to the COD amount the customer pays at the door.
- Measured lower than declared: no refund by default; the owner may switch on refunds per contract, then the delta is negative with the same rules.
- One live adjustment per delivery (the re-price covers the whole shipment), written once every piece is measured: unique `(TenantId, DeliveryId) WHERE "Status" <> 'Reversed'`; statuses `Applied → Disputed → Upheld | Reversed`.
- A merchant may dispute within N days (default 7); the disputed line is held off the payout netting until decided; a reversal is a new reversing line, never a deleted one.
- Adjustments land on the merchant statement of the week they are applied; a closed statement is never edited.
- A measured piece over the service limit opens a `ServiceMismatch` exception (move to a van service, price the difference) instead of a silent pass.

### Advanced — adds

- Scales and dimension scanners are registered devices with a calibration certificate and expiry; measurements from a device past its expiry are stored but never charged (confirm local legal-metrology needs with the owner).
- Per-merchant accuracy: share of parcels adjusted in the last 30 days; above a threshold, new bookings for that merchant require measured dimensions before pickup or carry a fixed padding the contract allows.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Piece 302 × 200 × 100 mm, 800 g, divisor 5,000, increment 500 g | 31 × 20 × 10 = 6,200 cm³ → 1,240 g volumetric → chargeable 1,500 g; the test pins every step |
| Pillow box 600 × 400 × 400 mm, 7 kg | 96,000 cm³ → 19,200 g volumetric → 19,500 g chargeable; the bracket for 19.5 kg prices it, not 7 kg |
| Declared 1,000 g, measured 1,040 g | Within tolerance (200 g); no adjustment row, no line |
| Declared 1 kg, measured 4.6 kg, statement already closed for that week | Adjustment `Applied` with photo and device; delta priced at the booked rate version; appears on the current week's statement |
| Merchant disputes with an unboxing video | `Disputed`; the line is held out of the payout netting; a supervisor upholds or reverses; reversal is a negative line |
| Measurement from a scale whose calibration expired yesterday | Stored with `Chargeable = false`; no adjustment; the hub is alerted to recalibrate |
| Dimensions `0`, `−5`, `4,000` mm or 60 pieces | `400 VALIDATION_FAILED` with `Details` per field |
| Merchant B requests the adjustment of merchant A's parcel | Lookup filters `TenantId` and `MerchantId` → `404` |
| Largest allowed piece, 3,000 mm on every side | 300 × 300 × 300 cm × 1000 = 2.7 × 10^10 before division, inside `Number.MAX_SAFE_INTEGER`; the function asserts `Number.isSafeInteger` anyway |
| Data at 100×: 200k parcels a day through dimension scanners | Measurements posted in batches of up to 500, one multi-row insert; adjustments computed by a job per batch with the rate version cached by id; no per-parcel round trip on the belt |
| Twice / parallel: the scanner posts the same piece twice, or two stations measure it | Both measurements are stored; the adjustment insert hits unique `(TenantId, DeliveryId)` on live adjustments, so the second conflicts and returns the existing adjustment; one charge |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TPiece = { WeightG: number; LengthMm: number; WidthMm: number; HeightMm: number }
type TWeightRule = { Divisor: number; IncrementG: number; PerPiece: boolean }

const CeilDiv = (A: number, B: number) => Math.floor((A + B - 1) / B)

function VolumetricG(P: TPiece, Divisor: number) {
  const Cm3 = CeilDiv(P.LengthMm, 10) * CeilDiv(P.WidthMm, 10) * CeilDiv(P.HeightMm, 10)
  const Scaled = Cm3 * 1000
  if (!Number.isSafeInteger(Scaled)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Pieces", Code: "too_big" }])
  return CeilDiv(Scaled, Divisor)
}

export function ChargeableGrams(Pieces: TPiece[], R: TWeightRule) {
  const Round = (G: number) => CeilDiv(G, R.IncrementG) * R.IncrementG
  if (R.PerPiece) return Pieces.reduce((Sum, P) => Sum + Round(Math.max(P.WeightG, VolumetricG(P, R.Divisor))), 0)
  const Actual = Pieces.reduce((Sum, P) => Sum + P.WeightG, 0)
  const Volumetric = Pieces.reduce((Sum, P) => Sum + VolumetricG(P, R.Divisor), 0)
  return Round(Math.max(Actual, Volumetric))
}

export function NeedsAdjustment(DeclaredRawG: number, MeasuredRawG: number) {
  const Tolerance = Math.max(200, CeilDiv(DeclaredRawG * 5, 100))
  return MeasuredRawG > DeclaredRawG + Tolerance
}
```

Pure functions, tested with the table rows above; `DeclaredRawG` and `MeasuredRawG` are `max(actual, volumetric)` before the increment rounding. The caller inserts the adjustment with `onConflictDoNothing` on the live-adjustment index and re-prices through `PriceDelivery` of `domains/logistics/zones-pricing.md` with the booked rate version. Typechecked with TypeScript 5.9; the two volumetric rows and the tolerance row were run through this code with Bun.

Other stacks: the same integer formula; in SQL use `ceil(x::numeric / d)`, never float division.

## Verify

- [ ] `[M]` `ChargeableGrams` gives 1,500 g for 302 × 200 × 100 mm, 800 g, divisor 5,000, increment 500.
- [ ] `[M]` A client-sent chargeable weight is ignored; the server recomputes it.
- [ ] `[S]` A 4.6 kg measurement on a 1 kg declaration adds one adjustment line priced at the booked rate version; posting it again adds none.
- [ ] `[S]` A COD amount never changes because of an adjustment.
- [ ] `[A]` A measurement from an expired-calibration scale produces no charge.

## Pitfalls

- **`L * W * H / 5000` in float kg** → `1.2399999` prices one bracket low → integer mm, ceiling division, grams.
- **Overwriting the booked weight with the hub's** → the quote, invoice and dispute evidence disagree → separate measurement and adjustment rows.
- **Re-pricing the adjustment with today's rates** → merchants charged rate changes they never agreed to → booked `RateVersionId`.
- **Adding the adjustment to COD** → the customer pays more than the checkout showed → merchant account.

## Related

`domains/logistics/zones-pricing.md` · `backend/data/units-of-measure.md` · `domains/logistics/hubs-line-haul-manifests.md` · `domains/logistics/freight-forwarding.md` · `integrations/scales-barcode-scanners.md` · `domains/marketplace/vendor-payouts.md` · `domains/billing/vat-egypt.md`
