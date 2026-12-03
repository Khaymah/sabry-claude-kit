# Supplier bookings for travel services

- **Situation:** a travel agency books the services behind a customer's trip with suppliers (حجوزات الموردين): hotel rooms, transfers, flights, Nile cruises, guides, entry tickets; by API (bed banks, airline consolidators) or by phone, email and WhatsApp with Egyptian hotels and transport companies; "on request" vs confirmed, supplier confirmation numbers, vouchers, the supplier API timed out, the supplier confirmed after the customer cancelled, matching the supplier's invoice.
- **Skip when:** the agency only resells packaged departures whose services are pre-contracted (`domains/travel/tour-packages-departures.md`, `domains/travel/allotments-pricing.md`) and books nothing per customer.
- **Decision:** each service in a customer's travel booking is a `SupplierBookings` row with its own guarded status (`Requested → Confirmed | Rejected | Unknown | PriceChanged`, `Confirmed → CancelRequested → Cancelled`), the supplier's reference, the net cost in the supplier's currency and the cancellation terms snapshotted when confirmed; every supplier call is made after commit by a job with our row id as the idempotency reference, a timeout sets `Unknown` and the job looks the booking up at the supplier before any retry; the customer's booking is `Confirmed` only when every required service is. Status names, voucher numbering and codes the owner or project already uses win; no supplier call inside a transaction and no retry without lookup are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Services booked by phone or email and recorded by staff |
| Standard | Supplier APIs, options with expiry, vouchers, supplier invoice matching, margins |
| Advanced | Bed banks and consolidators at volume, price re-check before booking, many currencies |

## Rules

### Minimum — always, never cut

- `SupplierBookings (TenantId, TravelBookingId, SupplierId, ServiceType, ServiceFrom, ServiceTo, Status, SupplierRef, ConfirmedBy, NetMinor, NetCurrency, Terms, OptionUntil, Version)`; amounts in the supplier currency's minor units (`backend/data/money.md`).
- Every status change is a guarded `UPDATE … WHERE "Status" = $from`; `Confirmed` needs a `SupplierRef` (and for manual confirmations the supplier person's name and channel) → else `400 VALIDATION_FAILED`.
- No supplier API call inside a database transaction: the request is an outbox job enqueued with the row (`backend/reliability/background-jobs.md`); the job re-reads the row and does nothing unless it is still `Requested`.
- Our row id is the client reference / idempotency key sent to the supplier. On timeout the row becomes `Unknown`; the next attempt first searches the supplier by that reference and only re-sends when the supplier has no record (`backend/reliability/outbound-calls.md`).
- The customer booking is `Confirmed` only when all mandatory services are `Confirmed`; otherwise `OnRequest`. Vouchers are issued only for confirmed services.
- Net cost and `Terms` (cancellation tiers, deadline) are copied at confirmation and never recomputed from a contract or price list later (`domains/travel/supplier-cancellation-penalties.md`).
- Every query filters `TenantId`; supplier portal users see only their own supplier's rows; another tenant's or supplier's row → `404 SUPPLIER_BOOKING_NOT_FOUND`. Supplier API credentials are encrypted per supplier, never logged.

### Standard — adds

- Options: a hold with `OptionUntil` from the supplier; a reminder job runs before it, and an option not converted by then gets a cancel request so the agency is not charged.
- Price re-check for API suppliers just before booking: a higher net than quoted → the job stops with status `PriceChanged`, and staff re-quote the customer; nothing booked at the new price silently.
- A supplier confirmation arriving after the customer cancelled triggers an immediate cancel request; the penalty, if any, follows the snapshot.
- Vouchers numbered per tenant and year with `NextNumber` (`backend/data/ids-and-numbers.md`), sent to the customer and, where needed, to the supplier.
- Supplier invoices are matched line by line to confirmed rows by `SupplierRef`; a difference in amount or a reference we never booked is flagged (`domains/accounting/accounts-payable.md`); prepayments are supplier advances (`domains/accounting/supplier-advances.md`).
- Reconfirmation task 72 hours before hotel and transfer services (settable); a supplier that cannot reconfirm escalates to staff.
- Margin per booking = selling total − Σ nets converted at the rate stored on each row (`domains/accounting/multi-currency.md`).

### Advanced — adds

- One job queue per supplier with its own concurrency and rate limit; `429` honoured with `Retry-After`.
- Supplier webhooks (status changes) are verified and deduplicated in `ProcessedWebhooks` (`security/incoming-webhook-verification.md`) and applied through the same guarded transitions.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bed bank call times out after 30 s | Row `Unknown`; the next attempt searches by our reference: found → `Confirmed` with its ref; not found → re-sent with the same reference |
| Supplier rejects (no rooms) | `Rejected`; customer booking `OnRequest`; staff offers an alternative service as a new row |
| Customer cancels while the hotel request is pending | Row moves to cancel-on-confirm; when the confirmation arrives a cancel request is sent at once; penalty from the snapshot only if past the free deadline |
| API returns net 2,450.00 USD where 2,300.00 was quoted | The rate check runs before `Book`: not booked, row `PriceChanged`; staff re-quote with both amounts |
| Staff marks a hotel `Confirmed` with no reference | `400 VALIDATION_FAILED { Field: "SupplierRef" }` |
| Supplier invoice line for a ref we never booked | Flagged unmatched; not paid until resolved |
| Supplier portal user of hotel A opens a booking of hotel B, or another tenant's row | `404 SUPPLIER_BOOKING_NOT_FOUND`; no customer data returned |
| Data at 100×: 5,000 supplier bookings a day across 300 suppliers | Per-supplier queues and rate limits; open work listed by `(TenantId, Status, ServiceFrom)`; no polling every row each minute |
| Twice / parallel: the send job runs twice for one row | The second sees `Status <> 'Requested'` (or the conditional update fails) and stops; the supplier also dedupes by our reference |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SupplierBookings = pgTable("SupplierBookings", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), TravelBookingId: uuid("TravelBookingId").notNull(),
  SupplierId: uuid("SupplierId").notNull(), Status: text("Status").notNull(), SupplierRef: text("SupplierRef"),
  NetMinor: bigint("NetMinor", { mode: "bigint" }).notNull(), NetCurrency: text("NetCurrency").notNull(), Terms: jsonb("Terms"), Version: integer("Version").notNull().default(0),
})

