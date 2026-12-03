# COD order confirmation

- **Situation:** cash-on-delivery orders that must be confirmed before shipping (تأكيد الاوردر): a WhatsApp message with Confirm / Cancel buttons, call-centre agents calling customers, OTP at checkout for new phones, auto-confirming trusted customers, orders nobody answers for, "we shipped 300 fake orders and paid the courier for the returns", "two agents called the same customer".
- **Skip when:** every order is prepaid; the guest OTP step alone is enough (`domains/commerce/guest-checkout.md` covers it); refusal history and blocking rules on the customer (`domains/commerce/customer-accounts.md` `CodRefusals`, `CodBlockedAt`).
- **Decision:** a COD order stays `Pending` with `ConfirmationStatus = 'Required'` and a `ConfirmDeadline` until one guarded update moves it to `Confirmed` (by the customer's signed WhatsApp reply, an agent's call outcome or OTP) or to `Auto` for trusted customers, and only then may `ChangeStatus` move it to `Processing` and the courier shipment be created after commit; every attempt is an append-only row, agents claim orders with a time-limited lease, and a job cancels unconfirmed orders at the deadline through the state machine so stock returns. Channels, attempt counts, calling hours and the trust rule are the owner's; the guarded transitions, signed reply tokens and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few dozen COD orders a day, one person confirms by phone |
| Standard | WhatsApp confirm buttons, an agent queue with attempts, auto-confirm for trusted customers, deadline cancellation |
| Advanced | Thousands of COD orders a day, risk-based routing (`domains/commerce/order-fraud-risk.md`), deposit-for-COD on risky orders |

## Rules

### Minimum — always, never cut

- `Orders.ConfirmationStatus` in `NotRequired` (prepaid), `Required`, `Confirmed`, `Auto`, `Rejected`; `ConfirmDeadline timestamptz`. The order-state map gains one guarded row: `Pending → Processing` only when `"PaymentMethod" = 'COD' AND "ConfirmationStatus" IN ('Confirmed', 'Auto')` (`domains/commerce/order-state-machine.md`); otherwise `409 CONFIRMATION_REQUIRED`.
- Confirming is `UPDATE "Orders" SET "ConfirmationStatus" = 'Confirmed' WHERE "TenantId" = $t AND "Id" = $o AND "Status" = 'Pending' AND "ConfirmationStatus" = 'Required' RETURNING`; no row → re-read and return the current state (already confirmed is success, cancelled is `409 ORDER_NOT_PENDING`).
- A customer's "Cancel" reply moves the order through `ChangeStatus(…, "Cancelled", Reason = 'CustomerCancelledAtConfirmation')`, which returns stock in the same transaction.
- No courier shipment, label or pick list exists for an unconfirmed COD order; the shipment job is enqueued in the confirming transaction and runs after commit (`domains/logistics/carrier-labels.md`).
- WhatsApp buttons carry an opaque random token stored hashed with the order (`ConfirmTokenHash`), never the order id; the inbound webhook is verified and deduplicated (`security/incoming-webhook-verification.md`); an unknown or used token answers `200` and does nothing.
- Agent actions need `Orders.ConfirmCod`; every query filters `TenantId`; another tenant's order id → `404 ORDER_NOT_FOUND`.

### Standard — adds

- `CodConfirmationAttempts (Id, TenantId, OrderId, Channel, Outcome, AgentId, Note, CreatedAt)` with `Outcome` in `Confirmed`, `Cancelled`, `NoAnswer`, `WrongNumber`, `CallBack`, `Edited`; append-only, one row per call or message result.
- Queue: agents claim the next order with `UPDATE … SET "ClaimedBy" = $a, "ClaimedUntil" = $Now + 10 min WHERE "Id" = (SELECT "Id" … WHERE "ConfirmationStatus" = 'Required' AND ("ClaimedUntil" IS NULL OR "ClaimedUntil" < $Now) AND "NextAttemptAt" <= $Now ORDER BY "ConfirmDeadline" LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING`, so two agents never call the same customer.
- Attempts follow the owner's plan (default 3 calls over 48 hours, at least 2 hours apart, only 10:00–21:00 Cairo); `NextAttemptAt` is set from the plan in Cairo time (`backend/data/time-zones.md`).
- Auto-confirm at placement when the customer has at least one delivered COD order, `CodRefusals = 0` and the total is under the owner's cap; `ConfirmationStatus = 'Auto'` and an attempt row with `Channel = 'Rule'`.
- Deadline job every 5 minutes: orders past `ConfirmDeadline` still `Required` are cancelled through `ChangeStatus` with reason `NoConfirmation`, in batches of 200 with `SKIP LOCKED`.
- Changes the customer asks for during the call (quantity, size, address) go through `domains/commerce/order-editing.md` with the order `Version`, then the agent confirms.
- Metrics per channel and agent: confirmation rate, then delivery and refusal rate of confirmed orders.

### Advanced — adds

