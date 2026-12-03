# Landed cost

- **Situation:** importing goods: freight, insurance, customs duties, clearance agent and port fees added to the cost of the items ("تكاليف الاستيراد", "تكلفة الشحنة", "الاعتماد المستندي"), allocating them by value or weight, a customs bill that arrives after part of the goods was sold, VAT paid at customs, demurrage, "the item cost doesn't include shipping".
- **Skip when:** purchases are local and the supplier's price is the full cost, or the accountant expenses freight directly by policy. Average/FIFO mechanics themselves are `domains/inventory/inventory-valuation.md`; this file covers the landed-cost document and its postings.
- **Decision:** every import shipment has its own clearing account balance: the goods bill and every charge bill post to it, a landed-cost document allocates each capitalisable charge to the shipment's receipt lines by a named basis with integer amounts that sum exactly to the charge, and posting moves the allocated amounts from clearing to inventory for units still on hand and to a cost-of-sales variance for units already sold; recoverable VAT and abnormal costs never enter inventory, and the shipment closes only when its clearing balance is zero. Allocation basis per charge type, the capitalisable list and account names the accountant chooses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional imports, freight and customs allocated by value after receipt |
| Standard | Shipment clearing, several charge types and bases, late charges split between stock and COGS, close check |
| Advanced | Estimated landed cost at receipt then trued up, letters of credit, FIFO layers, many shipments a month |

## Rules

### Minimum — always, never cut

- `Shipments (Id, TenantId, Reference, Status, ClearingAccountId)`; `LandedCosts (Id, TenantId, ShipmentId, Status, PostedOn, Version)`, `LandedCostCharges (Id, TenantId, LandedCostId, BillLineId, ChargeType, Basis, AmountMinor)`, `LandedCostAllocations (Id, TenantId, ChargeId, ReceiptLineId, AmountMinor, ToInventoryMinor, ToCogsMinor)`.
- Allocation per charge: each receipt line gets `Charge × Weight ÷ TotalWeight` floored, the remainder on the line with the largest weight (ties by id), so allocations sum exactly to the charge (`backend/data/money.md`). Basis = `Value` (functional cost of the line), `Quantity`, `Weight` or `Volume`.
- A basis with a zero total (weights not entered) → 422 `LANDED_COST_BASIS_MISSING` listing the lines; never divide by zero or fall back silently.
- Capitalisable charge bills post debit the shipment clearing account, credit Payables (`domains/accounting/accounts-payable.md`); `Expense` charge types post straight to their expense account and recoverable customs VAT to `VatInput`, so neither sits on the clearing account; the landed-cost posting credits clearing and debits Inventory (on-hand share) and `CogsVariance` (sold share), `SourceType = 'LandedCost'`, posted once through `PostDocument` (`domains/accounting/general-ledger.md`).
- VAT paid at customs posts to `VatInput` when recoverable, never to inventory; customs duty and non-recoverable taxes are cost (confirm each tax line's treatment with the owner's accountant).
- Abnormal costs (demurrage and storage fines from delays, penalties) are expensed, not capitalised; the charge type list marks each as `Capitalise` or `Expense`.
- A posted landed cost is never edited; a correction is its reversal and a new document.
- Tenant filter on every query; receipt lines must belong to the shipment and tenant → else 404.

### Standard — adds

