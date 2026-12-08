# Supplier cancellation deadlines and penalties

- **Situation:** hotels, cruises, airlines and transport suppliers charge if a booking is cancelled late (غرامة الالغاء): "free until 7 days before arrival at 18:00 hotel time", 50% then 100%, first night, non-refundable rates, no-show, options that must be cancelled before their deadline, the customer's own cancellation policy, a supplier invoicing a penalty we think is wrong, "we missed the free cancellation deadline".
- **Skip when:** the agency never pays penalties because every booking is prepaid non-refundable and the customer bears it. The customer-side policy mechanics: `domains/booking/cancellations.md`.
- **Decision:** each confirmed supplier service stores the supplier's cancellation tiers as a snapshot with every tier's deadline converted once to a UTC instant from the supplier's local date, time and zone, plus the earliest penalty-free deadline as an indexed `FreeUntil`; a cancellation computes the supplier penalty from the snapshot at the time our cancel request is sent and the customer's charge from the customer's own snapshot, separately; a monitor lists services nearing `FreeUntil` and cancels unpaid options before it by a claimed job. Tier formats, buffers and codes the owner uses win; snapshots, DST-correct deadlines and computing at the request time are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few hotels, one free-until date per booking, staff cancel by hand |
| Standard | Tiered penalties, options, deadline monitor, customer vs supplier policy, penalty invoice matching |
| Advanced | Thousands of open services, suppliers in several zones, automatic cancel of unpaid options by API |

## Rules

### Minimum — always, never cut

- `Terms` on `SupplierBookings` (`domains/travel/supplier-bookings.md`) holds tiers `{ DeadlineLocal, Zone, Kind: Percent|Nights|Fixed, Value }`, a `NoShow` tier and a `NonRefundable` flag, copied from the supplier's confirmation; `FreeUntil timestamptz` (null when non-refundable) is computed at confirmation.
- Convert local deadlines with the zone's rules (`'2026-04-24 18:00'::timestamp AT TIME ZONE 'Africa/Cairo'`), never a fixed `+02:00`: Egypt observes DST (`backend/data/time-zones.md`).
- "Free until 18:00" means a cancel sent before 18:00:00 local is free; the boundary lives in one function with a test.
- Penalty = the tier whose deadline has passed at the sent time: `Percent` of the service net, `Nights` = sum of the first N nights' snapshot nets, `Fixed` in the supplier currency; integers, half-up (`backend/data/money.md`). Non-refundable = 100% at any time.
- The customer's charge comes from the customer's own policy snapshot, never copied from the supplier's; the difference is reported as the agency's gain or cost.
- We store our sent time and the supplier's cancellation reference and time; a cancellation without a supplier reference stays `CancelRequested`, not `Cancelled`.
- Every query filters `TenantId`; another tenant's service → `404 SUPPLIER_BOOKING_NOT_FOUND`.

### Standard — adds

- Deadline monitor every 15 minutes: services `Confirmed` with `FreeUntil` in the next 48 hours whose customer has not paid (or option not converted) appear on a staff list; at `FreeUntil − Buffer` (default 2 hours) a job claims each one with a conditional status update and sends the cancel after commit; a supplier API failure alerts a human before the deadline.
- At booking, a customer policy more generous than the supplier's (customer free until 3 days, supplier until 7) is flagged as agency risk and needs the sales permission.
- Partial cancellation (one room of three, shorter stay) applies the tier to the cancelled part only, as the supplier's terms state ("first night of each cancelled room").
- Supplier-initiated cancellation or force majeure records the reason; no penalty, full refund to the customer through `domains/billing/refunds.md`.
- Penalty invoices from suppliers are matched to the computed penalty; a difference is flagged for dispute with the evidence (our sent time, the supplier reference) (`domains/accounting/accounts-payable.md`).
- Customer-facing deadlines are shown in the customer's zone and set earlier than the supplier's by the buffer.

### Advanced — adds

