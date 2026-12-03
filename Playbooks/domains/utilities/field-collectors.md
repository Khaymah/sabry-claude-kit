# Field bill collectors

- **Situation:** collectors (المحصلين) go door to door or shop to shop collecting utility, internet, installment or association dues in cash, print a receipt from a handheld with a Bluetooth printer, work offline in buildings with no signal, hand the cash to the branch cashier at the end of the day; "الايصال مكرر", "المحصل لم يورد", a customer who paid online yesterday paying the collector again, a lost handheld with receipts not synced, "الخزنة ناقصة ٥٠ جنيه".
- **Skip when:** our drivers collect COD for orders (`domains/logistics/cod-settlement.md`, which this file builds on); agents moving e-money for a wallet (`domains/fintech/agent-cash-in-out.md`); customers paying at Fawry or online only (`domains/payments-egypt/fawry-reference-pay.md`).
- **Decision:** the collector's cash is the ledger of `domains/logistics/cod-settlement.md` with `CollectorId` in place of `DriverId` (`CollectorCashEntries` with `Collected`, `HandedOver`, `Shortage`, `Overage`; `CashHandovers` counted by the cashier; the same `HANDOVER_NOT_OPEN`, `HANDOVER_STALE` and `HANDOVER_IN_PROGRESS` codes), reconciled to the piaster every day; what this file adds is the offline receipt: numbers come only from server-issued `ReceiptBooks` ranges bound to one collector and one device, every number ends used, voided with a reason or returned, and a synced collection is a `Payments` row stamped with the server's sync time and confirmed to the customer by SMS from the server. Ranges, limits and codes are defaults when the project has none; integer money, the unique receipt number, no deleted or edited collection and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few collectors, online handhelds, daily handover |
| Standard | Offline handhelds with receipt books, printed receipts, SMS confirmations, voids, limits |
| Advanced | Hundreds of collectors, commissions, route performance, fraud analytics, lost-device recovery |

## Rules

### Minimum — always, never cut

- Money per `backend/data/money.md`; an amount from the handheld is an integer of piasters, 1 to 10^8, validated at the edge (`400 VALIDATION_FAILED`).
- `Collections (TenantId, CollectorId, BookId, ReceiptNo, AccountId, AmountMinor, CollectedAt, SyncedAt, Status)`, unique `(TenantId, ReceiptNo)`; a resent collection with the same number, collector, account and amount returns the stored one; any other use of a number is `409 RECEIPT_NUMBER_USED`.
- In the same transaction as the collection: the `Collected` cash entry (unique `(TenantId, CollectionId, Kind)`), the relative update of `Collectors.CashInHandMinor`, the `Payments` row for the account (`domains/utilities/postpaid-billing-cycles.md`) and Outbox jobs for allocation and the customer SMS, each with a `DedupeKey`.
- `Payments.ReceivedAt` is the server's sync time, so a statement already cut never misses it; the handheld's `CollectedAt` is kept for the receipt, disputes and fraud checks.
- A collection is never deleted or edited; a mistake is a void (reversing cash entry, reversing payment, reason, supervisor id) (`backend/data/audit-log.md`).
- Every query filters `TenantId`; a collector sees only accounts on his assigned routes and his own ledger; an account outside the tenant is `404 ACCOUNT_NOT_FOUND`.

### Standard — adds

- `ReceiptBooks (TenantId, CollectorId, DeviceId, FromNo, ToNo, Status)` issued by the server with `EXCLUDE USING gist ("TenantId" WITH =, int8range("FromNo", "ToNo", '[]') WITH &&)` (needs `btree_gist`), so no two books share a number; a number outside the collector's open book on that device is `409 RECEIPT_NOT_IN_BOOK`.
- Book close: every number in the range is a valid collection, a void, or returned unused at close; a missing number blocks the close and goes to the supervisor.
- The route download carries each account's open amount as of the download; the server allocates on sync (oldest charge first). If the customer already paid online, the collection still stands (the cash was taken) and becomes credit (`domains/billing/customer-credit-balance.md`), flagged for a refund decision.
- The receipt is printed from the immutable collection record; a reprint is stamped as a copy (`mobile/bluetooth-printers.md`).
- The server sends the customer an SMS after sync with amount and receipt number (`domains/messaging/sms.md`); the printed receipt says to call if no SMS arrives within a day, which catches collections that were never synced.
- Collections must sync within the owner's deadline (default 24 h after `CollectedAt`); later ones are flagged; `CollectedAt` more than 5 minutes after `SyncedAt` is rejected as a bad clock.
- Voids: same day, before the handover, with supervisor approval; after the handover a correction is a refund to the customer, never a void.
- Cash limit per collector (`SystemSettings`): the handheld stops new collections at the limit; the server flags any sync that passes it.
- Handover and shortages exactly as `domains/logistics/cod-settlement.md`: counted cash vs expected, `Shortage` stays an open receivable until a supervisor decides.

