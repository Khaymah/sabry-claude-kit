# Order notifications to customers

- **Situation:** telling the customer what happens to an order (رسايل الاوردر): order received, confirm your COD order, shipped with a tracking link, out for delivery with the amount to pay, delivered, cancelled, refunded; WhatsApp first then SMS, guests with only a phone, "the customer got 'out for delivery' after 'delivered'", "two SMS for the same shipment", "the driver asked for more than the order amount", staff alerts for new orders.
- **Skip when:** the generic machinery (outbox, dedupe, preferences, quiet hours, channel adapters) is the question: `domains/messaging/notifications.md`; WhatsApp templates and the 24-hour window: `domains/messaging/whatsapp.md`. This file maps order events onto them.
- **Decision:** order messages are produced only from committed order events (the `order.status` outbox row of the state machine and the shipment, refund and confirmation events), mapped by a per-tenant table from event to channels and template, inserted as `Notifications` rows with the dedupe key `Order:<OrderId>:<Event>[:<Attempt>]`, and the sender re-reads the order at send time and skips a message whose stage the order has already passed; contents come from the order snapshot, links use the order's `TrackingToken`, and the COD amount is always stated. Events, channels, templates and quiet hours are the owner's; outbox-only production, dedupe keys and no personal data beyond what the message needs are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Email or SMS on placed, shipped and cancelled |
| Standard | WhatsApp templates with SMS fallback, guest recipients, out-for-delivery with COD amount, stale-message skipping, staff alerts |
| Advanced | Per-tenant templates and senders, delivery-rate monitoring, message cost reports per channel |

## Rules

### Minimum — always, never cut

- Messages are created from the event inside the transaction that changed the order (outbox), never sent from a controller after commit or from a status column poller (`domains/commerce/order-state-machine.md`).
- Dedupe key per event: `Order:<OrderId>:<Event>`; repeatable events add their sequence (`OutForDelivery:<AttemptNo>`, `Refunded:<RefundId>`), so a retried transition or webhook never sends twice and a second delivery attempt still does.
- Recipient: an account order goes to its `CustomerId`; a guest order is written with `GuestRef` `Order:<OrderId>` and `UserId` null (`domains/messaging/notifications.md`; never the order id in `UserId`), with the phone and email read from `OrderContacts` at send time (`domains/commerce/guest-checkout.md`), so a corrected phone gets the next message.
- Links are `/t/<TrackingToken>`, never an order id or a signed-in URL; SMS and WhatsApp never carry the full address, national id or card digits.
- Amounts come from the stored order totals in piasters, formatted at render (`frontend/rtl-i18n.md`); the out-for-delivery message states the exact COD amount to pay, so a driver cannot ask for more.
- Every query filters `TenantId`; a template, rule or order id of another tenant is `404`.

### Standard — adds

- `OrderMessageRules (TenantId, Event, Channel, TemplateKey, Enabled)`; defaults: `Placed` (WhatsApp, email), `CodConfirmationRequest` (WhatsApp buttons, `domains/commerce/cod-order-confirmation.md`), `Shipped` and `OutForDelivery` (WhatsApp, SMS fallback), `Delivered`, `Cancelled`, `Refunded` (WhatsApp, email). SMS only for the events the owner lists, because it costs per segment (`domains/messaging/sms.md`).
- Fallback: WhatsApp not delivered within 10 minutes, or the number is not on WhatsApp → one SMS with the same dedupe key and `Channel = 'Sms'`.
- Stale skip: the sender compares the event's stage with the order's current status rank; `OutForDelivery` after `Delivered` or `Cancelled`, or `Shipped` after `Delivered`, is marked `Skipped`.
- Collapse: events of one order within 2 minutes (placed then auto-confirmed) send only the latest stage's message; the earlier rows are `Skipped`.
- Quiet hours 22:00–09:00 Cairo for `Placed`, `Delivered` and `Refunded`; time-bound messages (`OutForDelivery`, COD confirmation) send now or not at all.
- Template version and rendered language (`ar` default) are stored on the row, so a dispute shows exactly what the customer received.
- Staff alerts (new order, order in review, COD refused) go to staff users through the same table with their own category, never to a personal phone hard-coded in code.

### Advanced — adds

