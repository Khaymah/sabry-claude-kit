# Customer credit ledger (on account)

- **Situation:** a shop sells to regular customers on account (شكك، على الحساب، آجل، "اكتبه عليا"): a credit limit per customer, paying part of the debt at any branch, returns credited to the account, a statement on WhatsApp, "the customer says he never took that", "the balance doesn't match the notebook", freezing a customer who stopped paying, writing off a bad debt.
- **Skip when:** trade customers with invoices and due dates (`domains/accounting/accounts-receivable.md`, `domains/commerce/b2b-price-lists-credit-terms.md`); we lend money with installments (`domains/fintech/credit-limits.md`); prepaid store credit only (`domains/commerce/gift-cards.md` pattern).
- **Decision:** each customer account is an append-only `CustomerLedgerEntries` ledger of signed piasters (positive = the customer owes us) with a cached `CustomerAccounts.BalanceMinor` changed only in the same transaction by a guarded relative `UPDATE` that also checks the account is `Active` and the new balance stays within `CreditLimitMinor`; a charge is an `OnAccount` tender of a POS sale, a payment is cash in the current drawer shift plus a negative entry, and every charge is sent to the customer's own phone at once. Limits, freeze rules and who may sell on account are the owner's; the guarded update, the ledger row per change and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One shop, a few dozen account customers, balance and limit |
| Standard | Several branches, payments anywhere, statements, freeze on no payment, returns to account, charge notifications |
| Advanced | Thousands of accounts, authorised family members, aging by oldest charge, collection follow-ups |

## Rules

### Minimum — always, never cut

- `CustomerAccounts (TenantId, CustomerId, Status, CreditLimitMinor, BalanceMinor, Version)` with `Status` in `Active`, `Frozen`, `Closed`; `CustomerLedgerEntries (Id, TenantId, CustomerId, BranchId, Kind, AmountMinor, ReferenceType, ReferenceId, BusinessDate, CreatedBy, Note, CreatedAt)` with `Kind` in `Charge`, `Payment`, `Return`, `Adjustment`, `WriteOff`; unique `(TenantId, ReferenceType, ReferenceId, Kind)` so a retried sale charges once.
- Charge: `UPDATE "CustomerAccounts" SET "BalanceMinor" = "BalanceMinor" + $a WHERE "TenantId" = $t AND "CustomerId" = $c AND "Status" = 'Active' AND "BalanceMinor" + $a <= "CreditLimitMinor" RETURNING`. No row → re-read: missing → `404 ACCOUNT_NOT_FOUND`; not active → `409 ACCOUNT_FROZEN`; else `409 CREDIT_LIMIT_EXCEEDED` with `AvailableMinor` (the code `domains/fintech/credit-limits.md` uses). Never read the balance, check in JS and write.
- The entry and the balance change are in the sale's close transaction (`domains/retail/pos-sale-flow.md`); the account is identified by a customer picked from the tenant's list by `NormalizePhone` or card, never by a free-typed name.
- Selling on account needs `Pos.SellOnAccount`; limit changes need `Customers.ManageCredit`; both audited (`backend/data/audit-log.md`). Amounts are positive integers at the edge, at most 15 digits.
- Entries are never edited or deleted; a mistake is an `Adjustment` with a note and an approver, referencing the wrong entry.

### Standard — adds

- Payment at the counter: `PostCash(…, "PayIn", amount, { Type: "CustomerPayment", Id })` on the current shift (`domains/restaurants/cash-drawer-shifts.md`) plus a `Payment` entry of `−amount` and a relative decrement, in one transaction, at any branch of the tenant. Paying more than the balance is allowed and leaves a negative balance shown as "رصيد دائن"; the next charge uses it first.
- Return of goods bought on account → `Return` entry crediting the account, not cash, unless the owner's policy says cash (`domains/retail/pos-returns-exchanges.md`).
- Every `Charge` enqueues a WhatsApp or SMS to the account's verified phone with the amount, branch and new balance (`domains/messaging/notifications.md`), so a cashier cannot charge a regular's account unnoticed.
- Statement for a date range (≤ 366 days, Cairo days through `DayBounds`): opening balance = sum of entries before the range, then entries with a running balance from `SUM() OVER (ORDER BY "CreatedAt", "Id")`; shared by a tokenised link, never by account id in the URL.
- Freeze job (daily, Cairo): balance above zero and no `Payment` for the owner's days (default 45) → `Status = 'Frozen'` by an `UPDATE` whose `WHERE` repeats both conditions; a payment never unfreezes automatically unless the owner says so.
- A nightly job compares `BalanceMinor` with `SUM("AmountMinor")` per account and alerts; it never auto-fixes.
- Offline tills: on-account sales are off by default; if the owner allows them, they are applied at sync even over the limit and flagged (`domains/restaurants/offline-pos.md`).

