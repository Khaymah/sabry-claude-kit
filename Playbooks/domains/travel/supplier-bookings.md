# Supplier bookings for travel services

- **Situation:** a travel agency books the services behind a customer's trip with suppliers (حجوزات الموردين): hotel rooms, transfers, flights, Nile cruises, guides, entry tickets; by API (bed banks, airline consolidators) or by phone, email and WhatsApp with Egyptian hotels and transport companies; "on request" vs confirmed, supplier confirmation numbers, vouchers, the supplier API timed out, the supplier confirmed after the customer cancelled, matching the supplier's invoice.
- **Skip when:** the agency only resells packaged departures whose services are pre-contracted (`domains/travel/tour-packages-departures.md`, `domains/travel/allotments-pricing.md`) and books nothing per customer.
- **Decision:** each service in a customer's travel booking is a `SupplierBookings` row with its own guarded status (`Requested → Sending → Confirmed | Rejected | Unknown | PriceChanged`, `Confirmed → CancelRequested → Cancelled`, a customer cancel of a sent or unknown row goes to `CancelRequested` and a cancel job that looks the booking up first), the supplier's reference, the net cost in the supplier's currency and the cancellation terms snapshotted when confirmed; every supplier call is made after commit by a job that first claims the row with a conditional `UPDATE` and sends our row id as the idempotency reference, a timeout sets `Unknown` and the job looks the booking up at the supplier before any retry; the customer's booking is `Confirmed` only when every required service is. Status names, voucher numbering and codes the owner or project already uses win; no supplier call inside a transaction and no retry without lookup are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Services booked by phone or email and recorded by staff |
| Standard | Supplier APIs, options with expiry, vouchers, supplier invoice matching, margins |
| Advanced | Bed banks and consolidators at volume, price re-check before booking, many currencies |

## Rules

### Minimum — always, never cut

- `SupplierBookings (TenantId, TravelBookingId, SupplierId, ServiceType, ServiceFrom, ServiceTo, Status, SupplierRef, ConfirmedBy, NetMinor, NetCurrency, Terms, FreeUntil, OptionUntil, Attempts, LeaseUntil, Version)`; amounts in the supplier currency's minor units (`backend/data/money.md`).
- Every status change is a guarded `UPDATE … WHERE "Status" = $from`; `Confirmed` needs a `SupplierRef` (and for manual confirmations the supplier person's name and channel) → else `400 VALIDATION_FAILED`.
- No supplier API call inside a database transaction: the request is an outbox job enqueued with the row (`backend/reliability/background-jobs.md`); the job claims the row (`Requested|Unknown → Sending`, or a `Sending` row whose lease expired) with one conditional `UPDATE` and does nothing when the claim returns no row.
- Our row id is the client reference / idempotency key sent to the supplier. On timeout the row becomes `Unknown`; the next attempt first searches the supplier by that reference and only re-sends when the supplier has no record (`backend/reliability/outbound-calls.md`).
- The customer booking is `Confirmed` only when all mandatory services are `Confirmed`; otherwise `OnRequest`. Vouchers are issued only for confirmed services.
- Net cost and `Terms` (cancellation tiers, deadline) are copied at confirmation and never recomputed from a contract or price list later (`domains/travel/supplier-cancellation-penalties.md`).
- Every query filters `TenantId`; supplier portal users see only their own supplier's rows; another tenant's or supplier's row → `404 SUPPLIER_BOOKING_NOT_FOUND`. Supplier API credentials are encrypted per supplier, never logged.

### Standard — adds

- Options: a hold with `OptionUntil` from the supplier; a reminder job runs before it, and an option not converted by then gets a cancel request so the agency is not charged.
- Price re-check for API suppliers just before booking: a higher net than quoted → the job stops with status `PriceChanged`, and staff re-quote the customer; nothing booked at the new price silently.
- A supplier confirmation arriving after the customer cancelled (row already `CancelRequested`) is cancelled by the cancel job; the penalty, if any, follows the snapshot.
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
| Customer cancels while the hotel request is pending | A `Requested` row not yet sent is `Cancelled` directly; a `Sending`/`Unknown` row moves to `CancelRequested` and the cancel job, after the send lease, finds it by our reference and cancels it (not found → `Cancelled`); penalty from the snapshot only if past the free deadline |
| API returns net 2,450.00 USD where 2,300.00 was quoted | The rate check runs before `Book`: not booked, row `PriceChanged`; staff re-quote with both amounts |
| Staff marks a hotel `Confirmed` with no reference | `400 VALIDATION_FAILED { Field: "SupplierRef" }` |
| Supplier invoice line for a ref we never booked | Flagged unmatched; not paid until resolved |
| Supplier portal user of hotel A opens a booking of hotel B, or another tenant's row | `404 SUPPLIER_BOOKING_NOT_FOUND`; no customer data returned |
| Data at 100×: 5,000 supplier bookings a day across 300 suppliers | Per-supplier queues and rate limits; open work listed by `(TenantId, Status, ServiceFrom)`; no polling every row each minute |
| Twice / parallel: the send job runs twice for one row | The claim `UPDATE` lets one in; the other gets no row and returns without calling the supplier; the supplier also dedupes by our reference |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SupplierBookings = pgTable("SupplierBookings", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), TravelBookingId: uuid("TravelBookingId").notNull(),
  SupplierId: uuid("SupplierId").notNull(), Status: text("Status").notNull(), SupplierRef: text("SupplierRef"), Attempts: integer("Attempts").notNull().default(0),
  LeaseUntil: timestamp("LeaseUntil", { withTimezone: true }), FreeUntil: timestamp("FreeUntil", { withTimezone: true }),
  NetMinor: bigint("NetMinor", { mode: "bigint" }).notNull(), NetCurrency: text("NetCurrency").notNull(), Terms: jsonb("Terms"), Version: integer("Version").notNull().default(0),
})

