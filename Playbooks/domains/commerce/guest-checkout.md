# Guest checkout

- **Situation:** "اشتري من غير ما اعمل حساب", ordering with only a name, phone and address, a guest tracking their order later, "find my order" by order number and phone, fake COD orders from guests, a guest who later signs up and wants to see old orders, guest email or phone typed wrong.
- **Skip when:** every buyer must have an account (B2B, subscriptions); the cart merge on login is `domains/commerce/cart-checkout.md`; accounts themselves are `domains/commerce/customer-accounts.md`.
- **Decision:** a guest order has `CustomerId = NULL` and its own contact snapshot (`OrderContacts`: normalised phone, optional email, name); the guest reaches it only through the order's random `TrackingToken` link or by order number plus the same phone (rate-limited, one uniform `404`), and guest orders join an account only after that account verifies the same phone or email by OTP, never because someone typed a matching phone. Fields, limits and codes the project already has win over these defaults.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Guest orders with a tracking link sent by SMS or WhatsApp |
| Standard | Order lookup by number and phone, COD verification rules, claiming orders into a new account |
| Advanced | Fraud scoring for guest COD, address and phone reputation, guest returns self-service |

## Rules

### Minimum — always, never cut

- Phone is required and normalised with `NormalizePhone` (`domains/egypt/phone-numbers.md`); email optional, lower-cased, max 254; name 2–100 characters; address by governorate and city ids (`domains/egypt/addresses-governorates.md`) → else `400 VALIDATION_FAILED` with every field in `Details`.
- The contact and address are snapshotted on the order; there is no guest address book and no guest profile to edit.
- Place-order takes an `Idempotency-Key` exactly like signed-in checkout (`backend/reliability/idempotency.md`); totals are computed on the server (`domains/commerce/checkout-tax-shipping-totals.md`).
- The tracking page is reached by `/t/{TrackingToken}` (random, 24 bytes, `UNIQUE`, `backend/data/ids-and-numbers.md`): it shows status, items and totals, the phone masked (`010•••••678`) and the address without the street line; it never shows full contact data and never signs anyone in.
- Tracking pages send `Referrer-Policy: no-referrer` and the token is masked in access logs (`security/log-scrubbing-pii.md`).
- A guest order never attaches to an existing account automatically, even when the phone matches a customer's.

### Standard — adds

- "Find my order": order number plus phone, both validated, compared on the normalised phone; wrong phone, wrong number and another tenant's order all return the same `404 ORDER_NOT_FOUND`; rate-limited per IP and per order number (default 10 per hour) → `429` with `Retry-After` (`security/enumeration-attacks.md`).
- COD for guests: the tenant setting `GuestCodRequiresOtp` (default on for a phone with no delivered order) requires confirmation by OTP, signed WhatsApp reply or call before the order leaves `Pending`, and an unconfirmed order is cancelled at its deadline, releasing stock (`domains/commerce/cod-order-confirmation.md`).
- Claiming: after a customer verifies a phone by OTP (or an email by link), one guarded `UPDATE … SET "CustomerId" = $c WHERE "TenantId" = $t AND "CustomerId" IS NULL AND <contact matches the verified value>` moves those guest orders to the account and logs it (`backend/data/audit-log.md`).
- Marketing consent is an unticked box stored with the order; a guest email or phone is not added to campaigns without it (`domains/crm/email-campaigns.md`).
- Guest contact data follows the retention policy: after the return window and the accounting retention period, contacts are anonymised in batches, order totals kept (`backend/data/data-retention.md`).
- Rate limits on guest place-order per IP and per phone (default 5 per hour per phone) stop scripted fake orders.

### Advanced — adds

