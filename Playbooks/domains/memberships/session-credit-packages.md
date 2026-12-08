# Session credit packages

- **Situation:** prepaid packs of sessions or visits (باقة 12 حصة، 10 جلسات، كارنيه 8 زيارات) for classes, swimming, personal training, salon or physiotherapy; "buy 10 get 2 free"; which pack is used first; pack expiry; a session cancelled after the credit was taken; "الرصيد بتاعي نقص مرتين"; refunding the unused part.
- **Skip when:** the member pays per visit or the membership is unlimited for the period (`domains/memberships/plans-freezes.md`); clinic visit packages billed on the visit invoice (`domains/healthcare/visit-billing.md`).
- **Decision:** credits are an append-only `CreditLedger` (signed `Delta`, `Reason`, `ReferenceType`, `ReferenceId`) unique on `(TenantId, ReferenceType, ReferenceId, Reason)`, so each check-in, late cancel or no-show debits at most once; `CreditPacks.Remaining` is a cache changed in the same transaction by a guarded relative `UPDATE … WHERE "Remaining" > 0`, and the pack that expires first is used first. Scopes, expiry rules, refund formula and codes are defaults when the project has none; the owner's policy wins, while the ledger, the unique key and the guarded update stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One kind of pack, debited at reception, an expiry date |
| Standard | Several scopes, bonus credits, reversals, expiry job, refunds of unused credits |
| Advanced | Shared family pools, revenue recognised per credit used, transfers between members |

## Rules

### Minimum — always, never cut