### Advanced — adds

- `AuthorisedBuyers (CustomerId, Name, Phone)` for family members; each charge stores who took the goods.
- Aging: payments settle the oldest charges first (FIFO) in a report query; when due dates matter, move to `domains/accounting/accounts-receivable.md` open items.
- Write-off needs `Customers.WriteOff` plus an approval and posts a `WriteOff` entry and a bad-debt journal line.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 2,000.00, balance 1,850.00, sale of 200.00 on account | `409 CREDIT_LIMIT_EXCEEDED`, `AvailableMinor` 15000; the cashier can split: 150.00 on account, 50.00 cash |
| Limit lowered to 1,000.00 while the balance is 1,850.00 | Allowed, nothing clawed back; available shows 0; new charges refused until the balance drops below the limit |
| Customer pays 500.00 at branch B for goods taken at branch A | Cash on branch B's open shift as `PayIn`; one `Payment` entry of −500.00; the one account balance drops by 500.00 |
| Customer pays 300.00 on a 250.00 balance | Balance −50.00 ("رصيد دائن"); the next on-account sale consumes it |
| Frozen account, cashier tries a charge | `409 ACCOUNT_FROZEN`; cash and card sales still allowed |
| "I never took that" | The charge row names the cashier, branch, receipt and the WhatsApp message sent at the time |
| Return of an item bought on account | `Return` entry credits the account by the paid share; no cash leaves the drawer |
| Account id of another tenant, or a statement link with a guessed id | `404 ACCOUNT_NOT_FOUND`; statements open only by a random token |
| Old notebook balances imported at go-live | One `Adjustment` entry per customer, `ReferenceType = 'Import'`, `ReferenceId` = that customer's import row id (not the importer's id, which would collide on the unique key), `CreatedBy` the importer; the cached balance is set by that entry only |
| Data at 100×: 50,000 accounts, 2M entries a year | Balance read from `CustomerAccounts` by primary key; statements keyset-paginated on `(TenantId, CustomerId, CreatedAt, Id)`; the freeze job runs set-based in batches of 1,000 |
| Twice / parallel: two tills charge one account at once, together over the limit | Both run the guarded `UPDATE`; the row lock serialises them and the second fails the `WHERE` → `409 CREDIT_LIMIT_EXCEEDED` |
| Twice / parallel: close retried after a timeout | Unique `(TenantId, 'PosOrder', OrderId, 'Charge')` absorbs it; the balance moves once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ChargeAccount(Tx: TTx, Ctx: TPosCtx, CustomerId: string, AmountMinor: bigint, OrderId: string, BusinessDate: string) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "too_small" }])
  if (!Ctx.Permissions.has("Pos.SellOnAccount")) throw new AppError("FORBIDDEN", 403)
  const [Entry] = await Tx.insert(CustomerLedgerEntries).values({ TenantId: Ctx.TenantId, CustomerId, BranchId: Ctx.BranchId, Kind: "Charge", AmountMinor, ReferenceType: "PosOrder", ReferenceId: OrderId, BusinessDate, CreatedBy: Ctx.UserId })
    .onConflictDoNothing().returning({ Id: CustomerLedgerEntries.Id })
  if (!Entry) return
  const [Acc] = await Tx.update(CustomerAccounts).set({ BalanceMinor: sql`${CustomerAccounts.BalanceMinor} + ${AmountMinor}` })
    .where(and(eq(CustomerAccounts.TenantId, Ctx.TenantId), eq(CustomerAccounts.CustomerId, CustomerId), eq(CustomerAccounts.Status, "Active"),
      sql`${CustomerAccounts.BalanceMinor} + ${AmountMinor} <= ${CustomerAccounts.CreditLimitMinor}`))
    .returning({ BalanceMinor: CustomerAccounts.BalanceMinor })
  if (!Acc) {
    const [Cur] = await Tx.select().from(CustomerAccounts).where(and(eq(CustomerAccounts.TenantId, Ctx.TenantId), eq(CustomerAccounts.CustomerId, CustomerId)))
    if (!Cur) throw new AppError("ACCOUNT_NOT_FOUND", 404)
    if (Cur.Status !== "Active") throw new AppError("ACCOUNT_FROZEN", 409)
    const Available = Cur.CreditLimitMinor > Cur.BalanceMinor ? Cur.CreditLimitMinor - Cur.BalanceMinor : 0n
    throw new AppError("CREDIT_LIMIT_EXCEEDED", 409, { AvailableMinor: String(Available) })
  }
  await Enqueue(Tx, Ctx.TenantId, "Customers.ChargeNotice", { CustomerId, EntryId: Entry.Id }, `ChargeNotice:${Entry.Id}`)
  return Acc
}

