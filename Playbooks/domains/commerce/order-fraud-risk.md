# Order fraud and risk review

- **Situation:** fake or abusive online orders (اوردرات وهمية): COD orders from phones that always refuse, ten orders in an hour from one address, the first-order coupon used by the same person with new accounts, resellers emptying a sale item, addresses like "جنب الجامع", a manual review queue before shipping, "why was this customer told COD isn't available?".
- **Skip when:** card testing, payment velocity and money leaving accounts (`domains/fintech/fraud-velocity-rules.md`); chargebacks (`domains/fintech/chargebacks.md`); a store with a few orders a day that confirms every COD order by phone anyway (`domains/commerce/cod-order-confirmation.md`).
- **Decision:** place-order runs one versioned rule set over signals derived on the server (the customer's own delivery and refusal history, hashed counters per phone, device, IP, address key and coupon over sliding windows, address quality, quantity of sale items) and stores an `OrderRiskDecisions` row with the decision `Allow`, `Review` or `Block`, the score and the rule ids; `Block` removes COD (prepaid still allowed) without telling the customer why, `Review` holds the order out of fulfilment until a reviewer clears it or the hold expires, and outcomes (delivered, refused, chargeback) feed back into the signals. Thresholds, rules and what expiry does are the risk owner's; server-derived keys, atomic counters, stored decisions and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Refusal history blocks COD; manual review of large first orders |
| Standard | Velocity per phone, device, IP and address; coupon abuse; review queue with expiry; stored decisions |
| Advanced | Linked accounts, shadow-mode rule versions, per-rule precision from outcomes, thousands of orders an hour |

## Rules

### Minimum — always, never cut

- Signals come from the server: phone from `NormalizePhone`, IP from the trusted proxy, customer from the session, address key from `NameKeyV2` of governorate, area, street and building. A client-sent "device id" is a weak signal and never lifts a block.
- Refusal history is the customer's own row (`CodRefusals`, `CodBlockedAt` of `domains/commerce/customer-accounts.md`); a guest is matched by normalised phone inside the tenant only. Histories never cross tenants.
- Counters reuse `RiskCounters (TenantId, Dimension, KeyHash, WindowStart, Count, AmountMinor)` of `domains/fintech/fraud-velocity-rules.md`: keyed HMACs, hourly buckets, bumped by a conditional upsert in the order transaction.
- `OrderRiskDecisions (OrderId, TenantId, Decision, Score, RuleIds, RulesVersion, CreatedAt)` written in the place-order transaction for every order, including `Allow`.
- `Block` on COD → `409 PAYMENT_METHOD_NOT_ALLOWED` (the customer-accounts code), message "pay online to complete this order"; never the rule, the score or the word fraud.
- Review actions need `Orders.ReviewRisk`; every decision change is audited (`backend/data/audit-log.md`); another tenant's order id → `404`.

### Standard — adds

- `Orders.RiskStatus` in `Clear`, `Review`, `Cleared`, `Rejected`; the `→ Processing` guard also requires `"RiskStatus" IN ('Clear', 'Cleared')` → else `409 RISK_REVIEW_PENDING`. Review orders are never auto-confirmed (`domains/commerce/cod-order-confirmation.md`).
- Default rules (owner tunes): COD refusals ≥ 2 → Block COD; more than 3 orders per phone or address key in 24 h → Review; first order above the owner's amount with a new phone → Review; same first-order coupon on a phone, address key or device already used → coupon dropped and `409 PRICE_CHANGED`; more than the per-customer limit of a sale item across accounts sharing a phone or address → Review (`domains/commerce/flash-sales.md`); address quality score below the threshold (no building or street) → Review.
- Review hold expiry (default 24 h): COD orders are cancelled through `ChangeStatus` (stock returned); prepaid orders are released to fulfilment unless a rule said `Block` (owner's choice, stated per rule).
- Rules run in a fixed order as pure functions over a signal snapshot; the first `Block` stops evaluation; a new rules version runs in shadow mode first.
- Evaluation errors fail to `Review` for COD and to `Allow` with an alert for prepaid card orders the gateway already screened; never to `Block`.
- Outcomes are recorded per order (`Delivered`, `Refused`, `Chargeback`, `ReturnedAbuse`) so each rule's hit and false-positive rate is reportable.

### Advanced — adds

- Accounts sharing a phone, device or address key are linked; a refusal raises the risk of the linked accounts for 90 days.
- Allowlist of trusted customers and B2B accounts that skip velocity rules, changed only with audit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone with 2 refused COD parcels places a COD order | `409 PAYMENT_METHOD_NOT_ALLOWED`; card or wallet offered; decision `Block` stored with the rule id |
| 4th order from one address key within 24 h | Order created with `RiskStatus = 'Review'`; not sent to confirmation or the courier |
| Family of three ordering to the same flat on Eid | Same rule fires; a reviewer clears it in one click; the address can be allowlisted for 30 days |
| New account uses `WELCOME20` with a phone that already redeemed it | Coupon dropped; `409 PRICE_CHANGED` with the new total; decision row names the rule |
| Reviewer clears an order after its hold expired | `409 REVIEW_EXPIRED`; the COD order was already cancelled |
| Rule engine throws on a COD order | Decision `Review` with `RuleIds: ["EvaluationError"]`, alert raised; the order is not lost |
| Attacker rotates IPs and sends a new "device id" each time | Phone and address-key counters still trip; client device ids only add risk, never remove it |
| Old orders before decisions existed | No decision row; the review screen shows "not evaluated", never a fake `Allow` |
| Reviewer of tenant A opens tenant B's order id | `404 ORDER_NOT_FOUND` |
| Data at 100×: 5,000 orders an hour at a sale | Counter reads are 24 hourly buckets per dimension by unique key, 6 dimensions: one round trip with `inArray` over the keys; rules in memory; under 20 ms per order |
| Twice / parallel: two orders from one phone at the same second, the second over the velocity limit | The conditional upsert on the current bucket serialises them; the second sees the first's count and goes to `Review` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TSignals = { CodRefusals: number; DeliveredOrders: number; IsCod: boolean; TotalMinor: bigint; PhoneOrders24h: number; AddressOrders24h: number; AddressQuality: number; CouponReused: boolean }
type TRule = { Id: string; Order: number; When: (S: TSignals) => boolean; Then: "Review" | "Block" | "DropCoupon"; Weight: number }

export const DefaultRules: TRule[] = [
  { Id: "CodRefusals", Order: 1, When: (S) => S.IsCod && S.CodRefusals >= 2, Then: "Block", Weight: 100 },
  { Id: "CouponReuse", Order: 2, When: (S) => S.CouponReused, Then: "DropCoupon", Weight: 20 },
  { Id: "PhoneVelocity", Order: 3, When: (S) => S.PhoneOrders24h > 3, Then: "Review", Weight: 40 },
  { Id: "AddressVelocity", Order: 4, When: (S) => S.AddressOrders24h > 3, Then: "Review", Weight: 40 },
  { Id: "BigFirstOrder", Order: 5, When: (S) => S.DeliveredOrders === 0 && S.TotalMinor > 500_000n, Then: "Review", Weight: 30 },
  { Id: "WeakAddress", Order: 6, When: (S) => S.AddressQuality < 40, Then: "Review", Weight: 25 },
]

export function EvaluateOrderRisk(S: TSignals, Rules: TRule[], Version: number) {
  const Fired: string[] = []
  let Score = 0
  let Decision: "Allow" | "Review" | "Block" = "Allow"
  let DropCoupon = false
  for (const R of [...Rules].sort((A, B) => A.Order - B.Order)) {
    if (!R.When(S)) continue
    Fired.push(R.Id)
    Score += R.Weight
    if (R.Then === "Block") return { Decision: "Block" as const, Score, RuleIds: Fired, RulesVersion: Version, DropCoupon }
    if (R.Then === "DropCoupon") DropCoupon = true
    if (R.Then === "Review") Decision = "Review"
  }
  return { Decision, Score, RuleIds: Fired, RulesVersion: Version, DropCoupon }
}

export async function RecordRisk(Tx: TTx, TenantId: string, OrderId: string, R: ReturnType<typeof EvaluateOrderRisk>) {
  await Tx.insert(OrderRiskDecisions).values({ TenantId, OrderId, Decision: R.Decision, Score: R.Score, RuleIds: R.RuleIds, RulesVersion: R.RulesVersion })
  await Tx.update(Orders).set({ RiskStatus: R.Decision === "Review" ? "Review" : "Clear" })
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId)))
}
```

Place-order bumps the phone and address counters (the conditional upsert of `fraud-velocity-rules.md`), builds `TSignals` from them and the customer row, evaluates, and on `Block` for COD throws `409 PAYMENT_METHOD_NOT_ALLOWED` after storing the decision in a separate short transaction, so the refused order rolls back but the decision stays (so `OrderRiskDecisions.OrderId` has no foreign key to `Orders`: a blocked attempt never gets an order row). The 5,000.00 EGP threshold is an example value; rules live in a versioned table, not in code, once risk staff tune them.

Other stacks: keep rules pure and versioned in any language; a vendor risk score is one signal, never the verdict.

## Verify

- [ ] `[M]` Every placed order has exactly one `OrderRiskDecisions` row.
- [ ] `[M]` A blocked COD attempt's response never names a rule or a score.
- [ ] `[S]` A `Review` order cannot move to `Processing` until cleared; expiry cancels COD orders and returns stock once.
- [ ] `[S]` Parallel orders from one phone cannot both pass the velocity limit.
- [ ] `[A]` A rules version in shadow mode records decisions without changing any order.

## Pitfalls

- **Telling the customer "suspected fraud"** → abuse reports and fraudsters learn the rules → neutral "pay online" message.
- **Blocking on a client device id** → a new id lifts the block → server-derived keys only.
- **Sharing refusal lists across tenants** → privacy breach between stores → per-tenant history.
- **Rules that only block, never measured** → good customers lost silently → outcomes per rule.

## Related

`domains/fintech/fraud-velocity-rules.md` · `domains/commerce/cod-order-confirmation.md` · `domains/commerce/customer-accounts.md` · `domains/commerce/guest-checkout.md` · `domains/commerce/flash-sales.md` · `domains/commerce/order-state-machine.md` · `backend/data/audit-log.md`
