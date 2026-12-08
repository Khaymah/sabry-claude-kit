# Personal training packages and sessions

- **Situation:** personal training (برايفت / PT) packages of 8, 12 or 24 sessions with one trainer, booking sessions on the trainer's calendar, the trainer marks a session done, "الكوتش بيعلم حصص مااتعملتش", trainer paid per delivered session, late cancellations, the trainer leaves mid-package, package expiry.
- **Skip when:** group classes (`domains/memberships/class-bookings.md`); a flat monthly PT fee with no session count (a membership add-on, `domains/memberships/plans-freezes.md`).
- **Decision:** a PT package is a `CreditPacks` row with `Scope = 'PT'` and a `TrainerId`; each session is a `PtSessions` row on the trainer's calendar guarded by the exclusion constraint, and it is consumed only by one guarded `Booked → Completed` update that requires member evidence (a gate check-in on that local date or the member's confirmation), which in the same transaction debits the pack through the ledger and writes one `TrainerEarnings` row unique per session. Rates, confirmation rules, cancellation policy and codes are defaults when the project has none; the owner's policy wins, while member evidence, once-only debit and earnings, and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Packages sold at reception, sessions ticked by the trainer, monthly trainer report |
| Standard | Sessions booked on calendars, member evidence, per-session trainer pay, cancellation policy |
| Advanced | Trainer tiers with different prices, sale commission plus delivery pay, packages across branches |

## Rules

### Minimum — always, never cut

- The package snapshots `PriceMinor`, `Purchased`, `ExpiresOn` and the trainer tier at sale; its credits follow `domains/memberships/session-credit-packages.md` (ledger, guarded decrement, `CHECK`).
- A trainer reads and acts only on sessions where `TrainerId` is the trainer of the session user; another trainer's or another tenant's session → `404 SESSION_NOT_FOUND`.
- Trainer overlap is stopped by the exclusion constraint of `domains/booking/double-booking.md` on `(TenantId, TrainerId, tstzrange(StartsAt, EndsAt, '[)'))` for live statuses; `23P01` → `409 SLOT_TAKEN`.
- Booking a session after the pack's `ExpiresOn`, or when live future sessions already equal `Remaining`, → `409 PACK_EXHAUSTED_OR_EXPIRES`.
- Completion is `UPDATE "PtSessions" SET "Status" = 'Completed' WHERE … "Status" IN ('Booked','PendingConfirmation') AND "StartsAt" <= now AND <member evidence> RETURNING`; no row → `409 SESSION_NOT_COMPLETABLE`. The debit and the earnings row are written in the same transaction.
- Session value for trainer pay is `PriceMinor ÷ Purchased` floored, with the remainder on the session that empties the pack, so values sum to the price (`backend/data/money.md`).

### Standard — adds

- Member evidence (default): an `Allowed` gate check-in on the session's local date, or the member's tap on "confirm" in the app within 24 hours. Without either, the session is `PendingConfirmation` and only a manager can complete it, with a reason.
- Trainer pay: dated `TrainerRates (TrainerId, ActiveFrom, ActiveTo, RateBps | FixedMinor)` with a `CHECK` that exactly one of the two is set, so a rate row never pays 0 by accident; the rate on the session's local date applies. Earnings are summed per month and paid through payroll as `PayrollAdjustments` (`domains/hr/bonuses-commissions.md`).
- Cancellation: member cancels before the cutoff (default 12 hours) → session `Cancelled`, no debit; after it → `LateCancelled`, one credit debited, trainer paid at the owner's late-cancel share (default 50%). Trainer cancels or does not show → no debit, an incident row on the trainer.
- The trainer leaving: remaining sessions are reassigned by a manager to another trainer of the same tier, one `UPDATE` per session (the constraint checks the new calendar); the member's price never changes.
- Refund of an unused package follows the pack refund formula; earnings already written are never edited; a mistaken completion is reversed by a `Reversal` ledger row and a negative earnings row in the next period.

### Advanced — adds