### Advanced — adds

- Commissions per collection from dated rate rows, credited to the collector's earnings (`domains/fintech/payouts.md`), reversed with a void.
- Lost or stolen handheld: revoke the device session, close its open books (unused numbers voided), and recover unsynced collections from the customers' paper receipts with a supervisor-entered collection marked `Recovered`.
- Fraud signals: voids per collector, collections synced long after `CollectedAt`, GPS far from the account's address, many credits from double payment on one route.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Handheld resends collection 1001 after a timeout | Same number, collector, account and amount: `200` with the stored collection; one cash entry, one payment, one SMS |
| Number 1001 sent again with a different amount or account | `409 RECEIPT_NUMBER_USED`; supervisor queue; nothing posted |
| Receipt number 2000 from a range not issued to this collector and device | `409 RECEIPT_NOT_IN_BOOK` |
| Twice / parallel: two syncs of the same receipt at the same moment | Unique `(TenantId, ReceiptNo)`: one insert, the other returns the stored collection; cash in hand rises once |
| Customer paid 350.00 online on Monday, collector collected 350.00 on Tuesday from an old route list | Collection stands; allocation finds nothing open; 350.00 becomes customer credit, flagged for refund or next bill |
| Cash collected on the due date, synced the next morning after the statement cut | `Payments.ReceivedAt` is the sync time, so it shows on the next statement; no late fee, because `GraceDays` is at least the 24 h sync deadline (`domains/utilities/postpaid-billing-cycles.md`) and the payment has posted before the fee is judged; `CollectedAt` stays on the receipt for disputes |
| Handover expected 12,400.00, counted 12,350.00 | `HandedOver` and `Shortage` −5000 entries; open shortage on the collector awaiting a supervisor |
| Collector closes a book with numbers 1450–1500 neither used nor voided | Close blocked until they are returned as unused or explained |
| Collector syncs an account of another tenant, or off his routes | `404 ACCOUNT_NOT_FOUND`; nothing posted |
| Data at 100×: 2,000 collectors, 300,000 collections on the first days of the month | One short transaction per collection on unique indexes; open-collection reads on the partial index `CollectorCashEntries (TenantId, CollectorId) WHERE "HandoverId" IS NULL`; daily reconciliation one `GROUP BY "CollectorId"` per tenant |
| Daily check: sum of a collector's entries differs from `CashInHandMinor` by 1 piaster | Alert, never auto-fix; the day is not closed until explained |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SyncCollection(Tx: TTx, Ctx: TCtx, In: TIn) {
  if (In.AmountMinor <= 0n || In.AmountMinor > 100_000_000n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "out_of_range" }])
  const [Account] = await Tx.select({ Id: UtilityAccounts.Id }).from(UtilityAccounts)
    .where(and(eq(UtilityAccounts.TenantId, Ctx.TenantId), eq(UtilityAccounts.Id, In.AccountId)))
  if (!Account) throw new AppError("ACCOUNT_NOT_FOUND", 404)
  const [Book] = await Tx.select({ Id: ReceiptBooks.Id }).from(ReceiptBooks)
    .where(and(eq(ReceiptBooks.TenantId, Ctx.TenantId), eq(ReceiptBooks.CollectorId, Ctx.CollectorId), eq(ReceiptBooks.DeviceId, Ctx.DeviceId),
      eq(ReceiptBooks.Status, "Open"), lte(ReceiptBooks.FromNo, In.ReceiptNo), gte(ReceiptBooks.ToNo, In.ReceiptNo)))
  if (!Book) throw new AppError("RECEIPT_NOT_IN_BOOK", 409)
  const [C] = await Tx.insert(Collections).values({
    TenantId: Ctx.TenantId, CollectorId: Ctx.CollectorId, BookId: Book.Id, ReceiptNo: In.ReceiptNo, AccountId: In.AccountId,
    AmountMinor: In.AmountMinor, CollectedAt: In.CollectedAt, SyncedAt: Ctx.Now, Status: "Valid",
  }).onConflictDoNothing().returning({ Id: Collections.Id })
  if (!C) {
    const [Same] = await Tx.select({ Id: Collections.Id }).from(Collections).where(and(eq(Collections.TenantId, Ctx.TenantId), eq(Collections.ReceiptNo, In.ReceiptNo),
      eq(Collections.CollectorId, Ctx.CollectorId), eq(Collections.AccountId, In.AccountId), eq(Collections.AmountMinor, In.AmountMinor)))
    if (Same) return { CollectionId: Same.Id, Replayed: true }
    throw new AppError("RECEIPT_NUMBER_USED", 409)
  }
  await Tx.insert(CollectorCashEntries).values({ TenantId: Ctx.TenantId, CollectorId: Ctx.CollectorId, Kind: "Collected", AmountMinor: In.AmountMinor, CollectionId: C.Id })
  await Tx.update(Collectors).set({ CashInHandMinor: sql`${Collectors.CashInHandMinor} + ${In.AmountMinor}` })
    .where(and(eq(Collectors.TenantId, Ctx.TenantId), eq(Collectors.Id, Ctx.CollectorId)))
  await Tx.insert(Payments).values({ TenantId: Ctx.TenantId, AccountId: In.AccountId, AmountMinor: In.AmountMinor, ReceivedAt: Ctx.Now })
  await EnqueueMany(Tx, Ctx.TenantId, [
    { Name: "AllocatePayment", Data: { AccountId: In.AccountId }, DedupeKey: `Allocate:${C.Id}` },
    { Name: "SendReceiptSms", Data: { CollectionId: C.Id }, DedupeKey: `ReceiptSms:${C.Id}` },
  ])
  return { CollectionId: C.Id, Replayed: false }
}
```

Run against Postgres 16: a replay returns the stored collection, a reused number with another amount is `409 RECEIPT_NUMBER_USED`, two parallel syncs of one receipt post once, another tenant's account is `404`, and an overlapping book range is refused by the exclusion constraint. `Ctx` comes from the collector's device session, never the body; the route rejects a `CollectedAt` more than 5 minutes after the server's now before calling this; the route check (account on the collector's routes) is one more `WHERE` on the account read when routes are assigned.

Other stacks: the same unique receipt number and one transaction per collection; Flutter or React Native handhelds keep the book range and an outbox locally (`mobile/offline-sync.md`).

## Verify

- [ ] `[M]` Syncing one collection three times leaves one collection, one cash entry, one payment.
- [ ] `[M]` No code path deletes or updates the amount of a collection.
- [ ] `[S]` Two books with overlapping ranges cannot be created; a book with an unexplained number cannot close.
- [ ] `[S]` A collection synced after the statement cut appears on the next statement and causes no late fee.
- [ ] `[A]` After a device is revoked, its unused numbers are voided and further syncs from it are refused.

## Pitfalls

- **Receipt numbers from the device's own counter** → two handhelds print the same number → server-issued ranges per device.
- **Payment dated with the handheld's time** → falls inside an already-cut statement and never appears → server sync time.
- **Rejecting a collection because the bill was paid online** → cash in the collector's pocket with no record → keep it, credit the customer.
- **Deleting a wrong receipt** → the cash trail breaks → void with a reversing entry.

## Related

`domains/logistics/cod-settlement.md` · `domains/utilities/postpaid-billing-cycles.md` · `mobile/offline-sync.md` · `mobile/bluetooth-printers.md` · `domains/messaging/sms.md` · `domains/billing/customer-credit-balance.md` · `backend/data/audit-log.md`
