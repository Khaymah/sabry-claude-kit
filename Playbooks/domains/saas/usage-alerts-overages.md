# Usage alerts, spend caps and overage charges

- **Situation:** "1,000 SMS included, then 0.25 EGP each", the client wants an email when they start paying extra, "cap our overage at 500 EGP a month", a surprise 40,000 EGP usage invoice, billing big overages mid-month instead of waiting, usage that the provider reports after the cap was hit.
- **Skip when:** usage above the plan is simply blocked or allowed with a small burst and never charged (`backend/reliability/quotas-soft-limits.md` owns the 80%/100% warnings and burst). Recording and aggregating usage events: `domains/saas/usage-metering.md`.
- **Decision:** overage is usage above `IncludedUnits`, priced per `PerUnits` from a dated `MeterPrices` row; the tenant's optional monthly spend cap is turned into units once (`Limit = IncludedUnits + CapUnits`) so the hot path stays the plan-limit counter's conditional increment, which refuses at the cap with `402 SPEND_CAP_REACHED`; alerts (included used up, 50/80/100% of the cap) are decided from the value that increment returns and enqueued once per period through the outbox `DedupeKey`; the invoice is computed from metered events, the counter only admits. Prices, thresholds and codes are defaults when the project has none; the owner's pricing and the accountant's rules win. Integer money, atomic admission and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One metered item with overage billed at period end, an alert when included units run out |
| Standard | Tenant-set spend caps, cap alerts, price versions, usage and projected bill on the billing page |
| Advanced | Threshold billing (interim invoices when overage passes an amount), per-meter caps, committed-spend contracts |

## Rules

### Minimum — always, never cut

- Prices: `MeterPrices(PlanVersionId, Meter, IncludedUnits, UnitPriceMinor, PerUnits, Currency, EffectiveFrom, TierMode, Tiers)`, one model shared with `domains/billing/usage-invoices.md` (`TierMode`/`Tiers` null = the flat `UnitPriceMinor`; with tiers, estimates call its `RateUsage`); sub-piaster prices are expressed per 1,000 units (`2500` piasters per 1,000 API calls), never as fractions.
- Overage amount per line: `(Units × UnitPriceMinor + PerUnits / 2) / PerUnits` in `bigint`, rounded once per invoice line (`backend/data/money.md`); the price version in force at period start applies unless the owner says otherwise.
- Admission uses the conditional increment on `TenantUsage` (`domains/saas/plans-limits.md`); the refusal at the cap is `402 SPEND_CAP_REACHED { Meter, CapMinor }`, while reads, edits and exports keep working.
- Alerts are decided from the returned `Used`: a mark is crossed when `Used - Amount < Mark <= Used`; each alert is one outbox row with `DedupeKey Overage:<Meter>:<PeriodKey>:<Mark>`, so parallel requests send one email.
- Alerts go to the tenant's billing contacts and admins (`domains/messaging/notifications.md`), never to all users.
- The invoice bills `UsageTotals` from events (`domains/saas/usage-metering.md`); the counter is never the billing source.

### Standard — adds

- Spend cap: `CapMinor` per tenant and meter (or `NULL` for no cap), validated as an integer 0–100,000,000,000 minor units; `0` means "stop at included".
- `CapUnits = floor(CapMinor × PerUnits / UnitPriceMinor)`; `TenantUsage.Limit` is recomputed as `GREATEST(Used, IncludedUnits + CapUnits)` in the same transaction as the cap change, so lowering the cap never un-bills or rejects what already happened.
- Default marks: included used up, then 50%, 80% and 100% of the cap; tenants may add up to 5 absolute money alerts.
- The billing page shows used units, included units, overage so far and a projection to period end from the last 7 days' rate, all labelled with the totals' update time.
- Usage that we cannot refuse (provider-reported charges, inbound conversations, late events) is billed even above the cap and triggers a "beyond cap" alert; the cap is admission control, not a promise of a maximum bill, and the UI says so.
- Changing the cap, removing it and every alert sent are audited (`domains/saas/customer-facing-audit-log.md`).

### Advanced — adds

- Threshold billing: when unbilled overage passes `ThresholdMinor` (default 500,000 piasters, set by the owner), an interim invoice is issued, unique on `(TenantId, SubscriptionId, PeriodKey, InterimSeq)`; the period's final invoice subtracts units already invoiced.
- A failed interim charge sets the meter's `Limit = Used` until paid (dunning, `domains/billing/dunning.md`), so credit exposure stops growing.
- Committed spend: a prepaid commitment draws down before overage pricing applies.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 1,000 SMS included, 25 piasters each, cap 50,000 piasters | `CapUnits = 2,000`, `Limit = 3,000`; the 3,001st send → `402 SPEND_CAP_REACHED` |
| Price 2,500 piasters per 1,000 calls, 1,333 overage calls | `(1,333 × 2,500 + 500) / 1,000 = 3,333` piasters on the line; no float anywhere |
| 20 parallel sends cross 80% of the cap together | One alert (`DedupeKey`); the other 19 outbox inserts do nothing |
| Tenant lowers the cap mid-month below what is already used | `Limit = Used`; further sends refused; nothing already used is reversed; passed marks do not fire again |
| Tenant sets the cap to `-5` or `1e20` | `400 VALIDATION_FAILED` with `Field: "CapMinor"` |
| Admin of tenant A sends tenant B's id to change B's cap | Cap is set for the session tenant only; a foreign id → `404` |
| WhatsApp provider reports 300 conversations after the cap was reached | Billed as usage; "beyond cap" alert; next admission still refused |
| Price version changes on the 15th | Current period priced at the version effective at period start; `CapUnits` unchanged until the next period |
| Old tenants with overage billing but no cap | `CapMinor NULL`, `Limit NULL`; migration adds no cap; only the "included used up" alert applies |
| Data at 100×: one tenant sending 1,000 SMS/s in a campaign | Bulk send takes units per batch of 500 in one increment, not per message; one hot counter row per tenant, meter and period |
| Twice / parallel: a send retried after a timeout | The send's idempotency key stops the second effect and the second increment; no double count, no second alert |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CapUnits = (CapMinor: number, P: TMeterPrice) => Number((BigInt(CapMinor) * BigInt(P.PerUnits)) / BigInt(P.UnitPriceMinor))