- A sale commission for the trainer who sold the package is its own earnings row keyed `(PackId, 'Sale')`, separate from delivery pay.
- Tiers: the member buys a tier; reassignment to a higher-tier trainer keeps the member's price and pays the new trainer's rate.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Trainer marks a session done, member never entered the gym that day | `PendingConfirmation`; no debit, no earnings until the member confirms or a manager approves |
| Trainer presses "done" twice, or two devices sync it | Guarded status condition passes once; one debit, one earnings row |
| 12-session package of 3,000 EGP, 70% rate | Session value 250 EGP; trainer earns 175 EGP per session; 12 values sum to exactly 3,000 |
| 10-session package of 2,999.95 EGP | Nine sessions valued 299.99 EGP and the session that empties the pack 300.04 EGP; total exactly 2,999.95 |
| Member cancels 3 hours before (cutoff 12 hours) | `LateCancelled`, one credit debited, trainer earns 50% of the session value |
| Session booked for 20 April, pack expires 15 April | `409 PACK_EXHAUSTED_OR_EXPIRES` at booking |
| Trainer rate changes on 1 May; a 30 April session completed on 2 May | 30 April rate applies (session's local date) |
| Trainer tries to complete another trainer's session id, or another tenant's | `404 SESSION_NOT_FOUND`; nothing debited |
| Old packages imported with "sessions used" typed by hand | One `Adjustment` ledger row per pack; no earnings are created for imported history |
| Data at 100×: 300 trainers, 40k sessions a month, payroll month-end summary | Earnings summed with `GROUP BY "TrainerId"` on index `(TenantId, Period, TrainerId)`; one query for the month, not one per trainer |
| Twice / parallel: member confirms in the app while the manager approves | Both run the guarded completion; one wins, the other gets `409 SESSION_NOT_COMPLETABLE` and nothing is written twice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CompleteSession(TenantId: string, SessionId: string, TrainerId: string, Zone: string, Now: Date) {
  return db.transaction(async (Tx) => {
    const Evidence = Tx.select({ X: sql`1` }).from(CheckIns).where(and(eq(CheckIns.TenantId, TenantId), eq(CheckIns.MemberId, PtSessions.MemberId),
      eq(CheckIns.Result, "Allowed"), sql`(${CheckIns.At} AT TIME ZONE ${Zone})::date = ${PtSessions.LocalDate}`))
    const [S] = await Tx.update(PtSessions).set({ Status: "Completed", CompletedAt: Now })
      .where(and(eq(PtSessions.TenantId, TenantId), eq(PtSessions.Id, SessionId), eq(PtSessions.TrainerId, TrainerId),
        inArray(PtSessions.Status, ["Booked", "PendingConfirmation"]), lte(PtSessions.StartsAt, Now), exists(Evidence)))
      .returning()
    if (!S) throw new AppError("SESSION_NOT_COMPLETABLE", 409)
    const [Pack] = await Tx.update(CreditPacks).set({ Remaining: sql`${CreditPacks.Remaining} - 1` })
      .where(and(eq(CreditPacks.TenantId, TenantId), eq(CreditPacks.Id, S.PackId), gt(CreditPacks.Remaining, 0)))
      .returning({ Remaining: CreditPacks.Remaining, PriceMinor: CreditPacks.PriceMinor, Purchased: CreditPacks.Purchased })
    if (!Pack) throw new AppError("NO_CREDITS", 409)
    await Tx.insert(CreditLedger).values({ TenantId, PackId: S.PackId, MemberId: S.MemberId, Delta: -1, Reason: "Session", ReferenceType: "PtSession", ReferenceId: S.Id })
    const Each = Pack.PriceMinor / BigInt(Pack.Purchased)
    const Value = Pack.Remaining === 0 ? Pack.PriceMinor - Each * BigInt(Pack.Purchased - 1) : Each
    const [Rate] = await Tx.select({ RateBps: TrainerRates.RateBps, FixedMinor: TrainerRates.FixedMinor }).from(TrainerRates)
      .where(and(eq(TrainerRates.TenantId, TenantId), eq(TrainerRates.TrainerId, TrainerId), lte(TrainerRates.ActiveFrom, S.LocalDate),
        or(isNull(TrainerRates.ActiveTo), gte(TrainerRates.ActiveTo, S.LocalDate))))
      .orderBy(desc(TrainerRates.ActiveFrom)).limit(1)
    if (!Rate) throw new AppError("TRAINER_RATE_MISSING", 409)
    const Amount = Rate.FixedMinor ?? (Value * BigInt(Rate.RateBps!) + 5_000n) / 10_000n
    await Tx.insert(TrainerEarnings).values({ TenantId, TrainerId, SessionId: S.Id, Kind: "Delivery", Period: S.LocalDate.slice(0, 7), BaseMinor: Value, AmountMinor: Amount, Status: "Pending" })
    return S
  })
}
```

When the update returns no row because evidence is missing, the trainer's action sets `PendingConfirmation` with its own guarded update from `Booked`. The member-confirmation path runs the same function with the app confirmation as the evidence instead of the check-in subquery. A missing rate throws and rolls back the completion, so a session is never completed without its earnings row. Typechecked against drizzle-orm 0.45 (`tsc --strict`). Run against PostgreSQL 16: three completions of a 3-session, 1,000 EGP pack wrote values 333.33, 333.33 and 333.34; a session whose only check-in fell at 00:30 Cairo the next day was refused, and a repeated completion got `409`.

Other stacks: the same guarded update with an `EXISTS` evidence clause; the earnings insert relies on the unique `(TenantId, SessionId, Kind)`.

## Verify

- [ ] `[M]` Completing a session with no check-in and no member confirmation changes nothing.
- [ ] `[M]` Ten parallel completions of one session: one ledger debit, one earnings row.
- [ ] `[S]` Earnings for a 12-session package sum to rate × price, rounded once per session.
- [ ] `[S]` A late cancel debits one credit and pays the late-cancel share.
- [ ] `[A]` A sale commission and twelve delivery rows exist for one fully used package, each once.

## Pitfalls

- **Trainer's tick alone consumes the session** → trainers paid for sessions that never happened → member evidence in the same update.
- **Session value as `Price / Count` in floats** → earnings drift by piasters per month → integer division with the remainder on the last session.
- **Rate read at payroll time** → a raise applied to last month's sessions → dated rate at the session's local date.
- **Editing a paid earnings row after a refund** → payroll and ledger disagree → negative row in the next period.

## Related

`domains/memberships/session-credit-packages.md` · `domains/memberships/access-check-in.md` · `domains/booking/double-booking.md` · `domains/booking/staff-resources-skills.md` · `domains/hr/bonuses-commissions.md` · `backend/data/money.md`
