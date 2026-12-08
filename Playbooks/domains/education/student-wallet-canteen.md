# Student wallet and canteen

- **Situation:** a prepaid student wallet for the school canteen or bookshop (محفظة الطالب، الكانتين), parents topping up online, by Fawry or at the accounts office, the child paying with a card or QR, a daily spending limit set by the parent, blocked items for allergies or sugary food, parents seeing what their child bought, a lost card, leftover balance when the student leaves.
- **Skip when:** the canteen takes cash only and the school keeps no balances for children.
- **Decision:** each student has one wallet built on `domains/fintech/wallets.md` (append-only ledger plus cached balance, conditional debit); a canteen sale locks that wallet, checks the guardian's blocked items and the daily limit against today's sale entries in the Cairo day, debits with the sale's own id as the idempotency key, and stores lines at the snapshotted price. Only linked guardians with `CanPayFees` fund it, and the money is refunded only to them. Limits, offline rules, refund rules and codes the owner or the project already uses win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Guardians top up at the office, canteen debits by student card, balance visible to guardians |
| Standard | Online and Fawry top-ups, daily limits, blocked items, purchase history, card blocking, low-balance notices, refunds on leaving |
| Advanced | Offline POS terminals with a small overdraft, several outlets (canteen, bookshop, uniforms), rotating QR in the student app instead of cards |

## Rules

### Minimum — always, never cut

- Who sees a wallet: the student (balance and own purchases), linked guardians with `CanPayFees` (`domains/education/parent-portal.md`), and staff with `Wallets.Manage`. The POS sees only the child's photo, first name and class and the answer approved or declined with a reason code; never the balance figure, history or why an item is blocked. Another child's wallet, or another school's, is `404`.
- Money in integer piasters (`backend/data/money.md`) through the wallet ledger: every change is a `LedgerEntries` row plus a conditional `Balance` update in one transaction; `Balance` is never set directly, including opening balances, which are entries with a reference.
- Cards carry a random token stored as a hash (`StudentCards(StudentId, TokenHash, Status: Active | Blocked)`), never the student code or national ID; a blocked or unknown card is `404 CARD_NOT_FOUND` at the POS.
- Sale input validated at the edge: client-generated `Id` (UUID), 1–20 distinct items, quantity 1–20 each; prices come from `CanteenItems` on the server, never from the terminal.
- Top-ups follow `domains/payments-egypt/gateway-checkout.md` or `domains/payments-egypt/fawry-reference-pay.md`: credited once per provider event through `ProcessedWebhooks`, after comparing amount and currency.

### Standard — adds

- Daily limit (`DailyLimitMinor` on the wallet, set by a guardian): the sum of today's sale entries in the Cairo day (`DayBounds`, `backend/data/time-zones.md`) plus this sale may not exceed it; read under the wallet lock, so two terminals cannot both pass. Over → `409 DAILY_LIMIT_REACHED`.
- Blocked items and categories per student (`BlockedItems(StudentId, ItemId null, CategoryId null, Reason)`) set by guardians or the nurse; a hit → `409 ITEM_BLOCKED`. Allergy reasons are visible to guardians, the nurse and admins only.
- Insufficient balance → `409 INSUFFICIENT_FUNDS`; the POS shows "declined, top-up needed" and nothing else.
- Same-day void by a canteen supervisor: a credit entry referencing the sale, which also removes it from the day's total; never a deleted sale.
- Low-balance notice to guardians with `CanReceiveNotifications` once per day per threshold crossing (`DedupeKey` `LowBalance:<WalletId>:<Day>`), carrying only the balance.
- Lost card: a guardian or admin blocks it (effective on the next scan), a new card is issued, the wallet is unchanged.
- Leaving school: the balance is refunded to a linked guardian (original method, bank transfer or cash with a receipt) as a debit entry, then the wallet is `Closed`. Moving money between siblings is a transfer by a guardian linked to both with `CanPayFees`.
- Stored value: keep the wallet closed-loop (school outlets only, no cash-out except the refund to guardians); whether any Central Bank e-money rule applies, and what happens to dormant balances, is for the owner's lawyer to confirm.

### Advanced — adds