- Risky orders (`domains/commerce/order-fraud-risk.md`) skip auto-confirm and may require the shipping fee prepaid by a payment link before confirmation.
- A second WhatsApp reminder at half the deadline; an agent call only for orders still silent.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer presses "Confirm" twice, or WhatsApp and an agent confirm at once | The guarded update matches once; the second sees `Confirmed` and returns success; one shipment job (dedupe key `Ship:<OrderId>`) |
| "Confirm" pressed after the deadline (cancelled already, or the 5-minute job has not run yet) | `409 ORDER_NOT_PENDING` or `409 CONFIRMATION_EXPIRED`; the reply says "this order was cancelled, please order again"; never reopened or confirmed late |
| Agent marks `NoAnswer` three times | `ConfirmationStatus` stays `Required`; the deadline job cancels it and stock returns |
| Two agents open the queue at the same second | `FOR UPDATE SKIP LOCKED` gives them different orders |
| Agent's lease expires mid-call (10 minutes) | Another agent can claim it; the first agent's late outcome is still stored, and the guarded confirm wins once |
| Customer with 4 delivered COD orders, no refusals, total 1,200.00 under a 3,000.00 cap | `Auto` at placement, no call |
| Customer with `CodBlockedAt` set | Checkout refuses COD with `409 PAYMENT_METHOD_NOT_ALLOWED` before any confirmation (customer-accounts rule) |
| Forged webhook with a guessed token or another tenant's order id | Signature check fails → `401`; a valid signature with an unknown token → `200`, nothing changes |
| Admin tries to ship an unconfirmed COD order | `409 CONFIRMATION_REQUIRED` from the transition guard |
| Old COD orders from before this rule | Migrated with `ConfirmationStatus = 'Auto'` and a note, so the new guard does not block them |
| Data at 100×: 20,000 COD orders on a White Friday day | Partial index `(TenantId, ConfirmDeadline) WHERE "ConfirmationStatus" = 'Required'`; the queue claim is one indexed statement; WhatsApp messages sent by the outbox in batches within the provider's rate |
| Twice / parallel: the deadline job cancels while the customer confirms | Both guard on `Status = 'Pending'` and `ConfirmationStatus = 'Required'`; one wins; the loser gets no row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmCodOrder(TenantId: string, OrderId: string, Channel: "WhatsApp" | "Call" | "Otp", ActorId: string | null, Now: Date) {
  return db.transaction(async (Tx) => {
    const [Done] = await Tx.update(Orders).set({ ConfirmationStatus: "Confirmed", ClaimedBy: null, ClaimedUntil: null, Version: sql`${Orders.Version} + 1` })
      .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId), eq(Orders.Status, "Pending"), eq(Orders.PaymentMethod, "COD"), eq(Orders.ConfirmationStatus, "Required"), gt(Orders.ConfirmDeadline, Now)))
      .returning({ Id: Orders.Id })
    if (!Done) {
      const [Cur] = await Tx.select({ Status: Orders.Status, ConfirmationStatus: Orders.ConfirmationStatus }).from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId)))
      if (!Cur) throw new AppError("ORDER_NOT_FOUND", 404)
      if (Cur.ConfirmationStatus === "Confirmed" || Cur.ConfirmationStatus === "Auto") return { AlreadyConfirmed: true }
      if (Cur.Status === "Pending" && Cur.ConfirmationStatus === "Required") throw new AppError("CONFIRMATION_EXPIRED", 409)
      throw new AppError("ORDER_NOT_PENDING", 409, { Status: Cur.Status })
    }
    await Tx.insert(CodConfirmationAttempts).values({ TenantId, OrderId, Channel, Outcome: "Confirmed", AgentId: ActorId })
    await Enqueue(Tx, TenantId, "Shipping.CreateShipment", { OrderId }, `Ship:${OrderId}`)
    return { AlreadyConfirmed: false }
  })
}

export async function ClaimNextCodOrder(TenantId: string, AgentId: string, Now: Date) {
  const At = Now.toISOString()
  const Lease = new Date(Now.getTime() + 10 * 60_000).toISOString()
  const Rows = await db.execute<{ Id: string }>(sql`
    UPDATE "Orders" SET "ClaimedBy" = ${AgentId}, "ClaimedUntil" = ${Lease}::timestamptz
    WHERE "Id" = (
      SELECT "Id" FROM "Orders"
      WHERE "TenantId" = ${TenantId} AND "Status" = 'Pending' AND "ConfirmationStatus" = 'Required'
        AND ("ClaimedUntil" IS NULL OR "ClaimedUntil" < ${At}::timestamptz) AND "NextAttemptAt" <= ${At}::timestamptz
      ORDER BY "ConfirmDeadline" LIMIT 1 FOR UPDATE SKIP LOCKED)
    AND "TenantId" = ${TenantId}
    RETURNING "Id"`)
  return Rows[0]?.Id ?? null
}
```

The shipment job moves the order `Pending → Processing` through `ChangeStatus` before creating the label, so the guard sees the confirmation. The WhatsApp handler resolves the button token to the order by its hash inside the tenant of the connection, then calls `ConfirmCodOrder` or `ChangeStatus(…, "Cancelled")`.

Other stacks: any queue table works the same with `SKIP LOCKED`; never confirm by setting a flag from the agent's browser without the guard.

## Verify

- [ ] `[M]` An unconfirmed COD order cannot reach `Processing` or get a courier label.
- [ ] `[M]` Parallel confirm and cancel on one order: exactly one wins; stock is returned only if cancel won.
- [ ] `[S]` Two agents claiming at once never receive the same order.
- [ ] `[S]` An order silent past its deadline is cancelled by the job and its stock returned once.
- [ ] `[A]` Risky orders are never auto-confirmed.

## Pitfalls

- **Order id in the WhatsApp button payload** → anyone can confirm or cancel others' orders → opaque hashed token.
- **Shipping created at placement for COD** → courier fees and return trips for fake orders → create after confirmation.
- **Agents picking orders from a shared list** → two calls to one customer, none to others → leased claim with `SKIP LOCKED`.
- **Deadline enforced only by the UI** → old unconfirmed orders hold stock forever → job plus guard.

## Related

`domains/commerce/order-state-machine.md` · `domains/commerce/guest-checkout.md` · `domains/commerce/customer-accounts.md` · `domains/commerce/order-fraud-risk.md` · `domains/messaging/whatsapp.md` · `domains/commerce/order-editing.md` · `domains/logistics/carrier-labels.md` · `backend/data/concurrency.md`