- On-hand share per receipt line = units of that receipt still on hand ÷ units received (FIFO: the layer's remaining units; average: on-hand of that item in the receiving warehouse capped at the received quantity, the owner may choose otherwise); the on-hand part is added to `ValueMinor` with a zero-quantity `CostAdjustment` movement (`domains/inventory/inventory-valuation.md`).
- Default bases: freight and insurance by `Value` or `Weight` (accountant's choice per type), customs duty by `Value` per tariff line or as charged per line on the customs declaration, clearance fees by `Value`.
- Foreign goods bills convert at their own rate (`domains/accounting/multi-currency.md`); customs duties are taken in EGP exactly as charged, never recomputed with our rate.
- A charge bill arriving after the landed cost was posted creates an additional landed-cost document for the same shipment; earlier documents stay as they are.
- The landed-cost document is dated the day it is posted, in an open period, even when the receipt's month is closed; closed months are never revalued (`domains/accounting/period-close.md`).
- Closing a shipment requires its clearing balance to be zero → else 409 `SHIPMENT_CLEARING_NOT_ZERO` with the balance and the unallocated charges.

### Advanced — adds

- Estimated landed cost at receipt from a percentage per supplier or route (debit Inventory, credit an accrued landed cost account); actual charges reverse the estimate and post the difference with the same on-hand / sold split.
- Letters of credit: bank LC fees and margin payments post to the shipment's clearing account; the LC margin is an asset until used, not a cost.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Freight 10,000.00 over lines valued 30,000.00, 50,000.00 and 20,000.00 | 3,000.00, 5,000.00, 2,000.00; sum 10,000.00 |
| Freight 1,000.00 over three equal-value lines | Two lines of 333.33 and one of 333.34: the remainder goes to the lowest id among the equal largest weights |
| Allocation by weight, one line without weight | 422 `LANDED_COST_BASIS_MISSING` naming the line |
| Customs bill of 60,000.00 arrives after 40% of the units were sold | 36,000.00 to inventory value, 24,000.00 to `CogsVariance`, both from one landed-cost posting |
| Customs VAT of 14% paid with the duty | VAT to `VatInput` (if recoverable); only the duty is allocated |
| Demurrage of 8,000.00 for a port delay | Charge type `Expense`: posted to an expense account, not allocated |
| Receipt in March (closed), customs bill in April | Landed cost dated in April; March stock value and COGS unchanged |
| Old rows: shipments received before landed costs existed | Not revalued; their charges stay where they were posted; new shipments use the clearing flow |
| Data at 100×: shipment with 6,000 receipt lines and 12 charges | Allocation computed in one pass in memory from one query of the lines; allocations inserted with one multi-row insert; valuation updates batched by item |
| Receipt line id from another shipment or tenant in the allocation request, or a negative charge | 404 `RECEIPT_LINE_NOT_FOUND`; 400 `VALIDATION_FAILED` for the amount |
| Twice / parallel: two users post the same landed-cost document | Conditional `Draft` → `Posted` update: one posts, the other gets 409 `LANDED_COST_STATE_CONFLICT`; the ledger source key keeps one entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTarget = { ReceiptLineId: string; Weight: bigint; OnHandUnits: bigint; ReceivedUnits: bigint }

export function AllocateCharge(ChargeMinor: bigint, Targets: TTarget[]) {
  const Total = Targets.reduce((S, T) => S + T.Weight, 0n)
  if (Total === 0n) throw new AppError("LANDED_COST_BASIS_MISSING", 422, { Lines: Targets.filter((T) => T.Weight === 0n).map((T) => T.ReceiptLineId) })
  const Parts = Targets.map((T) => ({ ...T, AmountMinor: (ChargeMinor * T.Weight) / Total }))
  const Largest = [...Parts].sort((A, B) => (A.Weight === B.Weight ? A.ReceiptLineId.localeCompare(B.ReceiptLineId) : A.Weight > B.Weight ? -1 : 1))[0]
  Largest.AmountMinor += ChargeMinor - Parts.reduce((S, P) => S + P.AmountMinor, 0n)
  return Parts.map((P) => {
    const ToInventoryMinor = P.ReceivedUnits === 0n ? 0n : (P.AmountMinor * P.OnHandUnits) / P.ReceivedUnits
    return { ReceiptLineId: P.ReceiptLineId, AmountMinor: P.AmountMinor, ToInventoryMinor, ToCogsMinor: P.AmountMinor - ToInventoryMinor }
  })
}
```

The posting transaction first moves the document `Draft` → `Posted` with a conditional update, locks the affected stock-level rows in id order, recomputes `OnHandUnits` under those locks, calls `AllocateCharge` per capitalisable charge, inserts all allocations in one statement, adds `ToInventoryMinor` to each item's `ValueMinor`, and posts one entry: debit Inventory (sum of `ToInventoryMinor`), debit `CogsVariance` (sum of `ToCogsMinor`), credit the shipment clearing account (sum of charges). `AllocateCharge` was run with bun: 1,000.00 over three equal lines gives 333.33 / 333.34 / 333.33 (the extra piaster on the lowest id), and 60,000.00 with 60 of 100 units on hand gives 36,000.00 / 24,000.00.

## Verify

- [ ] `[M]` For random charges and weights, allocations sum exactly to each charge (property test).
- [ ] `[M]` Customs VAT never appears in inventory value.
- [ ] `[S]` After all charges are posted, the shipment clearing balance is zero and the shipment can close.
- [ ] `[S]` A late charge with 40% of units sold splits 60/40 between stock value and COGS variance.
- [ ] `[A]` Estimate then actual leaves inventory at the actual cost for on-hand units.

## Pitfalls

- **Adding the late charge entirely to current stock** → remaining units overvalued, margins wrong → split by on-hand share.
- **Capitalising demurrage and fines** → inventory carries abnormal costs → expense them.
- **Rounding each allocation half-up independently** → allocations miss the charge by piasters → floor plus remainder.

## Related

`domains/inventory/inventory-valuation.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/multi-currency.md` · `domains/accounting/general-ledger.md` · `backend/data/money.md`