type TSupplierApi = { CheckRate: (Ref: string) => Promise<bigint>; Book: (Ref: string) => Promise<{ SupplierRef: string; NetMinor: bigint; Terms: unknown }>; FindByRef: (Ref: string) => Promise<{ SupplierRef: string; NetMinor: bigint; Terms: unknown } | null> }

async function Move(TenantId: string, Id: string, From: string[], Changes: Partial<typeof SupplierBookings.$inferInsert>) {
  const [Row] = await db.update(SupplierBookings).set({ ...Changes, Version: sql`${SupplierBookings.Version} + 1` })
    .where(and(eq(SupplierBookings.TenantId, TenantId), eq(SupplierBookings.Id, Id), inArray(SupplierBookings.Status, From))).returning({ Id: SupplierBookings.Id })
  return Boolean(Row)
}

export async function SendSupplierRequest(TenantId: string, Id: string, Api: TSupplierApi, Quoted: bigint) {
  const [Row] = await db.select({ Status: SupplierBookings.Status }).from(SupplierBookings).where(and(eq(SupplierBookings.TenantId, TenantId), eq(SupplierBookings.Id, Id)))
  if (!Row || !["Requested", "Unknown"].includes(Row.Status)) return
  const Existing = Row.Status === "Unknown" ? await Api.FindByRef(Id) : null
  let Result = Existing
  if (!Result) {
    const Net = await Api.CheckRate(Id)
    if (Net > Quoted) {
      await Move(TenantId, Id, ["Requested", "Unknown"], { Status: "PriceChanged" })
      return
    }
    try {
      Result = await Api.Book(Id)
    } catch (Err) {
      await Move(TenantId, Id, ["Requested"], { Status: "Unknown" })
      throw Err
    }
  }
  await Move(TenantId, Id, ["Requested", "Unknown"], { Status: "Confirmed", SupplierRef: Result.SupplierRef, NetMinor: Result.NetMinor, Terms: Result.Terms })
}
```

The job runs outside any transaction; each status write is its own guarded update, so a parallel run or a staff action changes the row only from the states it expects. `PriceChanged` means nothing was booked; staff re-quote the customer and move the row back to `Requested`. A thrown error lets the job framework retry with backoff, and the retry starts with `FindByRef`.

## Verify

- [ ] `[M]` Grep shows no supplier client call inside `db.transaction`.
- [ ] `[M]` A simulated timeout followed by a retry never produces two supplier bookings (fake supplier counts `Book` calls per reference).
- [ ] `[M]` A customer booking with one service `OnRequest` is not shown as `Confirmed` and has no voucher for that service.
- [ ] `[S]` An option reaching `OptionUntil` unconverted gets exactly one cancel request.
- [ ] `[S]` A supplier invoice with an unknown reference is flagged, not paid.
- [ ] `[A]` A supplier answering `429` slows only its own queue.

## Pitfalls

- **Retrying a timed-out booking blindly** → two rooms booked and paid → look up by our reference first.
- **Calling the supplier inside the order transaction** → long locks and bookings for orders that rolled back → outbox job after commit.
- **Customer told "confirmed" while services are on request** → no room on arrival → derived status from service rows.
- **Cost taken from today's contract at invoice time** → margins and supplier matching wrong → snapshot at confirmation.

## Related

`domains/travel/supplier-cancellation-penalties.md` · `domains/travel/tour-packages-departures.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/background-jobs.md` · `domains/accounting/accounts-payable.md` · `domains/accounting/supplier-advances.md` · `backend/reliability/sagas-compensation.md`