export const OverageMinor = (Used: number, P: TMeterPrice) => {
  const Over = BigInt(Math.max(0, Used - P.IncludedUnits))
  const Per = BigInt(P.PerUnits)
  return (Over * BigInt(P.UnitPriceMinor) + Per / 2n) / Per
}

export async function TakeMetered(Tx: TTx, TenantId: string, Meter: string, PeriodKey: string, Amount: number,
  P: TMeterPrice, CapMinor: number | null) {
  if (!Number.isInteger(Amount) || Amount < 1 || Amount > 10_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Amount", Code: Amount < 1 ? "too_small" : "too_big" }])
  const Limit = CapMinor === null ? null : P.IncludedUnits + CapUnits(CapMinor, P)
  await Tx.insert(TenantUsage).values({ TenantId, Key: Meter, PeriodKey, Used: 0, Limit }).onConflictDoNothing()
  const Rows = await Tx.execute<{ Used: number }>(sql`
    UPDATE "TenantUsage" SET "Used" = "Used" + ${Amount}
    WHERE "TenantId" = ${TenantId} AND "Key" = ${Meter} AND "PeriodKey" = ${PeriodKey}
      AND ("Limit" IS NULL OR "Used" + ${Amount} <= "Limit")
    RETURNING "Used"`)
  if (!Rows.length) throw new AppError("SPEND_CAP_REACHED", 402, { Meter, CapMinor: CapMinor === null ? null : String(CapMinor) })
  const Used = Number(Rows[0].Used)
  const Before = Used - Amount
  const Marks: { Key: string; Units: number }[] = [{ Key: "Included", Units: P.IncludedUnits }]
  if (CapMinor) for (const Bps of [5_000, 8_000, 10_000]) {
    Marks.push({ Key: `Cap${Bps / 100}`, Units: P.IncludedUnits + Math.floor((CapUnits(CapMinor, P) * Bps) / 10_000) })
  }
  const Crossed = Marks.filter((M) => Before < M.Units && M.Units <= Used)
  await EnqueueMany(Tx, TenantId, Crossed.map((M) => ({
    Name: "Usage.OverageAlert", Data: { Meter, PeriodKey, Mark: M.Key, Used },
    DedupeKey: `Overage:${Meter}:${PeriodKey}:${M.Key}`,
  })))
  return Used
}
```

`TakeMetered` runs in the transaction that records the send (and its outbox row). `TenantUsage` holds one row per `(TenantId, Key, PeriodKey)` with `PeriodKey` the tenant-zone month (`2026-12`), the same counter as `backend/reliability/quotas-soft-limits.md`; the first take of a period creates the row, so a new month never starts refused. The `DedupeKey` carries the period, so each month alerts again. Tiers and invoice rating: `domains/billing/usage-invoices.md`, same `MeterPrices` and the same half-up rounding once per line. `OverageMinor` feeds the billing page; invoices use the same function on `UsageTotals`.

## Verify

- [ ] `[M]` Overage lines equal the integer formula for 1, 999, 1,000 and 1,001 units; no `Number` multiplication of money.
- [ ] `[M]` Crossing each mark in parallel produces exactly one alert per period.
- [ ] `[S]` Lowering the cap below usage blocks new sends and reverses nothing.
- [ ] `[S]` Provider-reported usage after the cap is billed and alerted.
- [ ] `[A]` Interim invoice plus final invoice bill each unit exactly once.

## Pitfalls

- **Converting the cap to units with today's price on every request** → cap moves mid-period and double-counts → compute `CapUnits` when the cap or period changes.
- **Billing from the counter** → drift, retries and recounts change invoices → bill from events, admit with the counter.
- **Alert check with a separate `SELECT`** → zero or duplicate emails under load → decide from `RETURNING`.
- **Promising a hard maximum bill** → disputes when provider-side usage arrives late → cap is admission control, stated in the UI.

## Related

`backend/reliability/quotas-soft-limits.md` · `domains/saas/usage-metering.md` · `domains/saas/plans-limits.md` · `domains/saas/billing-portal.md` · `domains/billing/dunning.md` · `backend/data/money.md`