- `CreditPacks (TenantId, MemberId | FamilyGroupId, Scope, TrainerId, Purchased, Remaining, ExpiresOn date, PriceMinor, SingleSessionPriceMinor, Currency, Status)` with `CHECK ("Remaining" BETWEEN 0 AND "Purchased")`; price, count and expiry are copied from the product at sale.
- A pack is usable only when `Status = 'Active'` (fully paid, or the owner's partial-payment rule allows it), `Remaining > 0` and `ExpiresOn >= today` in the tenant zone; the expiry day itself is usable.
- Debit: one guarded relative `UPDATE … SET "Remaining" = "Remaining" - 1 … RETURNING` on the earliest-expiring usable pack of the right scope, then the ledger insert in the same transaction; no pack → `409 NO_CREDITS`.
- The sale writes a `Purchase` row of `+Purchased` (key `('Pack', PackId, 'Purchase')`) with the pack, so `SUM("Delta")` always equals `Remaining`.
- The ledger key is the business event: `('CheckIn', CheckInId, 'CheckIn')`, `('ClassBooking', BookingId, 'NoShow')`; a repeat returns the first debit and changes nothing.
- Ledger rows are never updated or deleted; a mistake or a cancelled session is a `Reversal` row (+1) referencing the debit, itself unique per debit.
- Every query carries `TenantId`; a pack or member id from another tenant → `404`. Counts are validated at the edge: `Purchased` 1–500, adjustments −500 to 500 and not zero.

### Standard — adds

- Scopes are exact (`Class`, `Swim`, `PT`, `Salon.Hair`); a pack never pays for another scope unless the product lists it.
- Bonus credits are part of `Purchased` ("10 + 2" is 12 for `PriceMinor`); the value per credit for revenue is `PriceMinor ÷ Purchased`, remainder on the last credit (`backend/data/money.md`).
- Expiry job (daily, after local midnight) writes one `Expiry` row of `-Remaining` per expired pack with key `('Pack', PackId, 'Expiry')` and sets `Remaining = 0` with `WHERE "Remaining" > 0`; it is safe to run twice.
- A reversal after the pack expired returns the credit to that pack, which stays expired; when the gym cancelled the session, the owner's rule extends `ExpiresOn` (default +7 days) in the same transaction.
- Refund of unused credits (default): `PriceMinor − Used × SingleSessionPriceMinor`, never below zero, through `domains/billing/refunds.md`; a `Refund` row of `-Remaining` closes the pack.
- Packs sold at reception for cash are created `PendingPayment` and become `Active` only when the payment row commits (`domains/memberships/renewal-dunning.md`).
- A nightly check compares `Remaining` with `SUM("Delta")` per pack and alerts; it never fixes.

### Advanced — adds

- A family pack (`FamilyGroupId`) is debited for any current member of the group (`domains/memberships/family-memberships.md`).
- Revenue: credits sold are deferred revenue, recognised per debit and the remainder at expiry (`domains/accounting/deferred-revenue-recognition.md`).
- Transfer to another member is an owner-permitted action writing `Transfer` rows of −n and +n into a new pack with the same expiry.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Member has a pack expiring 10 March and one expiring 30 April | The 10 March pack is debited first |
| Pack expires 2026-03-10, check-in at 23:30 Cairo on 10 March | Allowed (local date, inclusive); on 11 March → `409 NO_CREDITS` |
| Last credit, two check-ins at once (two gates or reception plus gate) | The guarded update passes once; the other gets `409 NO_CREDITS` |
| Gate retries the same check-in after a timeout | Unique ledger key: the debit is not repeated and the first result is returned |
| Class cancelled by the gym after the credit was taken | One `Reversal` row (+1); a second cancel attempt hits the unique key and changes nothing |
| 10-credit pack of 1,500 EGP, 3 used, single session 200 EGP, refund asked | Refund 900 EGP; with 8 used the formula gives 0, never negative |
| "Buy 10 get 2" pack of 1,200 EGP | 12 credits, 100 EGP each for revenue; the bonus credits are not free revenue at expiry |
| Pack paid only partly at reception | `PendingPayment`: not debited; check-in denied `UNPAID_BALANCE` unless the owner allows partial |
| Old packs imported with a remaining count but no ledger | Migration writes one `Adjustment` row per pack equal to `Remaining`, so the nightly check balances from day one |
| Client posts `Delta: -1000`, `Purchased: 0` or another tenant's pack id | `400 VALIDATION_FAILED` for the numbers; `404` for the foreign pack |
| Data at 100×: 2M packs, 30M ledger rows, 50 debits per second at peak | Partial index `CreditPacks (TenantId, MemberId, Scope, ExpiresOn) WHERE "Remaining" > 0 AND "Status" = 'Active'`; the ledger stays one table (a partitioned table cannot keep the global unique key without the partition column) and is read through that key and `(PackId)`; the nightly check sums only packs with rows since its last run; debits touch one pack row |
| Twice / parallel: two debits race and the first empties the earliest pack | The second waits on the row lock, PostgreSQL re-checks the emptied pack, skips it and locks the next pack by expiry; each debit takes one credit, none goes below 0 |

## Example — Standard, Bun + Hono + Drizzle

```ts
class AlreadyDebited extends Error {}

export async function DebitCredit(TenantId: string, MemberId: string, Scope: string, Ref: { Type: string; Id: string; Reason: "CheckIn" | "LateCancel" | "NoShow" }, Today: string) {
  const Earlier = (Q: Pick<typeof db, "select"> = db) => Q.select({ PackId: CreditLedger.PackId }).from(CreditLedger)
    .where(and(eq(CreditLedger.TenantId, TenantId), eq(CreditLedger.ReferenceType, Ref.Type), eq(CreditLedger.ReferenceId, Ref.Id), eq(CreditLedger.Reason, Ref.Reason)))
  try {
    return await db.transaction(async (Tx) => {
      const [Done] = await Earlier(Tx)
      if (Done) return { PackId: Done.PackId, Remaining: null, Repeated: true }
      const [Pack] = await Tx.update(CreditPacks).set({ Remaining: sql`${CreditPacks.Remaining} - 1` })
        .where(and(eq(CreditPacks.TenantId, TenantId), gt(CreditPacks.Remaining, 0), eq(CreditPacks.Id, sql`(
          SELECT "Id" FROM "CreditPacks" WHERE "TenantId" = ${TenantId} AND "MemberId" = ${MemberId} AND "Scope" = ${Scope}
            AND "Status" = 'Active' AND "Remaining" > 0 AND "ExpiresOn" >= ${Today}::date
          ORDER BY "ExpiresOn", "Id" LIMIT 1 FOR UPDATE)`)))
        .returning({ Id: CreditPacks.Id, Remaining: CreditPacks.Remaining })
      if (!Pack) throw new AppError("NO_CREDITS", 409)
      const Row = await Tx.insert(CreditLedger).values({ TenantId, PackId: Pack.Id, MemberId, Delta: -1, Reason: Ref.Reason, ReferenceType: Ref.Type, ReferenceId: Ref.Id })
        .onConflictDoNothing().returning({ Id: CreditLedger.Id })
      if (!Row.length) throw new AlreadyDebited()
      return { PackId: Pack.Id, Remaining: Pack.Remaining, Repeated: false }
    })
  } catch (Err) {
    if (!(Err instanceof AlreadyDebited) && !(Err instanceof AppError && Err.Code === "NO_CREDITS")) throw Err
    const [Old] = await Earlier()
    if (!Old) throw Err
    return { PackId: Old.PackId, Remaining: null, Repeated: true }
  }
}
```

A repeated event is answered from the ledger before any decrement, so it succeeds even when the packs are now empty; a parallel duplicate that slips past that read hits the unique key, rolls back its own decrement (the `AlreadyDebited` throw) and answers with the first debit's pack, and a duplicate that lost the last credit to its twin answers the same way instead of `NO_CREDITS`. After a lock wait PostgreSQL re-checks the locked pack, skips it when it no longer matches and locks the next one in `ExpiresOn` order (checked on PostgreSQL 16 with two sessions: the waiting debit took the second pack in the same statement). Typechecked against drizzle-orm 0.45 (`tsc --strict`).

Other stacks: the same ledger with a unique key and a conditional decrement; check the affected-row count where there is no `RETURNING`.

## Verify

- [ ] `[M]` 20 parallel check-ins on a pack with 1 credit: one debit, `Remaining = 0`, 19 `NO_CREDITS`.
- [ ] `[M]` The same check-in id debited 3 times leaves one ledger row.
- [ ] `[S]` Expiry job run twice writes one `Expiry` row per pack.
- [ ] `[S]` `SUM("Delta")` equals `Remaining` for every pack after a mixed concurrent test.
- [ ] `[A]` A family pack is debited for a group member and refused for a removed one.

## Pitfalls

- **Counter only, no ledger** → no answer to "why did my balance drop" and no safe reversal → ledger plus cache.
- **Debit in JS after reading `Remaining`** → two check-ins take the last credit → guarded update.
- **Expiry compared with a UTC timestamp** → credits lost at 22:00 Cairo time → local date.
- **Refund at the pack's average price** → the member gets more than a per-session buyer → used sessions at the single-session price.

## Related

`domains/memberships/access-check-in.md` · `domains/memberships/class-bookings.md` · `domains/memberships/training-packages-sessions.md` · `domains/healthcare/visit-billing.md` · `domains/accounting/deferred-revenue-recognition.md` · `backend/data/concurrency.md`