type TBooked = { SupplierRef: string; NetMinor: bigint; Terms: unknown }
type TSupplierApi = { CheckRate: (Ref: string) => Promise<bigint>; Book: (Ref: string) => Promise<TBooked>; FindByRef: (Ref: string) => Promise<TBooked | null> }

export async function SendSupplierRequest(TenantId: string, Id: string, Api: TSupplierApi, Quoted: bigint) {
  const S = SupplierBookings
  const Mine = and(eq(S.TenantId, TenantId), eq(S.Id, Id))
  const [Claim] = await db.update(S).set({ Status: "Sending", Attempts: sql`${S.Attempts} + 1`, LeaseUntil: sql`now() + interval '2 minutes'`, Version: sql`${S.Version} + 1` })
    .where(and(Mine, or(inArray(S.Status, ["Requested", "Unknown"]), and(eq(S.Status, "Sending"), lt(S.LeaseUntil, sql`now()`)))))
    .returning({ Attempts: S.Attempts })
  if (!Claim) return
  let Result = Claim.Attempts > 1 ? await Api.FindByRef(Id) : null
  if (!Result) {
    if ((await Api.CheckRate(Id)) > Quoted) {
      await db.update(S).set({ Status: "PriceChanged" }).where(and(Mine, eq(S.Status, "Sending")))
      return
    }
    try {
      Result = await Api.Book(Id)
    } catch (Err) {
      await db.update(S).set({ Status: "Unknown" }).where(and(Mine, eq(S.Status, "Sending")))
      throw Err
    }
  }
  await db.update(S).set({ Status: "Confirmed", SupplierRef: Result.SupplierRef, NetMinor: Result.NetMinor, Terms: Result.Terms, Version: sql`${S.Version} + 1` })
    .where(and(Mine, eq(S.Status, "Sending")))
}
```

The claim is one conditional `UPDATE`: a parallel run gets no row and returns without calling the supplier, and a run that crashed mid-call is taken over once its 2-minute lease expires. `Attempts > 1` means an earlier attempt may have reached the supplier, so the lookup by our reference comes first. A customer cancel moves a never-sent `Requested` row to `Cancelled`, and a `Sending`, `Unknown` or `Confirmed` row to `CancelRequested` with a `SupplierCancel` job (`EnqueueMany` with `DedupeKey` `supplier-cancel:<Id>`, delayed past the lease when the row was `Sending`); that job looks the booking up by our reference, cancels it if the supplier has it, else marks it `Cancelled`. The send job's last write only moves `Sending`, so it never overwrites a cancel. `PriceChanged` means nothing was booked; staff re-quote and move the row back to `Requested`. A thrown error lets the job framework retry with backoff.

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
