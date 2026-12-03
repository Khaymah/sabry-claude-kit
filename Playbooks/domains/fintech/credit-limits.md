# Credit limits and drawdowns

- **Situation:** we lend: a customer has an approved credit limit ("الحد الائتماني"), each purchase or cash loan draws it down, repayments restore it, limit increase or decrease, freeze for overdue payments, "الليميت مش راجع بعد ما دفعت".
- **Skip when:** a B2B trader buying on terms against open invoices (`domains/commerce/b2b-price-lists-credit-terms.md`, `domains/accounting/accounts-receivable.md`); a third-party BNPL provider owns the limit (`domains/fintech/bnpl-providers.md`). The repayment schedule itself is `domains/fintech/installments.md`.
- **Decision:** one `CreditLines` row per customer and product holds `LimitMinor`, `UsedMinor` and `HeldMinor`; a drawdown is one conditional `UPDATE` checking `UsedMinor + HeldMinor + Amount <= LimitMinor` in the same transaction that creates the plan or loan, and only the principal part of a repayment restores it. Interest, fees, scoring cut-offs and limit bands are dated configuration rows confirmed with the owner, the licence holder and the current CBE/FRA rules; codes and names the project uses win, while the atomic check, tenant filter and idempotency stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One product, limits set by staff, manual freeze |
| Standard | Holds at checkout, automatic freeze on overdue, limit change history, scoring snapshot |
| Advanced | Several products sharing one line, per-merchant sub-limits, credit bureau pulls, periodic limit review |

## Rules

### Minimum — always, never cut

- `CreditLines (TenantId, CustomerId, Product, Currency, LimitMinor, UsedMinor, HeldMinor, Status, FrozenReason, Version)` unique `(TenantId, CustomerId, Product, Currency)`, `CHECK ("UsedMinor" >= 0 AND "HeldMinor" >= 0 AND "LimitMinor" >= 0)`. No `CHECK` of used against the limit: a lowered limit can sit below what is already used.
- Available is `GREATEST("LimitMinor" - "UsedMinor" - "HeldMinor", 0)`, computed in one function, shown and enforced the same way.
- Drawdown: `UPDATE … SET "UsedMinor" = "UsedMinor" + $a WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" = 'Active' AND "UsedMinor" + "HeldMinor" + $a <= "LimitMinor" RETURNING`; no row is `409 CREDIT_LIMIT_EXCEEDED` (default code). Same transaction as the `Plans`/`Loans` insert.
- Every draw is a `CreditDraws` row with unique `(TenantId, CreditLineId, IdempotencyKey)`; a replay with the same amount returns the first draw and changes nothing; the same key with a different amount is `422 IDEMPOTENCY_KEY_REUSED` (`backend/reliability/idempotency.md`).
- Repayment restores `UsedMinor` by the principal allocated to it, never by interest, fees or late charges, with a relative decrement in the payment's transaction. The allocation rows of `domains/fintech/installments.md` carry the principal part (`PrincipalMinor` per installment, stored when the schedule is built; for an interest-free plan it equals the installment amount). This file owns the limit columns; installments only calls the draw and restore.
- Amounts are validated at the edge: positive integer minor units, at most the product's maximum draw → otherwise `400 VALIDATION_FAILED` with `Details` on `Amount`.
- Limit changes are `CreditLimitChanges (CreditLineId, OldMinor, NewMinor, Reason, ActorId, ScoreSnapshotId)` rows written with the update, behind `Credit.ChangeLimit` (`backend/auth/rbac.md`), audited.

### Standard — adds

- Checkout authorisation is a hold: `HeldMinor` rises by the same conditional update, a `CreditHolds` row has `ExpiresAt`; capture moves the amount from held to used once (`WHERE "Status" = 'Open'`), release returns it. An expired hold captured late is `409 CREDIT_HOLD_EXPIRED`.
- Freeze: a daily job sets `Status = 'Frozen', "FrozenReason" = 'Overdue'` for lines with an installment overdue past the owner's days, conditioned in the `UPDATE` on that overdue still existing; the payment that clears it unfreezes in its own transaction, only when `FrozenReason = 'Overdue'` (a fraud or manual freeze is lifted by staff only). Frozen blocks new draws only: a draw on it is `409 CREDIT_LINE_FROZEN`.
- A lowered limit never claws back: the customer keeps paying the schedule; available stays 0 until used falls below the new limit.
- A refunded purchase reduces the plan's unpaid principal by reschedule (`domains/fintech/installments.md`) and restores exactly that principal, never more than is outstanding.
- Every approval or limit change stores the scoring inputs, model or rule version and the score that decided it, so the decision can be explained later.
- A nightly check recomputes `UsedMinor` from draws minus restored principal per line and alerts on any difference; it never fixes it.
- `Closed` requires `UsedMinor = 0` and `HeldMinor = 0`.

### Advanced — adds

