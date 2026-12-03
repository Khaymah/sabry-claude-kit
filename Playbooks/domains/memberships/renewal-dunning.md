# Membership renewals and collections

- **Situation:** gym, club or academy renewals paid mostly in cash or InstaPay at reception (تجديد الاشتراك): WhatsApp reminders before expiry, a few grace days at the gate, renewing early or late and when the new period starts, a deposit now and the rest later (عربون), price increases, two receptionists renewing the same member, lapsed members who never came back.
- **Skip when:** renewals are charged automatically to a saved card or by a provider (`domains/billing/subscriptions.md`, `domains/billing/dunning.md`, `domains/payments-egypt/saved-cards-tokenization.md`).
- **Decision:** a renewal is a new `Memberships` row with `PreviousMembershipId` (unique) created `PendingPayment` at a price snapshotted when it is created; each payment is a `MembershipPayments` row unique per idempotency key that raises `PaidMinor` by a guarded relative update never above `PriceMinor`, and the payment that reaches `ActivationMinor` (default the full price) activates it and fixes its dates: continuous from the old `EndsOn` when paid within the lapse window, from the payment date after it. Reminders, grace and lapse days, partial-payment rules and codes are the owner's when stated and defaults otherwise; idempotent payments, the cash shift link and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Reception renews and takes cash; expiry list for the day |
| Standard | Reminders, grace at the gate, lapse window, deposits with a due date, payment links |
| Advanced | Price-lock offers, renewal commission per receptionist, win-back campaigns, many branches |

## Rules

### Minimum — always, never cut

- Unique index `Memberships (TenantId, PreviousMembershipId) WHERE "PreviousMembershipId" IS NOT NULL AND "Status" <> 'Cancelled'`; a second renewal of the same membership → `409 RENEWAL_EXISTS` with the existing id, so the client opens it instead of creating another.
- Each payment carries an `Idempotency-Key`; a repeat with the same membership and amount returns the first result, a different one → `409 IDEMPOTENCY_KEY_REUSED` (`backend/reliability/idempotency.md`).
- `UPDATE … SET "PaidMinor" = "PaidMinor" + $amt WHERE … "PaidMinor" + $amt <= "PriceMinor" RETURNING`; no row → `409 PAYMENT_EXCEEDS_BALANCE`, and the payment row rolls back with it. Never compute the new total in JS.
- A cash payment posts to the open shift of the receptionist's drawer through `PostCash` in the same transaction (`domains/restaurants/cash-drawer-shifts.md`); the drawer comes from the session, never the body; no open shift → `409 NO_OPEN_SHIFT`.
- The payment time is the server's; staff cannot backdate a payment. Amount: positive integer piasters, at most the remaining balance, validated at the edge.
- Every lookup and update filters by `TenantId`; another tenant's membership → `404 MEMBERSHIP_NOT_FOUND`.

### Standard — adds

- Dates are fixed when the renewal activates: paid on or before old `EndsOn` + lapse days (default 7) → `StartsOn` = old `EndsOn` + 1 (the grace days the member used are paid for); later → `StartsOn` = payment date. `EndsOn` comes from the period rule of `domains/memberships/plans-freezes.md` on the new start, never from a day count.
- Gate grace after expiry (default 0, often 3 days) admits with a warning (`domains/memberships/access-check-in.md`); grace never extends the paid period.
- Reminders at −7, −3, 0 and +3 days of `EndsOn` (local dates) by WhatsApp template, each claimed once per `(MembershipId, Step)` and skipped when a paid renewal exists (`backend/workflows/reminders-escalations.md`, `domains/messaging/whatsapp.md`).
- Deposit: when the owner allows it, a renewal becomes active at `ActivationMinor` (default the full price) with `BalanceDueOn`; after that date the gate denies `UNPAID_BALANCE` until paid.
- Price snapshot: a renewal created before a price increase keeps the old price only if fully paid within the owner's window (default 7 days); otherwise it is repriced, with an audit row.
- Payment links and gateway callbacks call the same payment function with the provider's transaction id as the key (`domains/payments-egypt/payment-links.md`); a cash payment and a late callback both paying in full → the second gets `PAYMENT_EXCEEDS_BALANCE` and is refunded through the gateway.
- Discounts above the receptionist's limit wait for a manager approval before the price is fixed (`backend/workflows/approvals.md`).

