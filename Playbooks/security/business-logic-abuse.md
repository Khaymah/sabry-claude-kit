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
- Child ids in a request (order lines, installments, attachments) are resolved through their parent and the tenant; a line from another order is `404`, even when the same customer owns both (`security/idor-object-access.md`).
- Cumulative rules read stored totals: returnable quantity = bought − already returned (locked row), refundable = paid − refunded (`backend/data/money.md`).
- Value returns by the route it came in: points-paid share back to points, card share to the card, gift card share to the gift card; never all to cash or wallet.
- Dates that decide money or periods (invoice date, service date) are set by the server or validated against the open period (`domains/accounting/period-close.md`); client timestamps are display hints.
- Lines per order are capped (default 200) and lines of the same SKU are merged, so per-line rounding cannot be multiplied by thousands of lines.

### Standard — adds

- Limits per actor and window: daily withdrawal or transfer totals per customer per Cairo day (`DayBounds`, `backend/data/time-zones.md`) or per rolling 24 hours when the owner says, kept in counter rows updated atomically with the action.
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
| `POST /orders/{id}/ship` while the order is `PendingPayment` | `409 INVALID_TRANSITION`; nothing shipped |
| Return of 3 units on a line bought with quantity 2 | `409 RETURN_QUANTITY_EXCEEDED` with `Details: { Returnable: 2 }` |
| Return request naming a line of another order by the same customer | `404 ORDER_LINE_NOT_FOUND` |
| Item paid half with points, half by card, then returned | Points share back to points, card share refunded to the card |
| Ten withdrawals of 1,000 EGP when the daily limit is 5,000 | The sixth gets `409 DAILY_LIMIT` with `Details: { ResetsAt }` (next Cairo midnight) |
| Trial started again with a new email and the same verified phone | `409 TRIAL_USED` |
| Approved purchase order edited to add lines | Returns to `Draft`; the approval must be given again |
| Cross-tenant: cart with another tenant's product id | `404 PRODUCT_NOT_FOUND`; no price leaked |
| Old rows: returns that exceeded the bought quantity before this rule | A report lists them for staff; new returns on those lines are blocked at zero returnable |
| Data at 100×: orders with 200 lines, 1M returns | Returnable quantity comes from `ReturnedQuantity` on the locked line row, not a sum over returns; counters are indexed by `(TenantId, CustomerId, Day)` |
| Twice / parallel: two returns of the last unit of a line at once | The line row is locked; the second sees the updated `ReturnedQuantity` and gets `409 RETURN_QUANTITY_EXCEEDED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ReturnInput = z.object({
  Lines: z.array(z.object({ OrderLineId: z.uuid(), Quantity: z.int().min(1).max(999) })).min(1).max(200),
})

export async function CreateReturn(TenantId: string, CustomerId: string, OrderId: string, Input: z.infer<typeof ReturnInput>) {
  const Wanted = new Map<string, number>()
  for (const L of Input.Lines) Wanted.set(L.OrderLineId, (Wanted.get(L.OrderLineId) ?? 0) + L.Quantity)
  return db.transaction(async (Tx) => {
    const [Order] = await Tx.select({ Id: Orders.Id }).from(Orders)
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId), eq(Orders.CustomerId, CustomerId),
        eq(Orders.Status, "Delivered"), gt(Orders.ReturnUntil, sql`now()`)))
      .for("update")
    if (!Order) throw new AppError("ORDER_NOT_RETURNABLE", 409)
    const Lines = await Tx.select({ Id: OrderLines.Id, Quantity: OrderLines.Quantity, ReturnedQuantity: OrderLines.ReturnedQuantity })
      .from(OrderLines)
      .where(and(eq(OrderLines.TenantId, TenantId), eq(OrderLines.OrderId, OrderId), inArray(OrderLines.Id, [...Wanted.keys()])))
      .orderBy(OrderLines.Id).for("update")
    if (Lines.length !== Wanted.size) throw new AppError("ORDER_LINE_NOT_FOUND", 404)
    for (const Line of Lines) {
      const Returnable = Line.Quantity - Line.ReturnedQuantity
      if (Wanted.get(Line.Id)! > Returnable) throw new AppError("RETURN_QUANTITY_EXCEEDED", 409, { OrderLineId: Line.Id, Returnable })
    }
    for (const Line of Lines) {
      await Tx.update(OrderLines).set({ ReturnedQuantity: sql`${OrderLines.ReturnedQuantity} + ${Wanted.get(Line.Id)!}` })
        .where(and(eq(OrderLines.TenantId, TenantId), eq(OrderLines.Id, Line.Id)))
    }
    return InsertReturn(Tx, TenantId, OrderId, Wanted)
  })
}
```

The order row lock serialises returns on one order, and the line locks are taken in id order; the checks run on the locked values. `OrderLines` has `CHECK ("ReturnedQuantity" <= "Quantity")` as the last wall. A non-existent order, another customer's order and an order outside the window share `409 ORDER_NOT_RETURNABLE` here; use `404` first if the project distinguishes "not found" for this route. The per-line updates are at most 200 statements on locked rows; a single `UPDATE … FROM (VALUES …)` as in `backend/data/concurrency.md` is the faster form.

Other stacks: the same locked read and checks in any ORM; Laravel `lockForUpdate()`; Django `select_for_update()`.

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
