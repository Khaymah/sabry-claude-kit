# Promotions and pricing rules

- **Situation:** automatic offers without a code: "20% off category", "buy 2 get 1", "خصم على التاني", sale prices with start and end, free shipping above an amount, two offers on one item ("which one wins?", "stacking"), "the price changed between cart and order", refunds of discounted items.
- **Skip when:** only typed codes with limits (`domains/billing/coupons.md` owns those); B2B contract prices per customer (`domains/commerce/b2b-price-lists-credit-terms.md`).
- **Decision:** promotions are versioned rule rows evaluated server-side by one pure function in a fixed order (sale price → item promotions → order promotions → coupon → shipping), with at most one non-stackable promotion per line (highest `Priority`, then the larger discount); place-order re-evaluates at its own `Now` and stores each applied promotion as a per-line allocation with the rule id and version, so the order never changes when rules change. The owner's stacking rule and the project's codes win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Sale price per variant with start and end dates |
| Standard | Category or product percentage offers, buy-X-get-Y, order thresholds, coupons on top |
| Advanced | Many concurrent campaigns, usage caps per promotion, customer segments, A/B prices |

## Rules

### Minimum — always, never cut

- The client never sends a discount or a promotion id the server trusts; checkout evaluates promotions from the tenant's active rules only (`domains/commerce/cart-checkout.md`).
- Rule windows are `StartsAt`/`EndsAt timestamptz`, converted from the admin's Cairo local date with the zone rules (`Africa/Cairo` has DST again), never a fixed `+02:00`; active means `StartsAt <= $Now < EndsAt` with `Now` injected.
- Discount math is integer minor units and basis points; a discount is clamped to the line amount; a line or order total never goes below zero (`backend/data/money.md`).
- Admin input validated at the edge: percent 1–10000 bps, fixed amount positive and ≤ the tenant max, `EndsAt > StartsAt`, buy/get quantities 1–100 → else `400 VALIDATION_FAILED` with every failing field in `Details` (`backend/api/error-format.md`).
- Every promotion query and update carries `TenantId`; a promotion id from another tenant → 404.

### Standard — adds

- `Promotions(Id, TenantId, Kind, Priority, Stackable, Version, StartsAt, EndsAt, Conditions jsonb, Benefit jsonb)` with `PRIMARY KEY (TenantId, Id, Version)`; an edit inserts version `n + 1` and closes version `n` at `Now` in one transaction, never mutates a rule an order already references; two admins editing version `n` at once collide on the key and the second gets `409 EDIT_CONFLICT`.
- Order of evaluation is fixed and named in code; within a stage, non-stackable promotions compete per line (highest `Priority`, tie → larger discount, tie → lower id); `Stackable` ones apply after on the reduced price.
- Order-level discounts (threshold, free shipping) are allocated to lines by net amount with the remainder on the last line, so partial returns refund the line's real share (`domains/commerce/returns.md`).
- Each order line stores `ListPriceMinor`, `DiscountMinor` and `OrderLineDiscounts(OrderLineId, PromotionId, PromotionVersion, AmountMinor)`; VAT is computed per line on the discounted net (`domains/billing/vat-egypt.md`).
- Buy-X-get-Y gives the cheapest eligible units free: `floor(Qty / (X + Y)) × Y` units, chosen by unit price ascending.
- If re-evaluation at place-order changes the total from the shown one → `409 PRICE_CHANGED`, nothing created.

### Advanced — adds

