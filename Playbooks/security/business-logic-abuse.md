# Business-logic abuse

- **Situation:** "a customer returned more than they bought", negative or fractional quantities, calling the "ship" or "approve" API directly and skipping a step, editing an order after approval, splitting one big withdrawal into many small ones to dodge the daily limit, free trials taken again with a new email, refunds of point-paid items in cash, backdated documents in a closed month, thousands of tiny lines that each round in the user's favour, a pentest "logic flaw" finding.
- **Skip when:** never for flows that move money, stock or rights. Price and payment tampering: `security/payment-tampering.md`; discount codes: `security/promo-coupon-abuse.md`; parallel requests: `security/race-condition-exploits.md`.
- **Decision:** every rule is enforced on the server at the step that commits its effect, re-derived from stored state rather than from the client or an earlier step: transitions go through the state machine, quantities and amounts are bounded integers, limits are scoped to the real actor (customer, card, phone, device) over a time window rather than per request, and value flows back the way it came in (points to points, card to card). Limits, windows and codes are defaults the owner confirms; server-side enforcement from stored state stays absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any flow with orders, returns, approvals, limits or trials |
| Standard | Production: per-actor windowed limits, re-approval on edit, abuse tests per flow |
| Advanced | Marketplaces, wallets, high-value goods: cross-account linking, abuse review queue, reconciliation of rule outcomes |

## Rules

### Minimum — always, never cut

- Quantities are integers from 1 to a per-line maximum (default 999); weighed goods use integer grams; amounts are positive minor units (`backend/data/money.md`). Zero, negative, fractional, exponent and over-maximum values are `400 VALIDATION_FAILED`.
- Each action endpoint checks the current state with a conditional transition (`UPDATE … WHERE "Status" = 'Paid'`); calling a later step directly is `409 INVALID_TRANSITION` (`backend/workflows/state-machines.md`).
- Child ids in a request (order lines, installments, attachments) are resolved through their parent and the tenant; a child of another parent never matches, even when the same customer owns both: `404` for reads, and for returns the scoped guarded update's `409 RETURN_QUANTITY_EXCEEDED` (`security/idor-object-access.md`).
- Cumulative rules live in the write: returns raise `ReturnedQuantity` with a guarded update (`domains/commerce/returns.md`), refundable = paid − refunded read with the payment locked (`backend/data/money.md`).
- Value returns by the route it came in: points-paid share back to points, card share to the card, gift card share to the gift card; never all to cash or wallet.
- Dates that decide money or periods (invoice date, service date) are set by the server or validated against the open period (`domains/accounting/period-close.md`); client timestamps are display hints.
- Lines per order are capped (default 200) and lines of the same SKU are merged, so per-line rounding cannot be multiplied by thousands of lines.

### Standard — adds

- Limits per actor and window: daily withdrawal or transfer totals per customer per Cairo day, consumed with `ConsumeLimits` in the same transaction as the action (`domains/fintech/p2p-transfer-limits.md`).
- One-time benefits (trial, welcome offer, first-order discount) are keyed by the strongest identity available (verified phone via `NormalizePhone`, card fingerprint, device) not by account id (`domains/saas/trials.md`).
- Editing an approved document returns it to `Draft` and requires approval again (`backend/workflows/approvals.md`).
- Each flow has abuse tests next to its happy-path tests: negative quantity, skipped step, foreign child id, double return, split-to-dodge-limit.

### Advanced — adds