- Product sub-lines share a parent limit: a draw updates the sub-line and the parent in one transaction, rows locked parent first.
- Credit bureau pulls (in Egypt, i-Score) are provider checks with the customer's stored consent; the report reference is kept, never the raw report in logs.
- Periodic review proposes increases or decreases; applying them is the same audited change.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit lowered from 20,000 to 10,000 with 15,000 used | Nothing clawed back; available 0; repaying 3,000 principal leaves available 0 (12,000 used) |
| Repayment of 1,200 = 1,000 principal + 150 interest + 50 late fee | `UsedMinor` falls by 1,000 only |
| Capture arrives after the hold expired | `409 CREDIT_HOLD_EXPIRED`; the merchant must authorise again |
| Freeze job and the clearing payment run at the same moment | The freeze's `WHERE EXISTS (overdue)` re-checks in the same statement; a cleared line is not frozen |
| Amount `0`, negative, fractional piasters or above the product maximum | `400 VALIDATION_FAILED` at the edge; nothing touches the line |
| Staff froze the line for suspected fraud; the customer then pays an installment | Principal is restored but the line stays `Frozen`: only `FrozenReason = 'Overdue'` is lifted by a payment |
| Customer posts a `CreditLineId` of another customer or tenant | `404 CREDIT_LINE_NOT_FOUND`: the line is loaded with `TenantId` and `CustomerId` in the `WHERE` |
| Partial refund after two installments were paid | Outstanding principal drops by the refunded principal; restoration never exceeds what was still owed |
| Data at 100×: 2M lines, 200 draws a second | Each draw is a single-row update by primary key; the nightly check pages 1,000 lines at a time by line id with one grouped query per page on an index `(CreditLineId)` of draws |
| Twice / parallel: two purchases at once that together exceed available | The conditional update admits one; the other gets `409 CREDIT_LIMIT_EXCEEDED` |
| Twice / parallel: same checkout retried with the same key | The line lock makes the retry wait, then it finds and returns the first draw; used rises once. Same key with another amount: `422 IDEMPOTENCY_KEY_REUSED` |
| Old loans from before limits existed | Migration sets `UsedMinor` from outstanding principal; lines with used above limit are listed for the owner, not silently frozen |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function DrawCredit(TenantId: string, CustomerId: string, LineId: string, Amount: bigint, Key: string) {
  if (Amount <= 0n || Amount > MaxDrawMinor) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [Line] = await Tx.select({ Id: CreditLines.Id, Status: CreditLines.Status }).from(CreditLines)
      .where(and(eq(CreditLines.Id, LineId), eq(CreditLines.TenantId, TenantId), eq(CreditLines.CustomerId, CustomerId))).for("update")
    if (!Line) throw new AppError("CREDIT_LINE_NOT_FOUND", 404)
    const [Existing] = await Tx.select().from(CreditDraws)
      .where(and(eq(CreditDraws.TenantId, TenantId), eq(CreditDraws.CreditLineId, LineId), eq(CreditDraws.IdempotencyKey, Key)))
    if (Existing) {
      if (Existing.AmountMinor !== Amount) throw new AppError("IDEMPOTENCY_KEY_REUSED", 422)
      return Existing
    }
    if (Line.Status === "Frozen") throw new AppError("CREDIT_LINE_FROZEN", 409)
    const Updated = await Tx.update(CreditLines)
      .set({ UsedMinor: sql`${CreditLines.UsedMinor} + ${Amount}` })
      .where(and(eq(CreditLines.Id, LineId), eq(CreditLines.TenantId, TenantId), eq(CreditLines.Status, "Active"),
        sql`${CreditLines.UsedMinor} + ${CreditLines.HeldMinor} + ${Amount} <= ${CreditLines.LimitMinor}`))
      .returning({ Id: CreditLines.Id })
    if (!Updated.length) throw new AppError("CREDIT_LIMIT_EXCEEDED", 409)
    const [Draw] = await Tx.insert(CreditDraws).values({ TenantId, CreditLineId: LineId, AmountMinor: Amount, IdempotencyKey: Key }).returning()
    return Draw
  })
}

export async function RestorePrincipal(Tx: TTx, TenantId: string, LineId: string, PrincipalMinor: bigint) {
  if (PrincipalMinor <= 0n) return
  await Tx.update(CreditLines)
    .set({ UsedMinor: sql`${CreditLines.UsedMinor} - ${PrincipalMinor}`, Status: sql`CASE WHEN ${CreditLines.Status} = 'Frozen' AND ${CreditLines.FrozenReason} = 'Overdue' AND NOT EXISTS (SELECT 1 FROM "Installments" I JOIN "Plans" P ON P."Id" = I."PlanId" WHERE P."CreditLineId" = ${LineId} AND P."TenantId" = ${TenantId} AND I."TenantId" = ${TenantId} AND I."PaidMinor" < I."AmountMinor" AND I."DueDate" < (now() AT TIME ZONE 'Africa/Cairo')::date) THEN 'Active' ELSE ${CreditLines.Status} END` })
    .where(and(eq(CreditLines.Id, LineId), eq(CreditLines.TenantId, TenantId)))
}
```

The row lock before the key lookup makes a parallel replay wait and then find the first draw. `RestorePrincipal` runs inside the payment transaction after the allocation rows are written; the `CHECK` on `UsedMinor` stops a double restore from going negative. Plan creation calls `DrawCredit`'s body with its own transaction.

Other stacks: the same conditional `UPDATE` and a row count check.

## Verify

- [ ] `[M]` 30 parallel draws of 1,000 on a 10,000 line: exactly 10 succeed, `UsedMinor = 10000`.
- [ ] `[M]` A repayment with interest and fees restores only its principal.
- [ ] `[M]` A draw on another tenant's line id returns `404` and changes nothing.
- [ ] `[S]` Lowering the limit below used leaves used unchanged and available 0.
- [ ] `[S]` The freeze job does not freeze a line whose overdue installment was paid a moment earlier.
- [ ] `[A]` A sub-line draw beyond the parent's available fails even when the sub-line has room.

## Pitfalls

- **`CHECK ("UsedMinor" <= "LimitMinor")`** → lowering a limit fails or forces a clawback → compute available, enforce on draw only.
- **Restoring the limit by the whole payment** → interest and fees inflate available → principal from allocation rows.
- **Available computed by summing open loans per request** → slow and racy → cached columns changed in the same transaction.

## Related

`domains/fintech/installments.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/bnpl-providers.md` · `backend/data/concurrency.md` · `backend/data/money.md` · `backend/reliability/idempotency.md` · `backend/data/audit-log.md`