- Usage caps (`MaxUses`) consumed by a conditional increment in the order transaction, exactly like coupons; exhausted → the promotion silently drops and the total check returns `409 PRICE_CHANGED`.
- Active rules cached per tenant for 60 s keyed by `(TenantId, RulesVersion)`; any edit bumps `RulesVersion`.
- Segment targeting reads a precomputed membership (`domains/crm/customer-segments.md`), never a live segment query at checkout.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cart opened at 23:58 Cairo, offer ends at midnight, order placed 00:01 | Evaluated at place-order `Now`: offer gone, total differs → `409 PRICE_CHANGED` with new totals |
| 20% category offer and 15% product offer, both non-stackable, same `Priority` | 20% applies; the other is listed as "not applied" on the line |
| Buy 2 get 1 with 3 eligible items at 100, 80 and 50 EGP | One free unit, the 50 EGP one; discount 5000 piasters on that line |
| Fixed 300 EGP off a 200 EGP line | Discount clamped to 200; line total 0, never negative |
| Customer returns one item of a buy-2-get-1 set | Refund = that line's paid amount from stored allocations, not list price minus today's offer |
| Admin edits an offer while orders are in flight | New version; placed orders keep the old version id and amounts; carts see the new price at checkout |
| Body sends `PromotionId`, `DiscountMinor` or a forged price | Ignored; server evaluation only. Promotion id of another tenant in an admin URL → 404 |
| Percent `15000` bps, `EndsAt` before `StartsAt`, `Buy = 0` | `400 VALIDATION_FAILED` with three `Details` entries (`Bps`, `EndsAt`, `Buy`), nothing saved |
| Old orders created before allocations existed | Kept as stored; returns on them use the order-level discount pro rata, flagged for review |
| Data at 100× (500 active promotions, 200-line cart) | Active rules loaded once per request (`WHERE "TenantId" = $t AND "StartsAt" <= $Now AND "EndsAt" > $Now`, index `(TenantId, EndsAt)`, cached 60 s per `RulesVersion`), evaluated in memory; p95 under 50 ms; no query per line |
| Twice / parallel: 1,000 buyers on a promotion capped at 100 uses | Conditional increment `WHERE "UsedCount" < "MaxUses"`: exactly 100 orders get it, the rest get `409 PRICE_CHANGED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TLine = { LineId: string; VariantId: string; CategoryId: string; UnitPriceMinor: bigint; Quantity: number }
type TPromo = { Id: string; Version: number; Priority: number; Stackable: boolean; Kind: "Percent" | "BuyXGetY"; CategoryId: string; Bps: bigint; Buy: number; Get: number }
type TAlloc = { LineId: string; PromotionId: string; PromotionVersion: number; AmountMinor: bigint }

export function EvaluateItemPromotions(Lines: TLine[], Promos: TPromo[]): TAlloc[] {
  const Result: TAlloc[] = []
  const Sorted = [...Promos].sort((A, B) => B.Priority - A.Priority || A.Id.localeCompare(B.Id))
  for (const Line of Lines) {
    const Gross = Line.UnitPriceMinor * BigInt(Line.Quantity)
    const Eligible = Sorted.filter((P) => P.CategoryId === Line.CategoryId)
    const Exclusive = Eligible.filter((P) => !P.Stackable)
      .map((P) => ({ P, Amount: Discount(P, Line, Gross) }))
      .sort((A, B) => B.P.Priority - A.P.Priority || (B.Amount > A.Amount ? 1 : B.Amount < A.Amount ? -1 : 0))[0]
    let Left = Gross
    for (const Pick of [Exclusive, ...Eligible.filter((P) => P.Stackable).map((P) => ({ P, Amount: 0n }))]) {
      if (!Pick) continue
      const Amount = Pick.P.Stackable ? Discount(Pick.P, Line, Left) : Pick.Amount
      const Applied = Amount > Left ? Left : Amount
      if (Applied === 0n) continue
      Left -= Applied
      Result.push({ LineId: Line.LineId, PromotionId: Pick.P.Id, PromotionVersion: Pick.P.Version, AmountMinor: Applied })
    }
  }
  return Result
}

function Discount(P: TPromo, Line: TLine, Base: bigint): bigint {
  if (P.Kind === "Percent") return (Base * P.Bps + 5_000n) / 10_000n
  const FreeUnits = Math.floor(Line.Quantity / (P.Buy + P.Get)) * P.Get
  return Line.UnitPriceMinor * BigInt(FreeUnits)
}
```

Buy-X-get-Y across different lines needs the units of all eligible lines sorted by unit price first; this sample handles one line. The function is pure: the same inputs and rule versions always give the same allocations, which makes it the unit-test target.

Other stacks: the same pure-function shape in any language; never encode promotions as SQL triggers.

## Verify

- [ ] `[M]` A forged discount in the request body changes nothing on the order.
- [ ] `[M]` An offer ending at Cairo midnight in summer (DST) stops at 00:00 local time.
- [ ] `[S]` Two non-stackable offers on one line apply only the winner; the allocation row names its version.
- [ ] `[S]` Partial return of a discounted line refunds its stored share exactly.
- [ ] `[A]` 1,000 parallel orders on a 100-use offer: `UsedCount` is 100.

## Pitfalls

- **Discount computed in the browser** → tampering → server evaluation only.
- **Rule edited in place** → past orders' discounts unexplainable → versioned rows.
- **Order discount stored only as one number** → wrong partial refunds → per-line allocations.
- **Stacking order decided by array order from the database** → different totals on retries → explicit priority and tie-breaks.

## Related

`domains/billing/coupons.md` · `domains/commerce/cart-checkout.md` · `domains/commerce/returns.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md`
