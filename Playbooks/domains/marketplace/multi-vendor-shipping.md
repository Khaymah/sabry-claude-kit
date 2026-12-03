# Multi-vendor shipping

- **Situation:** a marketplace cart with items from vendors in different cities: shipping fee per vendor, free shipping above an amount per vendor, the platform's courier account versus vendors shipping themselves, who pays the label, the courier re-weighs the parcel, ship-by deadlines, one daily pickup per vendor, COD collected per parcel, return shipping on a vendor's mistake, "the buyer paid 3 shipping fees".
- **Skip when:** one seller with several parcels (`domains/commerce/split-shipments-fulfilment.md`); a single-warehouse store (`domains/commerce/shipping.md`). Splitting the order, totals and cancellations per vendor are `domains/marketplace/multi-vendor-orders.md`; this file is the parcel and its money.
- **Decision:** each vendor order is its own parcel with its own shipping fee quoted at checkout from the vendor's pickup zone, the buyer's zone and that vendor's chargeable weight, stored on the vendor order with the quote id and a `FundedBy` (`Buyer`, `Vendor`, `Platform`); for platform-managed shipping, the label cost is charged to the party that funded it by a ledger entry keyed by the shipment, and every later carrier adjustment (re-weigh, return, refused COD) is a separate entry with the carrier's evidence, never an edit. Rates, handling days, return-fee rules and codes are the owner's settings, and names and codes the project already uses win; stored quotes, keyed entries and vendor data limits are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Fee per vendor from a zone table, vendors ship themselves with a tracking number |
| Standard | Platform carrier account, labels and daily pickups, ship-by deadlines, vendor-funded free shipping, re-weigh adjustments, return fees by reason |
| Advanced | Cross-dock consolidation into one parcel, multi-warehouse vendors, carrier selection per lane |

## Rules

### Minimum — always, never cut

