# In-kind distribution

- **Situation:** a charity receives donated goods and hands out food boxes, Ramadan bags (شنطة رمضان), blankets, school bags or Eid meat (لحوم الأضاحي) to approved families at distribution points, volunteers scan a voucher, "the same family took two boxes from two branches", "the store says 300 boxes, the lists say 280", a distribution day with weak internet.
- **Skip when:** goods are not tracked (a one-off street distribution with no list); cash aid is `domains/nonprofit/zakat-campaigns.md`. Stock mechanics are `domains/inventory/stock-ledger.md`; expiry of food `domains/inventory/batches-expiry.md`; assembling boxes from items `domains/inventory/assembly-bom.md`.
- **Decision:** every box in and out moves through the stock ledger (`MoveStock`, reason `Receive` for donated goods, `Production` for assembled kits, `Distribution` for handovers) in the same transaction as the business row, and a handover is a `Distributions` row unique on `(TenantId, RoundId, HouseholdId)` while collected, so one household collects once per round whichever member, branch or device tries; the household is identified by a random voucher token plus a check of the collector against the household's members. Names, limits and codes are defaults when the project has none; one collection per household per round, stock through the ledger and masked lists are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One store, one distribution point, a list of approved households |
| Standard | Several points and branches, vouchers, kits, food batches, volunteers' masked lists |
| Advanced | Offline tablets at remote points, cross-round limits per month, partner NGOs sharing a do-not-duplicate registry |

## Rules

### Minimum — always, never cut

- `DistributionRounds(Id, TenantId, Name, KitProductId, QuantityPerHousehold, StartsOn, EndsOn, Status: Draft | Open | Closed)`; `RoundEligibility(TenantId, RoundId, HouseholdId, VoucherTokenHash, BranchId)` built from approved cases (`domains/nonprofit/beneficiary-cases.md`), unique `(TenantId, RoundId, HouseholdId)`.
- `Distributions(Id, TenantId, RoundId, HouseholdId, BranchId, PointId, CollectorPersonId, Quantity, CollectedAt, RecordedBy, ClientMutationId, Status: Collected | Reversed | DuplicateOffline)` with partial unique `(TenantId, RoundId, HouseholdId) WHERE "Status" = 'Collected'` and unique `(TenantId, ClientMutationId)`.
- A handover inserts the distribution and calls `MoveStock(Delta = -Quantity, Reason = "Distribution", ReferenceType = "Distribution", ReferenceId = <DistributionId>)` in one transaction; out of stock → `409 OUT_OF_STOCK` and no distribution row.
- The insert's conflict is the guard: no row back → `409 ALREADY_COLLECTED` with the time and point of the first collection, never the collector's name.
- Voucher tokens are random (128 bits), stored only as a keyed hash, printed as QR; the volunteer also checks the collector's national ID against the household's members or an authorised proxy recorded on the case; a mismatch → `403 COLLECTOR_NOT_AUTHORISED`.
- Volunteer screens and printed lists show voucher number, first name and masked national ID only; full lists are an audited export (`security/personal-data.md`).
- Every query, UPDATE and DELETE filters `TenantId` and the user's branches; a round, household or voucher of another tenant → `404`. Quantities are integers 1–100 per handover; meat and other weighed goods in grams (`backend/data/units-of-measure.md`).

### Standard — adds

- Donated goods are received with `ReferenceType = "InKindDonation"`; the donor's receipt lists items and quantities; any value on it and in the books is the fair value the accountant sets (`domains/inventory/inventory-valuation.md`).
- Kits are assembled before the round as `Production` movements (components out, kit in), so a box on the shelf is one stock unit and the count matches the handovers.
- Food kits pick batches FEFO and never hand out expired or recalled stock (`batches-expiry.md`); a recall mid-round stops that kit at every point.
- A round closes by a guarded transition; at close, `Quantity` distributed per point + stock on hand per point must equal what was sent there; differences go to a stock count (`domains/inventory/stock-counts.md`), never a silent adjustment.
- Wrong handover (wrong household scanned): reversal by a supervisor with a reason sets `Reversed` and posts the compensating movement only if the goods came back; otherwise the loss is a `Damage`/write-off movement with approval.
- Points get stock by transfer (`domains/inventory/transfers.md`); a point's handovers decrement that point's branch stock only.