- Risk rules per guest COD order (refusal history of the phone, new phone, many orders in minutes) decide `Allow`, `Review` or `Block` (`domains/commerce/order-fraud-risk.md`).
- Guest returns through the tracking link, re-verified by OTP to the order's phone before a refund to a new destination.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Guest types `+20 10 1234 5678`; lookup later with `01012345678` | Both normalise to the same value; lookup succeeds |
| Lookup with a correct order number and someone else's phone | `404 ORDER_NOT_FOUND`, identical body and timing class to a wrong number |
| 1,000 lookups from one IP cycling order numbers | `429` after the limit; no order data returned in between |
| Guest phone matches an existing customer's account | Order stays a guest order; it appears in that account only after the account holder verifies the phone by OTP and claims |
| Attacker signs up with a victim's phone but cannot pass OTP | No claim; victim's guest orders stay hidden from the new account |
| Guest COD order, OTP never entered | Order `Pending`, not sent to the courier; cancelled after the window, stock released |
| Tracking token pasted into a shared screenshot | Viewer sees masked contact data only; cannot change the address or cancel without OTP to the order's phone |
| Tracking token for another tenant's storefront domain | Lookup is `WHERE "TenantId" = $t AND "TrackingToken" = $token` → `404` |
| Data at 100× (5M guest orders, 30 lookups/s) | Lookup by unique `(TenantId, Number)` then contact match on `OrderContacts` primary key; claim uses an index `(TenantId, Phone)` on `OrderContacts`; no scan |
| Twice / parallel: the guest double-taps "Place order" | Same idempotency key → one order, one SMS |
| Twice / parallel: two accounts verify the same phone and claim at once | The `"CustomerId" IS NULL` guard lets one claim each order; the other's update returns no rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const OrderContacts = pgTable("OrderContacts", { OrderId: uuid("OrderId").primaryKey(), TenantId: uuid("TenantId").notNull(), Phone: text("Phone").notNull(), Email: text("Email"), Name: text("Name").notNull() }, (T) => [index("OrderContactsPhone").on(T.TenantId, T.Phone)])

export async function FindGuestOrder(TenantId: string, Number: string, PhoneInput: string) {
  const Phone = NormalizePhone(PhoneInput)
  if (!Phone || !/^ORD-\d{4}-\d{6,9}$/.test(Number)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: Phone ? "Number" : "Phone", Code: "invalid" }])
  const [Row] = await db.select({ Number: Orders.Number, Status: Orders.Status, TotalMinor: Orders.TotalMinor, Token: Orders.TrackingToken })
    .from(Orders)
    .innerJoin(OrderContacts, and(eq(OrderContacts.OrderId, Orders.Id), eq(OrderContacts.TenantId, TenantId)))
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Number, Number), eq(OrderContacts.Phone, Phone)))
  if (!Row) throw new AppError("ORDER_NOT_FOUND", 404)
  return { Number: Row.Number, Status: Row.Status, TotalMinor: String(Row.TotalMinor), TrackingPath: `/t/${Row.Token}` }
}

export async function ClaimGuestOrders(Tx: TTx, TenantId: string, CustomerId: string, VerifiedPhone: string) {
  return Tx.update(Orders).set({ CustomerId })
    .where(and(eq(Orders.TenantId, TenantId), isNull(Orders.CustomerId),
      sql`${Orders.Id} IN (SELECT "OrderId" FROM "OrderContacts" WHERE "TenantId" = ${TenantId} AND "Phone" = ${VerifiedPhone})`))
    .returning({ Id: Orders.Id })
}
```

The route in front of `FindGuestOrder` applies the per-IP and per-number rate limit before the query. `ClaimGuestOrders` runs in the same transaction that marks the phone verified on the customer; the response lists the claimed order ids.

Other stacks: the same token and claim rules in any framework; never put the order id or phone in the tracking URL.

## Verify

- [ ] `[M]` Placing a guest order whose phone matches a customer does not show it in that customer's account.
- [ ] `[M]` The tracking page shows the phone masked and no street line.
- [ ] `[S]` Wrong phone and wrong number return the same body and status; the 11th lookup in an hour returns 429.
- [ ] `[S]` After OTP verification, guest orders with that phone move to the account once; a second claim moves nothing.
- [ ] `[A]` A high-risk guest COD order waits for manual confirmation before a courier shipment is created.

## Pitfalls

- **Auto-attaching guest orders by phone at signup** → anyone sees a stranger's orders and address → claim only after OTP.
- **Sequential order ids in the tracking URL** → order enumeration → random token.
- **Different errors for "no such order" and "wrong phone"** → lets attackers confirm order numbers → one uniform 404.
- **No verification on guest COD** → fake orders lock stock and cost courier fees → OTP or confirmation by owner rule.

## Related

`domains/commerce/cart-checkout.md` · `domains/commerce/customer-accounts.md` · `backend/data/ids-and-numbers.md` · `domains/commerce/cod-order-confirmation.md` · `security/enumeration-attacks.md` · `domains/egypt/phone-numbers.md`