- Offline terminals: sales queued with their UUIDs and synced in order; synced debits may take the balance down to `-OverdraftLimitMinor` (default 0, small when enabled) with the wallet's `CHECK ("Balance" >= -"OverdraftLimitMinor")`; online sales still require cover.
- Several outlets share the wallet; each outlet's sales carry `OutletId` for the accountant's revenue split.
- Rotating QR in the student app (short-lived signed code) instead of cloneable cards.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Limit 50.00 EGP, 45.00 spent today, sandwich 10.00 | `409 DAILY_LIMIT_REACHED`; nothing debited |
| Guardian blocked peanuts; child scans a peanut bar | `409 ITEM_BLOCKED`; the POS shows "not allowed" without the reason |
| Balance 8.00 EGP, juice 9.50 | `409 INSUFFICIENT_FUNDS`; the POS never shows the balance |
| POS times out and resends the same sale id | The second call finds the sale and returns it; one debit |
| The same card scanned at two terminals at once | Both lock the same wallet row; the second sees the first's debit in the balance and day total |
| Fawry top-up paid after the reference expired | Money arrived, so it is credited (`domains/payments-egypt/fawry-reference-pay.md`); a duplicate notification credits nothing |
| Guardian opens the wallet of a child they are not linked to, or without `CanPayFees`, or another school's | `404 NOT_FOUND` |
| Balances kept on paper before the system | Opening entries posted by a migration with the paper reference; totals reconciled before go-live |
| Student leaves in March with 230.00 EGP | 230.00 refunded to a linked guardian as an entry; wallet `Closed`; later scans of the card return `404 CARD_NOT_FOUND` |
| Data at 100×: 2,000 students buying in a 20-minute break at 6 terminals (about 2 sales/s) | Each sale: one card lookup by unique hash, one wallet row lock held for a few statements, a day-total read on `LedgerEntries (WalletId, CreatedAt)`, one conditional update and inserts; no balance recomputed from history |
| Twice / parallel: a guardian top-up lands while the child is paying | Both lock the wallet row in turn; the sale sees either the old or the new balance, never a lost update |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CanteenSale(Ctx: TCtx, Sale: { Id: string; CardToken: string; Lines: { ItemId: string; Quantity: number }[] }) {
  return db.transaction(async (Tx) => {
    const [Card] = await Tx.select({ StudentId: StudentCards.StudentId }).from(StudentCards)
      .where(and(eq(StudentCards.TenantId, Ctx.TenantId), eq(StudentCards.TokenHash, HashToken(Sale.CardToken)), eq(StudentCards.Status, "Active")))
    if (!Card) throw new AppError("CARD_NOT_FOUND", 404)
    const [W] = await Tx.select().from(Wallets)
      .where(and(eq(Wallets.TenantId, Ctx.TenantId), eq(Wallets.OwnerId, Card.StudentId), eq(Wallets.Status, "Active"))).for("update")
    if (!W) throw new AppError("CARD_NOT_FOUND", 404)
    const [Done] = await Tx.select({ Id: CanteenSales.Id, TotalMinor: CanteenSales.TotalMinor }).from(CanteenSales)
      .where(and(eq(CanteenSales.TenantId, Ctx.TenantId), eq(CanteenSales.Id, Sale.Id)))
    if (Done) return Done
    const ItemIds = Sale.Lines.map((L) => L.ItemId)
    const Items = await Tx.select({ Id: CanteenItems.Id, PriceMinor: CanteenItems.PriceMinor, CategoryId: CanteenItems.CategoryId }).from(CanteenItems)
      .where(and(eq(CanteenItems.TenantId, Ctx.TenantId), inArray(CanteenItems.Id, ItemIds), eq(CanteenItems.IsActive, true)))
    if (Items.length !== ItemIds.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "unknown_item" }])
    const [Blocked] = await Tx.select({ Id: BlockedItems.Id }).from(BlockedItems)
      .where(and(eq(BlockedItems.TenantId, Ctx.TenantId), eq(BlockedItems.StudentId, Card.StudentId),
        or(inArray(BlockedItems.ItemId, ItemIds), inArray(BlockedItems.CategoryId, Items.map((I) => I.CategoryId))))).limit(1)
    if (Blocked) throw new AppError("ITEM_BLOCKED", 409)
    const Price = new Map(Items.map((I) => [I.Id, I.PriceMinor]))
    const TotalMinor = Sale.Lines.reduce((Sum, L) => Sum + Price.get(L.ItemId)! * BigInt(L.Quantity), 0n)
    const { Start, End } = DayBounds(LocalToday(Ctx.Zone), Ctx.Zone)
    const [Today] = await Tx.select({ Minor: sql<string>`coalesce(-sum(${LedgerEntries.Amount}), 0)` }).from(LedgerEntries)
      .where(and(eq(LedgerEntries.TenantId, Ctx.TenantId), eq(LedgerEntries.WalletId, W.Id), inArray(LedgerEntries.Kind, ["CanteenSale", "CanteenVoid"]), gte(LedgerEntries.CreatedAt, Start), lt(LedgerEntries.CreatedAt, End)))
    if (BigInt(Today.Minor) + TotalMinor > W.DailyLimitMinor) throw new AppError("DAILY_LIMIT_REACHED", 409)
    const [Debited] = await Tx.update(Wallets).set({ Balance: sql`${Wallets.Balance} - ${TotalMinor}` })
      .where(and(eq(Wallets.TenantId, Ctx.TenantId), eq(Wallets.Id, W.Id), sql`${Wallets.Balance} - ${Wallets.Held} >= ${TotalMinor}`))
      .returning({ Balance: Wallets.Balance })
    if (!Debited) throw new AppError("INSUFFICIENT_FUNDS", 409)
    await Tx.insert(LedgerEntries).values({ TenantId: Ctx.TenantId, WalletId: W.Id, Kind: "CanteenSale", Amount: -TotalMinor, BalanceAfter: Debited.Balance, IdempotencyKey: `Sale:${Sale.Id}` })
    const [Row] = await Tx.insert(CanteenSales).values({ Id: Sale.Id, TenantId: Ctx.TenantId, StudentId: Card.StudentId, WalletId: W.Id, TotalMinor, CashierId: Ctx.UserId }).returning({ Id: CanteenSales.Id, TotalMinor: CanteenSales.TotalMinor })
    await Tx.insert(CanteenSaleLines).values(Sale.Lines.map((L) => ({ TenantId: Ctx.TenantId, SaleId: Sale.Id, ItemId: L.ItemId, Quantity: L.Quantity, UnitPriceMinor: Price.get(L.ItemId)! })))
    return Row
  })
}
```

The wallet lock comes before the "already done" check, so a retried sale waits for the first and then returns it. The day total nets sale debits against `CanteenVoid` credits (a void is a separate credit entry referencing the sale), so a voided sale frees its share of the limit while top-ups never raise it. `DayBounds` is from `backend/data/time-zones.md`, `LocalToday` from `backend/data/working-days-holidays-calendar.md`; `Kind` on `LedgerEntries` is this file's addition to the `domains/fintech/wallets.md` table. `inArray` handles the empty category list. Typechecked against drizzle-orm 0.45.

Other stacks: the same lock order (card, wallet, sale id) and conditional debit; never compute "can afford" in the POS.

## Verify

- [ ] `[M]` Two parallel sales on a wallet with balance for one leave one debit and one `INSUFFICIENT_FUNDS`.
- [ ] `[M]` A guardian without a link or `CanPayFees` gets 404 for the wallet and its top-up.
- [ ] `[S]` Sales across two terminals never exceed the daily limit for the Cairo day.
- [ ] `[S]` A blocked category refuses every item in it; the POS response carries no reason.
- [ ] `[S]` The nightly ledger check matches every wallet's `Balance` (`domains/fintech/wallets.md`).
- [ ] `[A]` Synced offline sales stop at the overdraft limit.

## Pitfalls

- **Price sent by the terminal** → a tampered POS sells at any price → server prices, snapshotted on lines.
- **Daily limit in a separate counter updated outside the debit** → limits drift after voids and retries → sum today's entries under the wallet lock.
- **Balance shown on the POS screen** → the queue behind the child sees it → approved or declined only.
- **Refund of a leaver's balance to "whoever asks"** → money to an unlinked adult → linked guardian with `CanPayFees` only.

## Related

`domains/fintech/wallets.md` · `domains/education/parent-portal.md` · `domains/payments-egypt/fawry-reference-pay.md` · `domains/payments-egypt/gateway-checkout.md` · `domains/restaurants/offline-pos.md` · `backend/data/time-zones.md` · `domains/education/fees-installments.md`