export async function ReceivePayment(Ctx: TPosCtx, CustomerId: string, AmountMinor: bigint, BusinessDate: string) {
  if (AmountMinor <= 0n) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "AmountMinor", Code: "too_small" }])
  return db.transaction(async (Tx) => {
    const [Entry] = await Tx.insert(CustomerLedgerEntries).values({ TenantId: Ctx.TenantId, CustomerId, BranchId: Ctx.BranchId, Kind: "Payment", AmountMinor: -AmountMinor, ReferenceType: "CustomerPayment", ReferenceId: Ctx.RequestKey, BusinessDate, CreatedBy: Ctx.UserId })
      .onConflictDoNothing().returning({ Id: CustomerLedgerEntries.Id })
    if (!Entry) return null
    const [Acc] = await Tx.update(CustomerAccounts).set({ BalanceMinor: sql`${CustomerAccounts.BalanceMinor} - ${AmountMinor}` })
      .where(and(eq(CustomerAccounts.TenantId, Ctx.TenantId), eq(CustomerAccounts.CustomerId, CustomerId), ne(CustomerAccounts.Status, "Closed")))
      .returning({ BalanceMinor: CustomerAccounts.BalanceMinor })
    if (!Acc) throw new AppError("ACCOUNT_NOT_FOUND", 404)
    await PostCash(Tx, Ctx.TenantId, Ctx.DrawerId, "PayIn", AmountMinor, { Type: "CustomerPayment", Id: Ctx.RequestKey }, Ctx.UserId)
    return Acc
  })
}
```

A thrown limit error rolls back the entry insert with the sale. `ReceivePayment` uses the request's idempotency key as `ReferenceId`: a retry finds the entry already there, returns `null` and the route answers with the stored result, so cash is collected once. A missing account throws after the insert, which rolls it back.

Other stacks: the same guarded relative update in any ORM; check the affected-row count where `RETURNING` is missing.

## Verify

- [ ] `[M]` 20 parallel on-account sales against one account never push the balance above the limit.
- [ ] `[M]` `SUM(AmountMinor)` per account equals `BalanceMinor` after a mixed concurrent test.
- [ ] `[S]` A payment at another branch lands on that branch's open shift and lowers the one balance.
- [ ] `[S]` Every charge produces exactly one notification row to the account's phone.
- [ ] `[A]` FIFO aging of a customer with charges and part payments matches a hand calculation.

## Pitfalls

- **A `Balance` column set from JS** → lost updates between tills → relative guarded update plus entry.
- **Customer chosen by typing a name** → charges on the wrong "أحمد محمد" → picked by phone or card.
- **Account payments recorded outside the drawer shift** → drawer over by the payment every night → `PayIn` on the shift.
- **No message to the customer on charge** → disputes with no evidence and cashier fraud → notify on every charge.

## Related

`domains/retail/pos-sale-flow.md` · `domains/restaurants/cash-drawer-shifts.md` · `domains/accounting/accounts-receivable.md` · `domains/fintech/credit-limits.md` · `domains/commerce/b2b-price-lists-credit-terms.md` · `domains/messaging/notifications.md` · `backend/data/concurrency.md`
