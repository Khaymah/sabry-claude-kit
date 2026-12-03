# COD cash with our drivers

- **Situation:** our own drivers collect cash on delivery, cash in the driver's hand, end-of-day handover to the hub cashier, driver short or over, partial collection, cash limit per driver, "السواق معاه كام", driver deposits to the bank or a wallet.
- **Skip when:** a third-party courier collects COD and settles with us: `domains/commerce/shipping.md` (Advanced) covers reconciling the courier's settlement file.
- **Decision:** every peso a driver collects or hands over is a signed row in a per-driver cash ledger (`DriverCashEntries`) written in the same transaction as the event that caused it; a handover is counted by the cashier and closes exactly the listed collections, and any difference becomes an explicit `Shortage` or `Overage` entry, never an edit of a collection.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Drivers hand cash to one cashier daily; collection recorded at delivery |
| Standard | Several hubs, cash limits, shortages with approval, bank or wallet deposits |
| Advanced | Shortage deductions from driver earnings, deposit slip matching, fraud signals |

## Rules

### Minimum — always, never cut

- Money follows `backend/data/money.md`: `bigint` minor units, one currency per ledger; amounts from the app are integers 0 to 10^8 piasters, sent as strings.
- Every query and UPDATE carries `TenantId`; a driver sees only his own ledger, a cashier only his hub's drivers.
- The amount to collect is `Deliveries.CodAmountMinor` set by the server at booking; the driver app confirms the collected amount, it never sets what was due.
- Collection inserts `DriverCashEntries(DriverId, Kind = 'Collected', AmountMinor, DeliveryId)` in the same transaction as `Delivered`, with unique `(TenantId, DeliveryId, Kind)` so a retried delivery call never counts the cash twice.
- The driver's cash in hand is the cached `Drivers.CashInHandMinor`, changed only by relative updates in the same transaction as its entry (`backend/data/money.md` Advanced).
- Entries are never deleted and their amount, kind and driver never change; a mistake is a reversing entry with a reason and the actor (`backend/data/audit-log.md`). The only update allowed is stamping `HandoverId` once on a `Collected` entry, guarded by `WHERE "HandoverId" IS NULL`.

### Standard — adds

- Handover is a `CashHandovers(Id, DriverId, HubId, CollectionIds, ExpectedMinor, CountedMinor, Status, CashierId)` row: the system snapshots the open collections and their sum (expected) when counting starts, the cashier enters the counted cash, both see the difference before confirming.
- Confirming a handover, in one transaction: mark its collections settled with a guarded `UPDATE … WHERE "HandoverId" IS NULL`, insert a `HandedOver` entry for the counted amount, and a `Shortage` (negative difference) or `Overage` entry for the rest.
- A shortage stays an open receivable on the driver until a supervisor decides: driver pays it in cash, it is deducted from earnings (a ledger entry in `domains/fintech/payouts.md` terms), or it is written off with a reason. No automatic deduction without that decision.
- Partial collection (customer pays less, owner allows it): the collected amount and a reason are recorded; the order's unpaid balance stays open; the driver is not short for the difference.
- Cash limit per driver (default from `SystemSettings`): assigning a new COD delivery that would push expected cash over the limit is `409 DRIVER_CASH_LIMIT` (`domains/logistics/delivery-assignment.md`).
- Only cashiers of that hub confirm handovers; a driver never confirms his own (`backend/auth/rbac.md`).
- Day reports group by the handover's confirmation time in `Africa/Cairo`.

### Advanced — adds

