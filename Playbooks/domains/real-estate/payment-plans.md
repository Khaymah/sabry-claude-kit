# Real-estate payment plans

- **Situation:** selling an off-plan unit on a plan: down payment (مقدم), quarterly or monthly installments over 5–10 years, a delivery installment, maintenance deposit (وديعة الصيانة), post-dated cheques (شيكات), rescheduling (اعادة جدولة), late penalties (غرامة تاخير).
- **Skip when:** a consumer splits a purchase into a few monthly installments with no unit behind it: `domains/fintech/installments.md` alone covers it. Payment allocation, fee idempotency and early payoff live there; this file adds only the real-estate specifics.
- **Decision:** a plan is generated once at contract signing from a versioned plan template (down payment %, years, frequency, typed delivery and maintenance installments) into fixed `Installments` rows that sum exactly to the contracted price; an installment is paid only by cleared money, a reschedule closes unpaid rows and writes new ones, and penalties are separate rows from a daily job. Percentages, frequencies, grace days and penalty rates the owner or contract states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One project, schedule printed and collected manually |
| Standard | Several plan templates, cheques or online payments, late penalties, rescheduling |
| Advanced | Thousands of contracts, bank cheque files, interest-bearing plans, mortgage-financed portions |

## Rules

### Minimum — always, never cut