- Accounts linked by phone, card, device or delivery address share limits and one-time benefits; links are reviewable, not silent bans.
- Outcomes that look like abuse (returns above 40% of purchases, many trials per card) go to a review queue for staff.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Line quantity `-1`, `0`, `1.5`, `1e9` or `"3"` | `400 VALIDATION_FAILED` with `Details` on `Items.N.Quantity` |
| `POST /orders/{id}/ship` while the order is `Pending` (not paid) | `409 INVALID_TRANSITION`; nothing shipped |
| Return of 3 units on a line bought with quantity 2 | `409 RETURN_QUANTITY_EXCEEDED` with `Details: { OrderLineId }`; nothing written |
| Return request naming a line of another order by the same customer | The guarded update is scoped to `OrderId`, matches no row: `409 RETURN_QUANTITY_EXCEEDED`, nothing written (as `domains/commerce/returns.md`) |
| Item paid half with points, half by card, then returned | Points share back to points, card share refunded to the card |
| Ten withdrawals of 1,000 EGP when the daily limit is 5,000 | The sixth gets `409 TRANSFER_LIMIT_EXCEEDED` with `Details: { Period }`; the Cairo day resets it |
| Trial started again with a new email and the same verified phone | `409 TRIAL_ALREADY_USED` |
| Approved purchase order edited to add lines | Returns to `Draft`; the approval must be given again |
| Cross-tenant: cart with another tenant's product id | `404 PRODUCT_NOT_FOUND`; no price leaked |
| Old rows: returns that exceeded the bought quantity before this rule | A report lists them for staff; new returns on those lines are blocked at zero returnable |
| Data at 100×: orders with 200 lines, 1M returns | Returnable quantity is `Quantity − ReturnedQuantity` on the line row, checked inside one guarded update per line, never a sum over returns; at most 200 statements on primary keys |
| Twice / parallel: two returns of the last unit of a line at once | The second guarded update waits for the first's row lock, re-checks `ReturnedQuantity + 1 <= Quantity` on the new value and matches nothing: `409 RETURN_QUANTITY_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Quantity = z.int().min(1).max(999)
const ReturnInput = z.object({ Lines: z.array(z.object({ OrderLineId: z.uuid(), Quantity })).min(1).max(200) })

export async function ReserveReturnQuantities(Tx: TTx, TenantId: string, CustomerId: string, OrderId: string, Input: z.infer<typeof ReturnInput>) {
  const Wanted = new Map<string, number>()
  for (const L of Input.Lines) Wanted.set(L.OrderLineId, (Wanted.get(L.OrderLineId) ?? 0) + L.Quantity)
  const [Order] = await Tx.select({ DeliveredAt: Orders.DeliveredAt }).from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId), eq(Orders.CustomerId, CustomerId)))
  if (!Order) throw new AppError("ORDER_NOT_FOUND", 404)
  if (!Order.DeliveredAt || !WithinReturnWindow(Order.DeliveredAt, new Date())) throw new AppError("RETURN_WINDOW_CLOSED", 409)
  for (const Id of [...Wanted.keys()].sort()) {
    const Units = Wanted.get(Id)!
    const [Line] = await Tx.update(OrderLines).set({ ReturnedQuantity: sql`${OrderLines.ReturnedQuantity} + ${Units}` })
      .where(and(eq(OrderLines.TenantId, TenantId), eq(OrderLines.OrderId, OrderId), eq(OrderLines.Id, Id),
        sql`${OrderLines.ReturnedQuantity} + ${Units} <= ${OrderLines.Quantity}`))
      .returning({ Id: OrderLines.Id })
    if (!Line) throw new AppError("RETURN_QUANTITY_EXCEEDED", 409, { OrderLineId: Id })
  }
}
```

The check and the write are one statement per line, the same guard as `domains/commerce/returns.md` (which also creates the `Returns` rows); lines are updated in sorted id order so two returns on one order cannot deadlock, and any failure rolls back the whole transaction. Duplicate line ids in the request are summed first, so `[{ L1, 1 }, { L1, 1 }]` cannot pass twice. Run with three parallel single-unit returns on a line with one unit left (PostgreSQL 16): one succeeds, two get `409`. `OrderLines` keeps `CHECK ("ReturnedQuantity" <= "Quantity")` as the last wall.

Other stacks: the same guarded update in any ORM (Prisma `updateMany` with the condition and a `count` check; Laravel `where(...)->increment(...)` and check the affected rows).

## Verify

- [ ] `[M]` Quantity `-1`, `0`, `1.5` return 400 on cart, order, return and stock-adjust endpoints.
- [ ] `[M]` Calling each later workflow step directly from an earlier state returns 409.
- [ ] `[M]` A return naming a line of another order returns 404.
- [ ] `[S]` Splitting a withdrawal into small ones stops at the daily total.
- [ ] `[S]` Two parallel returns of the last unit: one 201, one 409.
- [ ] `[A]` Two accounts sharing a verified phone share the trial and the welcome offer.

## Pitfalls

- **Trusting the "Step" field the wizard sends** → the client jumps to the last step → state from the database.
- **Limits per request instead of per customer and day** → ten small requests pass a large limit → windowed counters per actor.
- **Refunding everything to the wallet** → points and gift cards turned into cash → refund by the route paid.

## Related

`backend/workflows/state-machines.md` · `domains/commerce/returns.md` · `security/payment-tampering.md` · `security/promo-coupon-abuse.md` · `security/race-condition-exploits.md` · `backend/workflows/approvals.md` · `domains/saas/trials.md`