### Advanced — adds

- Offline points: the tablet holds the point's eligibility list (voucher hashes, masked names) and records handovers with a device-generated `ClientMutationId` (`mobile/offline-sync.md`). On sync a household already collected elsewhere is stored as `DuplicateOffline` with its stock movement (the goods left), and flagged for investigation.
- Cross-round limits ("at most 2 food boxes per household per month across rounds") checked under a lock on the household row.
- A shared do-not-duplicate registry with partner NGOs holds only keyed hashes and round dates, under the consent recorded on the case.

## Edge cases

| Case | Expected behaviour |
|---|---|
| The wife collects at point A, the husband tries at point B an hour later | `409 ALREADY_COLLECTED` (household key, not person); the response gives point A and the time |
| Two points scan the same voucher at the same second | Partial unique index: one `Collected`, the other `409 ALREADY_COLLECTED`; one stock movement |
| Kit stock at the point is 0 | `409 OUT_OF_STOCK`; no distribution row; the volunteer sees the nearest point with stock |
| Voucher of a household not eligible for this round | `404 VOUCHER_NOT_FOUND`; same body as an unknown voucher |
| Collector's national ID is not in the household and no proxy is recorded | `403 COLLECTOR_NOT_AUTHORISED`; supervisor can add a proxy on the case with a reason |
| Tablet offline records a handover; online point B already gave that household a box | Sync stores the offline row as `DuplicateOffline` with its stock movement; supervisor alert; never dropped |
| Expired batch of dates in the kit discovered mid-round | Recall blocks the kit everywhere in one transaction; handovers resume with new kits |
| Attacker photographs a voucher list to collect with fake IDs | Token alone is not enough: the ID check against household members fails → `403`; tokens are hashes server-side |
| Volunteer of tenant A queries a household id of tenant B | `404` |
| Data at 100×: 80k households, 40 points, 15 handovers/s on the first day of Ramadan | Insert-only handovers on the partial unique index; stock decrement on one `(Branch, Kit)` row per point (short transaction); point lists downloaded once, keyset-paged |
| Twice / parallel: volunteer taps "confirm" twice on a slow network | Same `ClientMutationId`: the second returns the first distribution with `200`, no second movement |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function HandOver(Ctx: TCtx, In: { RoundId: string; VoucherToken: string; CollectorNationalIdHash: string; PointId: string; ClientMutationId: string }) {
  return db.transaction(async (Tx) => {
    const [Point] = await Tx.select({ BranchId: DistributionPoints.BranchId }).from(DistributionPoints)
      .where(and(eq(DistributionPoints.TenantId, Ctx.TenantId), eq(DistributionPoints.Id, In.PointId), inArray(DistributionPoints.BranchId, Ctx.BranchIds)))
    if (!Point) throw new AppError("POINT_NOT_FOUND", 404)
    const [Prior] = await Tx.select().from(Distributions).where(and(eq(Distributions.TenantId, Ctx.TenantId), eq(Distributions.ClientMutationId, In.ClientMutationId)))
    if (Prior) return Prior
    const [Round] = await Tx.select({ KitProductId: DistributionRounds.KitProductId, Qty: DistributionRounds.QuantityPerHousehold }).from(DistributionRounds)
      .where(and(eq(DistributionRounds.TenantId, Ctx.TenantId), eq(DistributionRounds.Id, In.RoundId), eq(DistributionRounds.Status, "Open")))
    if (!Round) throw new AppError("ROUND_NOT_FOUND", 404)
    const [Eligible] = await Tx.select({ HouseholdId: RoundEligibility.HouseholdId }).from(RoundEligibility)
      .where(and(eq(RoundEligibility.TenantId, Ctx.TenantId), eq(RoundEligibility.RoundId, In.RoundId), eq(RoundEligibility.VoucherTokenHash, VoucherHash(In.VoucherToken))))
    if (!Eligible) throw new AppError("VOUCHER_NOT_FOUND", 404)
    const Collector = await AuthorisedCollector(Tx, Ctx.TenantId, Eligible.HouseholdId, In.CollectorNationalIdHash)
    if (!Collector) throw new AppError("COLLECTOR_NOT_AUTHORISED", 403)
    const [Row] = await Tx.insert(Distributions).values({ TenantId: Ctx.TenantId, RoundId: In.RoundId, HouseholdId: Eligible.HouseholdId, BranchId: Point.BranchId, PointId: In.PointId, CollectorPersonId: Collector.PersonId, Quantity: Round.Qty, RecordedBy: Ctx.UserId, ClientMutationId: In.ClientMutationId, Status: "Collected" })
      .onConflictDoNothing().returning()
    if (!Row) {
      const [Same] = await Tx.select().from(Distributions).where(and(eq(Distributions.TenantId, Ctx.TenantId), eq(Distributions.ClientMutationId, In.ClientMutationId)))
      if (Same) return Same
      const [First] = await Tx.select({ PointId: Distributions.PointId, CollectedAt: Distributions.CollectedAt }).from(Distributions)
        .where(and(eq(Distributions.TenantId, Ctx.TenantId), eq(Distributions.RoundId, In.RoundId), eq(Distributions.HouseholdId, Eligible.HouseholdId), eq(Distributions.Status, "Collected")))
      throw new AppError("ALREADY_COLLECTED", 409, First)
    }
    await MoveStock(Tx, { TenantId: Ctx.TenantId, BranchId: Point.BranchId, ProductId: Round.KitProductId, Delta: -Round.Qty, Reason: "Distribution", ReferenceType: "Distribution", ReferenceId: Row.Id, UserId: Ctx.UserId })
    return Row
  })
}
```

The branch comes from the point row inside the user's branches, never from the request. `MoveStock` throws `409 OUT_OF_STOCK`, which rolls back the distribution row too. `VoucherHash` is HMAC-SHA256 with a server key; `AuthorisedCollector` checks the hash against the household's members and recorded proxies with the tenant filter. `ON CONFLICT DO NOTHING` covers both unique keys: a concurrent request with the same `ClientMutationId` waits for the first, inserts nothing and returns the first row; a different scan of the same household gets `ALREADY_COLLECTED`.

Other stacks: the same partial unique index and one transaction with the stock movement.

## Verify

- [ ] `[M]` Two members of one household at two points: one box, one `409 ALREADY_COLLECTED`.
- [ ] `[M]` 30 parallel scans of one voucher: one distribution row and one stock movement.
- [ ] `[M]` With kit stock 0 at the point, the handover fails and leaves no row.
- [ ] `[S]` At round close, sent − distributed − on hand = 0 per point, or the difference is listed for a count.
- [ ] `[A]` An offline duplicate syncs as `DuplicateOffline` with its movement and raises one alert.

## Pitfalls

- **Uniqueness per person or per national ID** → each family member collects → key on the household.
- **Handover list in Excel, stock updated at the end of the day** → counts never match → movement in the handover transaction.
- **Voucher number alone as proof** → photographed lists are redeemed by others → token plus ID check.
- **Offline duplicates discarded on sync** → goods vanish from the books → keep them with their movement and investigate.

## Related

`domains/inventory/stock-ledger.md` · `domains/inventory/batches-expiry.md` · `domains/inventory/assembly-bom.md` · `domains/inventory/transfers.md` · `domains/nonprofit/beneficiary-cases.md` · `mobile/offline-sync.md`