- Per-tenant WhatsApp sender numbers and approved templates; a tenant without its own falls back to the platform's with the store name as a variable.
- Delivery rate per event and channel alerts when it drops below the owner's floor.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "Shipped" webhook delivered three times | One row per channel (dedupe key); one message |
| Courier sends "Delivered" while "Out for delivery" is queued in quiet hours | The queued message is `Skipped` at send time; only "Delivered" goes out |
| Second delivery attempt the next day | `OutForDelivery:2` is a new key; the customer is told again |
| Guest corrects his phone after ordering | The next message reads `OrderContacts` at send time and goes to the new phone; sent ones are not resent |
| Partial refund twice on one order | `Refunded:<RefundId>` per refund; two messages with each amount |
| Order cancelled while the "Placed" message waits for quiet hours to end | At 09:00 the sender sees `Cancelled`, skips "Placed", sends only "Cancelled" |
| Customer replied STOP on WhatsApp | Marketing stops; transactional order messages fall back to SMS for the events the owner chose |
| Template variable gets a 2,000-character product name | Truncated at render to the template's limit; never sent raw |
| Admin bulk-ships 1,000 orders | One `INSERT … SELECT` of 1,000 outbox rows; the fan-out job inserts notification rows in chunks of 500; the WhatsApp adapter respects the provider's rate |
| Tracking link opened with another tenant's token on this store's domain | `404` (the lookup filters `TenantId`) |
| Data at 100×: 200,000 orders a day, 3 messages each | Inserts by the outbox handler only; unique `(UserId, DedupeKey, Channel)` index; sender claims rows by `Status = 'Pending'`; rows older than 90 days archived |
| Twice / parallel: two workers process the same outbox row | Unique dedupe index: one inserts, the other gets no rows and stops |

## Example — Standard, Bun + Hono + Drizzle

```ts
const StageRank: Record<string, number> = { Placed: 1, Confirmed: 2, Shipped: 3, OutForDelivery: 4, Delivered: 5, Cancelled: 9, Refunded: 9 }
const StatusRank: Record<string, number> = { Pending: 1, Paid: 1, Processing: 2, Shipped: 3, Delivered: 5, Completed: 5, Cancelled: 9, Refunded: 9, Returned: 9, PartiallyReturned: 5 }

export async function OnOrderEvent(Tx: TTx, TenantId: string, E: { OrderId: string; Event: string; Seq?: string }) {
  const [Order] = await Tx.select({ CustomerId: Orders.CustomerId }).from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, E.OrderId)))
  if (!Order) return
  const Rules = await Tx.select({ Channel: OrderMessageRules.Channel, TemplateKey: OrderMessageRules.TemplateKey }).from(OrderMessageRules)
    .where(and(eq(OrderMessageRules.TenantId, TenantId), eq(OrderMessageRules.Event, E.Event), eq(OrderMessageRules.Enabled, true)))
  if (Rules.length === 0) return
  const DedupeKey = `Order:${E.OrderId}:${E.Event}${E.Seq ? `:${E.Seq}` : ""}`
  await Tx.insert(Notifications).values(Rules.map((R) => ({
    TenantId, UserId: Order.CustomerId, GuestRef: Order.CustomerId ? null : `Order:${E.OrderId}`, Channel: R.Channel, Category: "Order", DedupeKey,
    Payload: { OrderId: E.OrderId, Event: E.Event, TemplateKey: R.TemplateKey },
  }))).onConflictDoNothing()
}

export async function IsStale(TenantId: string, OrderId: string, Event: string) {
  const [Order] = await db.select({ Status: Orders.Status }).from(Orders).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId)))
  if (!Order) return true
  const Current = StatusRank[Order.Status] ?? 0
  const Stage = StageRank[Event] ?? 0
  return Stage < 9 && Current > Stage
}
```

`OnOrderEvent` is the outbox handler for `order.status`, shipment, refund and confirmation events; the generic sender of `domains/messaging/notifications.md` calls `IsStale` right after claiming a row and marks it `Skipped` when true. Delivery attempts come from shipment events, which carry the attempt number as `Seq`. `Cancelled` and `Refunded` are never stale.

Other stacks: any outbox and queue; what must not change is producing from committed events and the stale check at send time.

## Verify

- [ ] `[M]` Replaying an order's status webhook three times leaves one notification row per channel.
- [ ] `[M]` No message body contains a full address, national id or an order id URL.
- [ ] `[S]` "Out for delivery" queued before "Delivered" is skipped at send time.
- [ ] `[S]` A guest's corrected phone receives the next message.
- [ ] `[A]` Delivery rate per event is reported and alerts below the floor.

## Pitfalls

- **Sending from the controller after commit** → crashes lose messages, retries duplicate them → outbox rows.
- **Dedupe key from the job id** → every retry is "new" → key from order and event.
- **Rendering from the live catalog** → message shows a different price than the order → order snapshot.
- **Order id in the tracking link** → anyone can enumerate orders → `TrackingToken`.

## Related

`domains/messaging/notifications.md` · `domains/messaging/whatsapp.md` · `domains/messaging/sms.md` · `domains/commerce/order-state-machine.md` · `domains/commerce/guest-checkout.md` · `domains/commerce/cod-order-confirmation.md` · `domains/commerce/shipping.md`