- Bank or wallet deposits by the driver: a `Deposited` entry is pending until the deposit slip or wallet transfer is matched, then it settles; unmatched after N days alerts the supervisor.
- Daily check: for each driver, sum of entries equals `CashInHandMinor`; a mismatch is an alert, never an auto-fix.
- Fraud signals: repeated shortages, deliveries marked COD-collected far from the drop point, refunds requested on COD orders the driver collected.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver marks `Delivered` twice (retry) on a 350.00 COD order | One `Collected` entry (unique per delivery); cash in hand rises by 35000 once |
| Handover: expected 4,200.00, counted 4,150.00 | Handover confirmed; `HandedOver` −415000 and `Shortage` −5000 entries (entries sum to zero against the collections); driver's open shortage 50.00 awaiting decision |
| Counted more than expected | `Overage` entry; the money is held, never silently added to revenue; investigated against unrecorded collections |
| A delivery is collected while the handover is being counted | It is not in the handover's list (snapshot fixed at start); it stays open for the next handover |
| Customer refunded after the driver collected cash | The refund is a customer payout (`domains/commerce/returns.md`); the driver's ledger is unchanged |
| Delivery reassigned after pickup with cash already collected | Collection stays on the driver who collected it; the handover between drivers is a pair of entries signed by both |
| Cashier confirms the same handover twice (double click) | Guarded `UPDATE … WHERE "Status" = 'Counting'`; the second gets `409` or the existing result, no second entries |
| Amount typed as `"٣٥٠"` in the driver app | Normalised at the edge; amount different from due → partial collection flow with a reason, not a silent accept |
| Driver leaves the company with an open balance | Offboarding blocked until cash in hand is zero or a supervisor records the write-off |
| Cashier of hub A confirms a handover of hub B, or a driver calls confirm on his own handover | No row matches the guarded `UPDATE`: `409 HANDOVER_NOT_OPEN`, no entries; a handover id of another tenant reads as `404` on `GET` |
| Data at 100×: 5k drivers, 200k collections per day (≈70M entries a year) | Open collections read by partial index `(TenantId, DriverId) WHERE "HandoverId" IS NULL AND "Kind" = 'Collected'`; cash in hand from the cached column; full sums only in the nightly check, one `GROUP BY "DriverId"` per tenant |
| Twice / parallel: two cashiers count the same driver at two hubs | One open handover per driver (partial unique index on `(TenantId, DriverId) WHERE "Status" = 'Counting'`); the second gets `409 HANDOVER_IN_PROGRESS` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ConfirmHandover(Ctx: TCtx, HandoverId: string, CountedMinor: bigint) {
  if (CountedMinor < 0n || CountedMinor > 100_000_000n) throw new AppError("INVALID_AMOUNT", 400)
  RequirePermission(Ctx, "Cash.ConfirmHandover")
  return db.transaction(async (Tx) => {
    const [H] = await Tx.update(CashHandovers).set({ Status: "Confirmed", CountedMinor, CashierId: Ctx.UserId })
      .where(and(eq(CashHandovers.Id, HandoverId), eq(CashHandovers.TenantId, Ctx.TenantId), inArray(CashHandovers.HubId, Ctx.HubIds),
        ne(CashHandovers.DriverId, Ctx.UserId), eq(CashHandovers.Status, "Counting")))
      .returning()
    if (!H) throw new AppError("HANDOVER_NOT_OPEN", 409)
    const Stamped = await Tx.update(DriverCashEntries).set({ HandoverId: H.Id })
      .where(and(eq(DriverCashEntries.TenantId, Ctx.TenantId), eq(DriverCashEntries.DriverId, H.DriverId), eq(DriverCashEntries.Kind, "Collected"), inArray(DriverCashEntries.Id, H.CollectionIds), isNull(DriverCashEntries.HandoverId)))
      .returning({ Id: DriverCashEntries.Id })
    if (Stamped.length !== H.CollectionIds.length) throw new AppError("HANDOVER_STALE", 409)
    const Diff = CountedMinor - H.ExpectedMinor
    const Entries = [{ Kind: "HandedOver", AmountMinor: -CountedMinor }]
    if (Diff < 0n) Entries.push({ Kind: "Shortage", AmountMinor: Diff })
    if (Diff > 0n) Entries.push({ Kind: "Overage", AmountMinor: Diff })
    await Tx.insert(DriverCashEntries).values(Entries.map((E) => ({ TenantId: Ctx.TenantId, DriverId: H.DriverId, HandoverId: H.Id, ...E })))
    await Tx.update(Drivers).set({ CashInHandMinor: sql`${Drivers.CashInHandMinor} - ${H.ExpectedMinor}` })
      .where(and(eq(Drivers.Id, H.DriverId), eq(Drivers.TenantId, Ctx.TenantId)))
    return H
  })
}
```

Sign convention: `Collected` is positive (cash with the driver), `HandedOver` negative; `Shortage` is negative because the driver owes it, so cash in hand drops by the expected amount and the shortage lives as an open receivable. `CollectionIds` was fixed when counting started; stamping them first and comparing the count means a collection already settled elsewhere rolls the confirm back (`409 HANDOVER_STALE`) instead of closing a wrong expected sum. A cashier outside the handover's hub, or the driver himself, matches no row.

Other stacks: any ledger works; keep the unique `(TenantId, DeliveryId, Kind)` and the guarded handover status.

## Verify

- [ ] `[M]` Replaying the `Delivered` call three times leaves one `Collected` entry.
- [ ] `[M]` No code path deletes a `DriverCashEntries` row or updates anything but a null `HandoverId`.
- [ ] `[S]` Counted 50.00 short gives one `Shortage` entry of −5000 and an open receivable.
- [ ] `[S]` Two parallel confirms of one handover create one set of entries.
- [ ] `[A]` The nightly check finds zero drivers whose entry sum differs from cash in hand.

## Pitfalls

- **Editing the collected amount to match the count** → shortages disappear from the books → a `Shortage` entry.
- **Cash in hand recomputed by summing in JS and saved** → lost updates during the day → relative updates.
- **Auto-deducting shortages from pay** → disputes and labour complaints → supervisor decision first.

## Related

`domains/commerce/shipping.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/delivery-assignment.md` · `domains/fintech/payouts.md` · `domains/fintech/wallets.md` · `backend/data/money.md` · `backend/data/audit-log.md`