- The fee is computed on the server per vendor order by the rate function of `domains/logistics/zones-pricing.md` (origin = the vendor's pickup address zone, destination = the buyer's zone, weight = `ChargeableGrams` of that vendor's pieces, `domains/logistics/volumetric-weight-pricing.md`) and stored as `ShippingMinor`, `ShippingQuoteId`, `ShippingFundedBy` on `VendorOrders`; the client never sends a fee.
- Free-shipping thresholds are per vendor order by default (owner may set per cart); a threshold met on one vendor's subtotal never makes another vendor's parcel free.
- Shipping is not part of the commission base unless the rule says so (`AppliesToShipping`, `domains/marketplace/commissions.md`).
- A vendor sees the buyer's name, address and phone only for its own open vendor orders, and only until delivery + 14 days (returns window); never the buyer's other vendors, email or order history. Another vendor's shipment id → `404 SHIPMENT_NOT_FOUND`.
- Self-ship tracking numbers are validated (format per carrier, not used on another shipment: unique `(TenantId, Carrier, TrackingNumber)`) and the parcel counts as shipped at the carrier's first scan (`domains/logistics/tracking-status.md`).
- Inputs at the edge use the bounds and units of `domains/logistics/volumetric-weight-pricing.md` (integer grams and millimetres, at most 50 pieces) → else `400 VALIDATION_FAILED`.

### Standard — adds

- `ShipBy` = acceptance time + the vendor's handling days in Cairo working days (`backend/data/working-days-holidays-calendar.md`), stored on the vendor order; it feeds late-shipment metrics (`domains/marketplace/vendor-performance-penalties.md`).
- Platform-managed labels follow `domains/logistics/carrier-labels.md` (row committed as `Requested`, carrier called after commit with our shipment id as reference). The label's cost is booked once per shipment: funded by `Vendor` → `ShippingLabel` entry (−) in `VendorLedgerEntries` with `ReferenceType = 'Shipment'`; funded by `Buyer` or `Platform` → the platform's carrier cost, no vendor entry.
- Pickups: one pickup request per `(TenantId, VendorId, PickupAddressId, Day)` (unique), carrying all of that vendor's labelled shipments of the day; a label created after the cutoff joins the next day's pickup.
- Carrier re-weigh or surcharge from the settlement file: a `ShippingAdjustment` entry against whoever funded the label, referencing the carrier's line id (unique), shown to the vendor with the carrier's weight; disputable within 7 days.
- Return shipping by reason: vendor fault (wrong, damaged, not as described) → `ReturnLabel` entry to the vendor; buyer remorse → deducted from the buyer's refund if the policy says so, shown before the buyer confirms (`domains/commerce/returns.md`); refused COD parcel → per the dated owner policy (platform or vendor), never charged to a buyer's card.
- COD: each parcel collects its own vendor order's stored total; the courier remits to the platform, reconciled per shipment (`domains/commerce/shipping.md`), and the vendor's `Sale` is recorded at delivery as in `domains/marketplace/vendor-payouts.md`. A buyer with repeated refused COD parcels loses COD at checkout.
- The buyer sees one order with a parcel per vendor, each with its own tracking and expected date.

### Advanced — adds

- Cross-dock: vendors ship to a platform hub; the hub consolidates one parcel to the buyer; the buyer pays one fee, allocated to vendor orders by weight with the remainder on the last (`AllocateProportional`), stored at checkout.
- Vendors with several warehouses: the origin is chosen per line by stock and distance at checkout and stored; a vendor order may then have several parcels, each with its own quote line.
- Carrier per lane and service level chosen by a stored rule table, with the decision stored on the shipment.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cart: vendor A in Cairo 900.00 (free above 500.00), vendor B in Alexandria 200.00 | A's parcel 0.00 (`FundedBy = Vendor`), B's parcel quoted from Alexandria to the buyer's zone; two fees stored, never one |
| Buyer edits the address after checkout | Requotes each open vendor order; a higher fee needs the buyer's payment or the owner's absorb rule; shipped parcels unchanged |
| Courier settlement re-weighs A's 1 kg parcel at 3 kg | `ShippingAdjustment` entry for the difference against the label's funder, with the carrier line id; vendor sees both weights |
| Two settlement files contain the same carrier line | Unique carrier line id: one adjustment |
| Label created at 17:05, pickup cutoff 17:00 | Joins tomorrow's pickup request for that vendor and address |
| COD parcel of vendor B refused at the door | B's vendor order `Returned`; no `Sale`; return fee per the dated policy; A's delivered parcel unaffected |
| Vendor tries to read the address of a delivered order 30 days later | Address and phone not returned |
| Vendor B calls `/shipments/:id` of vendor A | `404 SHIPMENT_NOT_FOUND` |
| Data at 100×: 10k vendors, 400k parcels a day | Pickup batching is one row per vendor per day; label jobs fed per vendor fairly (`backend/reliability/tenant-fairness-noisy-neighbour.md`); settlement files applied in chunks of 1,000 lines keyed by carrier line id |
| Twice / parallel: label job retried after a timeout | Lookup by our shipment reference before any new create (`carrier-labels.md`); one label, one `ShippingLabel` entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function QuoteVendorParcels(Groups: TVendorGroup[], Rule: TWeightRule, Rate: (FromZone: string, ToZone: string, Grams: number) => bigint, ToZone: string) {
  return Groups.map((G) => {
    const Pieces = G.Lines.flatMap((L) => Array.from({ length: L.Quantity }, () => L.Piece))
    const Grams = ChargeableGrams(Pieces, Rule)
    const Subtotal = G.Lines.reduce((S, L) => S + L.UnitPriceMinor * BigInt(L.Quantity), 0n)
    const Quoted = Rate(G.PickupZone, ToZone, Grams)
    const Free = G.FreeAboveMinor !== null && Subtotal >= G.FreeAboveMinor
    return { VendorId: G.VendorId, ChargeableGrams: Grams, LabelCostMinor: Quoted, ShippingMinor: Free ? 0n : Quoted, ShippingFundedBy: Free ? "Vendor" : "Buyer" } as const
  })
}

export async function BookLabelCost(Tx: TTx, TenantId: string, S: { Id: string; VendorId: string; VendorOrderId: string; LabelCostMinor: bigint; FundedBy: "Buyer" | "Vendor" | "Platform" }) {
  if (S.FundedBy !== "Vendor") return null
  const [E] = await Tx.insert(VendorLedgerEntries).values({
    TenantId, VendorId: S.VendorId, ReferenceType: "Shipment", ReferenceId: S.Id, Kind: "ShippingLabel", AmountMinor: -S.LabelCostMinor, Bucket: "Available",
  }).onConflictDoNothing().returning({ Amount: VendorLedgerEntries.AmountMinor })
  if (!E) return null
  await Tx.update(VendorBalances).set({ AvailableMinor: sql`${VendorBalances.AvailableMinor} + ${E.Amount}` })
    .where(and(eq(VendorBalances.TenantId, TenantId), eq(VendorBalances.VendorId, S.VendorId)))
  return E
}
```

`ChargeableGrams` and `TWeightRule` (divisor, increment, per-piece) are those of `domains/logistics/volumetric-weight-pricing.md`, from the carrier's dated rate card; each unit's packed piece comes from the product, and the piece count was bounded at the edge. `LabelCostMinor` is stored on the vendor order at checkout, so a free-shipping vendor is charged what it was quoted, and any difference the carrier bills later arrives as a `ShippingAdjustment`. The ledger unique key `(TenantId, ReferenceType, ReferenceId, Kind)` makes a retried label job harmless.

Other stacks: the same per-vendor quote and keyed ledger entries.

## Verify

- [ ] `[M]` A cart with three vendors stores three shipping quotes whose sum is the order's shipping total.
- [ ] `[M]` A vendor cannot read the address of another vendor's or a long-delivered order.
- [ ] `[S]` Retrying a label job twice writes one `ShippingLabel` entry.
- [ ] `[S]` Re-applying a carrier settlement file adds no adjustments.
- [ ] `[A]` Cross-dock allocation of one fee sums exactly to the fee across vendor orders.

## Pitfalls

- **One fee for the whole cart, split later** → vendors argue over who paid, refunds per vendor are wrong → a stored fee per vendor order.
- **Editing the shipping entry when the carrier re-weighs** → vendor statements change without explanation → a separate adjustment entry with evidence.
- **Free-shipping threshold on the cart total** → vendor B ships free because vendor A sold a lot → per vendor order by default.

## Related

`domains/marketplace/multi-vendor-orders.md` · `domains/logistics/zones-pricing.md` · `domains/logistics/volumetric-weight-pricing.md` · `domains/logistics/carrier-labels.md` · `domains/logistics/tracking-status.md` · `domains/commerce/shipping.md` · `domains/commerce/returns.md` · `domains/marketplace/vendor-payouts.md` · `domains/marketplace/vendor-performance-penalties.md`