- Suppliers in other zones (Dubai, Istanbul, Makkah) keep their own `Zone` in each tier; the monitor works on UTC instants only.
- Rebooking at a cheaper rate before the free deadline is a new supplier booking confirmed first, then the old one cancelled; never cancel first.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arrival 1 May 2026, "free until 7 days before at 18:00 Cairo time" | Deadline 24 Apr 2026 18:00 EEST = 15:00 UTC (Egypt's DST starts that day); a fixed `+02:00` would wrongly give 16:00 UTC |
| Cancel sent at 17:59:59 local vs 18:00:00 | First is free; second falls in the next tier; pinned by a test |
| Tier "first night" on a stay whose nights have different nets | Penalty = the snapshot net of the first night only |
| Non-refundable rate cancelled 30 days ahead | 100% penalty; customer charge from the customer's policy, which the booking flow already required to be non-refundable too, or flagged as agency risk |
| Customer free until 10 days, supplier free until 7; customer cancels 8 days before | Customer pays their late fee; supplier penalty 0; the difference is recorded as agency gain |
| Unpaid option reaches `FreeUntil − 2h`, supplier API down | Job claims it, the call fails, a human is alerted with the deadline; the row stays `CancelRequested` until a reference arrives |
| Supplier invoices 100% where our computed penalty is 50% | Flagged for dispute with our sent time and the supplier's reference; not paid automatically |
| Staff opens another tenant's service, or posts a tier with `Value: 250` percent | `404 SUPPLIER_BOOKING_NOT_FOUND`; `400 VALIDATION_FAILED` (percent 0–100, nights 1–30, fixed within the money limit) |
| Data at 100×: 50,000 open services | Partial index `("FreeUntil") WHERE "Status" = 'Confirmed'`; the monitor reads only the next 48 hours, in pages |
| Twice / parallel: the auto-cancel job and a staff cancel at the same moment | Both use `UPDATE … WHERE "Status" = 'Confirmed'`; one wins and sends one cancel request; the other sees `CancelRequested` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTier = { DeadlineAt: Date; Kind: "Percent" | "Nights" | "Fixed"; Value: bigint }

export async function ToUtc(Tx: TTx, LocalDateTime: string, Zone: string) {
  const [Row] = await Tx.execute<{ At: string }>(sql`SELECT to_char((${LocalDateTime}::timestamp AT TIME ZONE ${Zone}::text) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "At"`)
  return new Date(Row.At)
}

export function SupplierPenalty(Tiers: TTier[], NonRefundable: boolean, SentAt: Date, NetMinor: bigint, NightNets: bigint[]) {
  if (NonRefundable) return NetMinor
  const Passed = Tiers.filter((T) => SentAt.getTime() >= T.DeadlineAt.getTime()).sort((A, B) => B.DeadlineAt.getTime() - A.DeadlineAt.getTime())[0]
  if (!Passed) return 0n
  if (Passed.Kind === "Percent") return (NetMinor * Passed.Value + 50n) / 100n
  if (Passed.Kind === "Nights") return NightNets.slice(0, Number(Passed.Value)).reduce((S, N) => S + N, 0n)
  return Passed.Value
}

export async function ClaimForAutoCancel(TenantId: string, Id: string, Now: Date) {
  const [Row] = await db.update(SupplierBookings).set({ Status: "CancelRequested" })
    .where(and(eq(SupplierBookings.TenantId, TenantId), eq(SupplierBookings.Id, Id), eq(SupplierBookings.Status, "Confirmed"), gt(SupplierBookings.FreeUntil, Now)))
    .returning({ Id: SupplierBookings.Id })
  return Boolean(Row)
}
```

`ToUtc` formats the instant in UTC itself, so it does not depend on the session's `TimeZone`; verified on PostgreSQL 16: `2026-04-24 18:00` in `Africa/Cairo` gives `2026-04-24T15:00:00Z` and `2026-12-01 18:00` gives `16:00:00Z`. Validate `Zone` against `Intl.supportedValuesOf("timeZone")` at the edge. The `Tx.execute` row shape here is postgres-js; node-postgres returns `{ rows }`. A tier's deadline is the moment the tier starts, so the latest passed deadline wins; `Percent` values are whole percents (0–100). `ClaimForAutoCancel` refuses after `FreeUntil`, so a late job never cancels into a penalty without a person deciding.

## Verify

- [ ] `[M]` The DST case above stores 15:00 UTC; a test with a winter date stores 16:00 UTC for 18:00 local.
- [ ] `[M]` Penalty at 17:59:59 is 0 and at 18:00:00 is the next tier, with exact integer amounts.
- [ ] `[M]` Changing a supplier's published policy leaves stored `Terms` unchanged.
- [ ] `[S]` An unpaid option is auto-cancelled once, before `FreeUntil`, even with two monitor workers running.
- [ ] `[S]` A supplier penalty invoice that differs from the computed amount is flagged and not paid.
- [ ] `[A]` A Dubai hotel's 18:00 deadline converts with `Asia/Dubai`, not Cairo.

## Pitfalls

- **Deadline stored as a local string or with a fixed offset** → cancellations sent an hour late in summer → UTC instant from the zone's rules.
- **Customer charged by the supplier's tiers** → the agency's own policy ignored and margins wrong → two snapshots.
- **Penalty computed when the supplier invoice arrives** → disputes without evidence → compute at sent time and store it.

## Related

`domains/travel/supplier-bookings.md` · `domains/booking/cancellations.md` · `backend/data/time-zones.md` · `backend/data/money.md` · `domains/accounting/accounts-payable.md` · `backend/workflows/scheduled-jobs.md` · `domains/billing/refunds.md`