- `PlanTemplates (TenantId, ProjectId, Name, DownPaymentBps, Years, Frequency, DeliveryBps, MaintenanceBps, Version, EffectiveFrom, RetiredAt null)`, unique `(TenantId, ProjectId, Name, Version)`; the current template of a name is its highest `Version` with `EffectiveFrom <= now()`; retiring a name sets `RetiredAt` on all its versions in one `UPDATE`, which withdraws it from new sales (`domains/real-estate/lead-unit-matching.md` reads `RetiredAt IS NULL`); a contract stores the template id **and** a JSON snapshot of the values used. Editing a template never changes a signed plan.
- Generate the schedule in the contract's signing transaction: `Installments (PlanId, Number, Kind, DueDate date, AmountMinor, PaidMinor, Status)`, `Kind` in `DownPayment`, `Regular`, `Delivery`, `Maintenance`, unique `(TenantId, PlanId, Number)`.
- `SUM(AmountMinor)` of non-maintenance rows equals the contracted price exactly; the rounding remainder goes on the row the owner named, else the last regular installment (`backend/data/money.md`).
- The maintenance deposit is its own installment and its own ledger account: it is never counted toward the unit price, commissions or refunds of the price.
- Quarterly dates are anchored to the contract date (`Start + 3 × N` months, clamped to the month's last day), never chained from the previous due date (`domains/fintech/installments.md`).
- All amounts `bigint` piasters; plan math in basis points with integers only. A template is validated on save: `Years` 1–30, each bps 0–10,000, `DownPaymentBps + DeliveryBps < 10000`; anything else is `400 VALIDATION_FAILED` with `Details`.
- `Installments` and `Cheques` carry `TenantId`; every read and update filters by it, and a buyer reads only plans of contracts he is a party to.

### Standard — adds

- Cheques are rows `Cheques (TenantId, PlanId, InstallmentId, Number, Bank, DueDate, AmountMinor, Status)` with `Received → Deposited → Cleared | Bounced | Returned`, `Received → Replaced`, and `Cleared → Bounced` for a late bounce. Only `Cleared` creates a `Payment` and its allocation; `Received` changes nothing on the installment. When the project also runs `domains/accounting/cheques-post-dated.md`, this is the same register, not a second table: `Cheques` here is `ChequesReceived` there with `Received` = `InHand`, `Number` = `ChequeNo`, `DueDate` = `MaturityDate` (plus the plan's `PlanId` and `InstallmentId`).
- A bounced cheque after it cleared is reversed by a reversing payment row (`Kind = 'Bounce'`, its own id, negative allocation rows against the same installments) in one transaction, so the unique `(TenantId, PaymentId, InstallmentId)` of `domains/fintech/installments.md` still holds; re-opens the installment and records a bounce fee row; the cheque row is never deleted.
- Late penalty: a daily job (Africa/Cairo day) writes `PenaltyAccruals (InstallmentId, ForDate, AmountMinor)` with unique `(TenantId, InstallmentId, ForDate)`, as one `INSERT … SELECT … ON CONFLICT DO NOTHING` per batch of open overdue rows, never a query per installment; rate in bps per day or month on the unpaid part after the grace days, capped by the contract's limit. This daily accrual replaces the one-off late fee of `domains/fintech/installments.md` for these contracts; the rate, base and cap are contract terms to confirm with the owner's lawyer, never a default in code. Waivers are rows with an approver, never a deleted accrual.
- Reschedule: requires an approval, locks the plan, closes every unpaid and not-in-clearing installment as `Rescheduled`, writes the new rows with `RescheduleId`, and keeps paid rows and their allocations untouched; new rows sum to the old unpaid total plus any fee the approval states.
- A delivery installment can be due "at handover" with `DueDate` null until the handover date is set; it is excluded from overdue scans while null.
- Statements and the customer portal read the schedule and allocations; nothing recomputes past amounts.

### Advanced — adds

- Bank cheque-clearing files are imported (`backend/files/import-export.md`) and matched by cheque number + amount; unmatched lines go to a review queue (`domains/fintech/reconciliation.md`).
- Interest-bearing or mortgage-split plans keep the financed portion as a separate plan owned by the bank, with its own status.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 10,000,000.00 EGP, 10% down, 8 years quarterly | Down 1,000,000.00; 32 rows of 281,250.00; sum equals the price to the piaster |
| Contract signed Nov 30, quarterly | Feb 28/29, May 30, Aug 30, Nov 30: anchored to day 30, clamped |
| Cheque received for installment 5 | Installment stays unpaid until `Cleared`; overdue and penalties keep running |
| Cheque bounces 3 days after clearing | Allocation reversed, installment re-opened, bounce fee row, customer notified; no balance silently negative |
| Reschedule requested while installment 7's cheque is `Deposited` | `409 CHEQUE_IN_CLEARING` until it clears or is returned |
| Template changed from 10% to 5% down after 200 contracts | Existing plans unchanged; only new contracts use version 2 |
| Penalty job runs twice for the same day | Unique `(TenantId, InstallmentId, ForDate)`: one accrual |
| Payment on the due date at 23:30 Cairo time | On time: compared by Cairo date, not UTC |
| Old plans created before penalties existed | Penalty rule has an `EffectiveFrom`; no retroactive accruals |
| Data at 100×: 20,000 contracts × 40 installments (800k rows) | Overdue scan uses partial index `("TenantId", "DueDate") WHERE "Status" NOT IN ('Paid', 'Rescheduled', 'Cancelled')`, so closed and rescheduled rows never accrue penalties; job pages by id |
| Buyer opens another buyer's plan id in the portal | Tenant and party filter find nothing: `404` |
| Twice / parallel: two managers approve the same reschedule | Plan `Version` guard: the first wins, the second gets `409 EDIT_CONFLICT`; one set of new rows |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function BuildRealEstateSchedule(Price: bigint, T: TPlanSnapshot, Signed: { Y: number; M: number; D: number }) {
  if (!Number.isInteger(T.Years) || T.Years < 1 || T.Years > 30 || T.DownPaymentBps + T.DeliveryBps >= 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Template", Code: "invalid_value" }])
  const Down = (Price * BigInt(T.DownPaymentBps)) / 10_000n
  const Delivery = (Price * BigInt(T.DeliveryBps)) / 10_000n
  const Count = T.Years * (T.Frequency === "Quarterly" ? 4 : 12)
  const Step = T.Frequency === "Quarterly" ? 3 : 1
  const Rest = Price - Down - Delivery
  const Base = Rest / BigInt(Count)
  const Rows = [{ Number: 1, Kind: "DownPayment", DueDate: ToDate(Signed.Y, Signed.M, Signed.D), AmountMinor: Down }]
  for (let I = 1; I <= Count; I++) {
    Rows.push({ Number: I + 1, Kind: "Regular", DueDate: AddMonthsClamped(Signed, I * Step), AmountMinor: I === Count ? Rest - Base * BigInt(Count - 1) : Base })
  }
  if (Delivery > 0n) Rows.push({ Number: Count + 2, Kind: "Delivery", DueDate: null, AmountMinor: Delivery })
  return Rows
}

export async function ClearCheque(TenantId: string, ChequeId: string) {
  return db.transaction(async (Tx) => {
    const [Cheque] = await Tx.update(Cheques).set({ Status: "Cleared", ClearedAt: sql`now()` })
      .where(and(eq(Cheques.TenantId, TenantId), eq(Cheques.Id, ChequeId), eq(Cheques.Status, "Deposited")))
      .returning()
    if (!Cheque) throw new AppError("CHEQUE_NOT_DEPOSITED", 409)
    await ApplyPaymentToPlan(Tx, TenantId, Cheque.PlanId, `cheque:${Cheque.Id}`, Cheque.AmountMinor)
  })
}
```

`ApplyPaymentToPlan` is the oldest-first allocation from `domains/fintech/installments.md`, keyed by the payment reference so a replay applies once.

## Verify

- [ ] `[M]` Schedules for 5, 7, 8 and 10 years, quarterly and monthly, sum exactly to the price.
- [ ] `[M]` The maintenance installment never appears in price-paid totals.
- [ ] `[S]` A `Received` cheque leaves the installment unpaid; `Cleared` pays it; `Bounced` after clearing re-opens it.
- [ ] `[S]` Rescheduling leaves paid rows and allocations byte-identical.
- [ ] `[A]` A bank clearing file imported twice clears each cheque once.

## Pitfalls

- **Marking an installment paid on cheque receipt** → bounced cheques leave units "fully paid" → pay only on clearing.
- **Maintenance deposit inside the price** → commission and refunds computed on it → separate kind and account.
- **Editing due dates in place to reschedule** → history and penalties lost → close and regenerate.
- **Penalty added to `AmountMinor`** → principal and penalties mixed in statements → separate accrual rows.

## Related

`domains/fintech/installments.md` · `backend/data/money.md` · `domains/real-estate/contracts.md` · `domains/real-estate/units-inventory.md` · `domains/fintech/reconciliation.md` · `backend/reliability/background-jobs.md`