### Advanced — adds

- Renewal commission per receptionist or sales rep is attributed by `SoldBy` on the renewal and paid as an incentive (`domains/hr/bonuses-commissions.md`).
- Lapsed-member list (expired over 30 days, no renewal) feeds win-back campaigns with opt-out (`domains/crm/email-campaigns.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Renewal paid 5 days before `EndsOn` 2026-03-31 | New period starts 2026-04-01; queued, the gate keeps using the current one until then |
| Paid on 2026-04-03 (lapse window 7 days) | Starts 2026-04-01, continuous; the 3 days in grace are inside the paid period |
| Paid on 2026-04-20 | Starts 2026-04-20; the gap 1–19 April is not charged |
| Receptionist double-clicks "pay 1,200 EGP cash" | One payment row (same key), one cash movement, `PaidMinor` raised once |
| Two receptionists start a renewal for the same member | Second gets `409 RENEWAL_EXISTS` with the first renewal's id |
| Deposit 500 of 1,500 EGP, owner allows activation at 500 with balance due in 14 days | Active, gate admits until `BalanceDueOn`, then `UNPAID_BALANCE` |
| Cash taken with no open shift | `409 NO_OPEN_SHIFT`; nothing recorded |
| Gateway callback arrives after the renewal was paid in cash | `409 PAYMENT_EXCEEDS_BALANCE` inside; the callback handler records the overpayment and starts a gateway refund |
| Amount `0`, `-100`, `"1,200.555"` or another tenant's membership id | `400 VALIDATION_FAILED` for the amounts; `404 MEMBERSHIP_NOT_FOUND` for the foreign id |
| Data at 100×: 300k members, morning list of today's expiries and reminders | Index `Memberships (TenantId, EndsOn) WHERE "Status" = 'Active'`; the reminder job claims steps in batches of 500 |
| Twice / parallel: cash and InstaPay confirmation for the last 700 EGP at the same moment | The guarded update passes once; the other rolls back with `PAYMENT_EXCEEDS_BALANCE` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const AddDays = (Day: string, N: number) => new Date(Date.parse(`${Day}T00:00:00Z`) + N * 86_400_000).toISOString().slice(0, 10)

export const RenewalStart = (PrevEndsOn: string, PaidOn: string, LapseDays: number) =>
  PaidOn <= AddDays(PrevEndsOn, LapseDays) ? AddDays(PrevEndsOn, 1) : PaidOn

export async function ApplyMembershipPayment(TenantId: string, MembershipId: string, P: { AmountMinor: bigint; Method: "Cash" | "Card" | "InstaPay" | "Gateway"; Key: string; DrawerId: string | null; UserId: string }, Today: string, LapseDays: number) {
  if (P.AmountMinor <= 0n || P.AmountMinor > 100_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "out_of_range" }])
  if (P.Method === "Cash" && !P.DrawerId) throw new AppError("NO_OPEN_SHIFT", 409)
  return db.transaction(async (Tx) => {
    const [Pay] = await Tx.insert(MembershipPayments).values({ TenantId, MembershipId, AmountMinor: P.AmountMinor, Method: P.Method, ReceivedBy: P.UserId, IdempotencyKey: P.Key })
      .onConflictDoNothing().returning({ Id: MembershipPayments.Id })
    if (!Pay) {
      const [Old] = await Tx.select({ MembershipId: MembershipPayments.MembershipId, AmountMinor: MembershipPayments.AmountMinor }).from(MembershipPayments)
        .where(and(eq(MembershipPayments.TenantId, TenantId), eq(MembershipPayments.IdempotencyKey, P.Key)))
      if (Old.MembershipId !== MembershipId || Old.AmountMinor !== P.AmountMinor) throw new AppError("IDEMPOTENCY_KEY_REUSED", 409)
      return { Repeated: true }
    }
    const [M] = await Tx.update(Memberships).set({
      PaidMinor: sql`${Memberships.PaidMinor} + ${P.AmountMinor}::bigint`,
      Status: sql`CASE WHEN ${Memberships.PaidMinor} + ${P.AmountMinor}::bigint >= ${Memberships.ActivationMinor} THEN 'Active' ELSE ${Memberships.Status} END`,
      Version: sql`${Memberships.Version} + 1`,
    }).where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, MembershipId), inArray(Memberships.Status, ["PendingPayment", "Active"]),
      sql`${Memberships.PaidMinor} + ${P.AmountMinor}::bigint <= ${Memberships.PriceMinor}`))
      .returning()
    if (!M) throw new AppError("PAYMENT_EXCEEDS_BALANCE", 409)
    if (P.Method === "Cash") await PostCash(Tx, TenantId, P.DrawerId!, "Sale", P.AmountMinor, { Type: "MembershipPayment", Id: Pay.Id }, P.UserId)
    const JustActivated = M.Status === "Active" && M.PaidMinor - P.AmountMinor < M.ActivationMinor
    if (JustActivated && M.PreviousMembershipId) {
      const [Prev] = await Tx.select({ EndsOn: Memberships.EndsOn }).from(Memberships)
        .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, M.PreviousMembershipId)))
      const Start = RenewalStart(Prev.EndsOn, Today, LapseDays)
      if (Start !== M.StartsOn) await Tx.update(Memberships)
        .set({ StartsOn: Start, EndsOn: sql`(${Start}::date + make_interval(months => ${Memberships.PeriodMonths}, days => ${Memberships.PeriodDays}))::date - 1` })
        .where(and(eq(Memberships.TenantId, TenantId), eq(Memberships.Id, M.Id)))
    }
    return { Repeated: false, Membership: M }
  })
}
```

The membership row is locked by the guarded update, so setting its dates in the next statement cannot race. `PostCash` (`domains/restaurants/cash-drawer-shifts.md`) locks the drawer's open shift and writes the `CashMovements` row keyed by the payment; its `NO_OPEN_SHIFT` rolls the payment back. `DrawerId` is the receptionist's station from the session. `AddDays` works on calendar dates in UTC on purpose: no zone, no DST. Typechecked against drizzle-orm 0.45 (`tsc --strict`). Run against PostgreSQL 16: a cash and an InstaPay payment racing for the same balance gave one success and one `PAYMENT_EXCEEDS_BALANCE`; a replayed key returned `Repeated`; a 1-month renewal paid 19 days after expiry (2026-04-20) ran to 2026-05-19.

Other stacks: the same guarded `UPDATE` with the affected-row count; the idempotency key is a unique index in any database.

## Verify

- [ ] `[M]` The same payment key sent 5 times raises `PaidMinor` once.
- [ ] `[M]` Two parallel payments that together exceed the balance: one succeeds, one `409`, no payment row for the loser.
- [ ] `[S]` Paid on day 3 after expiry starts the day after `EndsOn`; on day 20 starts on the payment date.
- [ ] `[S]` Reminder job run twice sends each step once and none after renewal.
- [ ] `[A]` Renewal commission is attributed once per renewal to `SoldBy`.

## Pitfalls

- **Renewal by extending `EndsOn` of the old row** → no history of what was paid when, and freezes double-count → a new membership row.
- **Status set to `Active` when the first payment arrives** → members train for months on a deposit → activation threshold in the same guarded update.
- **Cash recorded without a shift** → drawer over/short with no explanation → payment and cash movement in one transaction.
- **Start date always "today"** → members who renew late lose nothing and early renewers lose days → one stated rule with a lapse window.

## Related

`domains/memberships/plans-freezes.md` · `domains/memberships/access-check-in.md` · `domains/billing/dunning.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/payments-egypt/payment-links.md` · `backend/reliability/idempotency.md`
