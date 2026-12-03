# End of day: X and Z reports

- **Situation:** closing the day at a shop or branch (تقفيل اليوم / تقفيلة الكاشير): the X report mid-day, the Z report at close with sales, returns, VAT, tenders and cash over/short, Z numbers, reprints, "the Z report changed after we printed it", sales that synced from an offline till after the day was closed, "the daily report doesn't match the Z".
- **Skip when:** the shift itself (float, pay-ins, blind count, variance) is the question: `domains/restaurants/cash-drawer-shifts.md` owns it; this file covers only the day-close document built on those shifts.
- **Decision:** an X report is a read-only live aggregate that changes nothing; a Z report is generated once per branch and business date (or per till when the owner or the fiscal rules want one per device) after every shift of that date is closed and no basket is open, numbered from `DocumentCounters`, and stored as an immutable snapshot of totals computed in SQL from closed orders, refunds, payments and shift totals; anything that arrives later for that date is reported in the next Z's late section, never by changing the stored one. Sections, the per-branch or per-till choice and fiscal fields are the owner's and the tax authority's; the immutable snapshot and the closed-shifts precondition are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One till: Z with sales, refunds, tenders and the cash variance |
| Standard | Several tills and branches, VAT by rate, late offline sales, reprints marked COPY, reconciliation checks |
| Advanced | Fiscal per-device Z, e-receipt submission totals, head-office consolidation of hundreds of branches |

## Rules

### Minimum — always, never cut

- `ZReports (Id, TenantId, BranchId, DeviceId, BusinessDate, ZNumber, Totals jsonb, FirstReceiptNo, LastReceiptNo, GeneratedBy, CreatedAt, ReprintCount)` unique `(TenantId, BranchId, DeviceId, BusinessDate) NULLS NOT DISTINCT` (PG15+; `DeviceId` NULL = branch-level Z). Totals are strings of piasters.
- Generating requires `Pos.EndOfDay`, every `Shifts` row of the date in `Closed` or `PendingReview`, and no order in `Open` or `Suspended` → else `409 SHIFTS_OPEN` or `409 OPEN_BASKETS_EXIST` with the ids.
- A second generate for the same key returns the stored Z (`200`, same number); a stored Z is never updated except `ReprintCount`, and every reprint prints "COPY" and the count.
- The X report never shows a cashier the expected cash of his own open shift (blind close, `domains/restaurants/cash-drawer-shifts.md`); managers see it.
- Branch scope from the session (`backend/auth/scoped-access.md`); another branch's or tenant's Z id → `404 ZREPORT_NOT_FOUND`.

### Standard — adds

- Sections, each one aggregate query by `(TenantId, BranchId, BusinessDate)`: receipts count and first/last number; gross, line discounts, overrides (`domains/retail/price-override-permissions.md`), promotions, net sales; voids by stage; refunds posted that date (`domains/restaurants/voids-refunds.md`); VAT by rate from the stored line `TaxMinor`, sales and refunds apart; tenders net of change (cash, card, wallet, InstaPay, on account, gift card, layaway); cash: floats, cash sales, refunds, account payments and layaway deposits as separate pay-ins, pay-outs, drops, expected, counted, variance per shift.
- Invariant checked before saving: tenders net of change for sales = net sales; refunds by tender = refund total. A mismatch is saved with `Totals.Mismatch` and alerts; it is never "corrected" in the numbers.
- Late data: an offline order or refund whose `BusinessDate` already has a Z is counted in the next Z of that branch under `LateSales[{ BusinessDate, Count, NetMinor }]`; the old Z stays as printed. The live daily sales report includes late rows, so it may differ from the Z by exactly the late section (`backend/reporting/report-definitions.md`).
- Generation waits for registered tills to sync: a device whose last sync is older than its shift close → `409 DEVICES_NOT_SYNCED`, overridable by a manager with a reason stored on the Z.
- `ZNumber` from `NextNumber(Tx, TenantId, "Z:" + BranchCode, Year)` taken last; gaps never occur because failures roll back the counter.
- After the branch Z, new shifts open on the next business date; sales never land on a closed date except through the late section.

### Advanced — adds

- Per-device fiscal Z with the e-receipt counts submitted, accepted and pending (`domains/accounting/e-receipt-egypt.md`).
- Head office reads stored `ZReports` for consolidation; it never re-aggregates raw lines of 300 branches.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Manager presses "Z" while cashier 2's shift is open | `409 SHIFTS_OPEN` with that shift id; nothing numbered |
| A suspended basket from 21:40 still open | `409 OPEN_BASKETS_EXIST`; the job or a manager voids it first |
| Z printed, then reprinted twice | Same numbers and `ZNumber`; prints "COPY 1", "COPY 2"; `ReprintCount` 2 |
| Offline till syncs 3 sales for yesterday after yesterday's Z | Yesterday's Z unchanged; today's Z lists them under `LateSales` for yesterday's date |
| Refund today of a sale from last week | In today's Z as a refund; last week's Z unchanged |
| Shift in `PendingReview` (variance above threshold) | Z allowed; the variance is shown with the review flag |
| Cash sales 12,000.00 with 800.00 change in tenders | Cash tender net 11,200.00 matches the cash part of net sales; the drawer's expected uses the same net |
| Cashier calls the X report during his open shift | Sales and tender totals shown; expected cash hidden for his role |
| Z of another branch requested by id | `404 ZREPORT_NOT_FOUND` |
| Data at 100×: 300 branches, 2,000 receipts each a day | Each section is one grouped query on `(BranchId, BusinessDate, Status)` indexes, under 1 s per branch; head office sums stored Z rows, not lines |
| Twice / parallel: two managers press "Z" at once | An advisory lock on `(TenantId, BranchId, BusinessDate)` serialises them; the second gets the stored Z, one number used |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function GenerateZReport(Ctx: TPosCtx, BusinessDate: string, BranchCode: string) {
  if (!Ctx.Permissions.has("Pos.EndOfDay")) throw new AppError("FORBIDDEN", 403)
  return db.transaction(async (Tx) => {
    await Tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${Ctx.TenantId}:${Ctx.BranchId}:${BusinessDate}`}))`)
    const Key = and(eq(ZReports.TenantId, Ctx.TenantId), eq(ZReports.BranchId, Ctx.BranchId), isNull(ZReports.DeviceId), eq(ZReports.BusinessDate, BusinessDate))
    const [Existing] = await Tx.select().from(ZReports).where(Key)
    if (Existing) return Existing
    const Day = and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.BranchId, Ctx.BranchId), eq(Orders.BusinessDate, BusinessDate))
    const OpenShifts = await Tx.select({ Id: Shifts.Id }).from(Shifts)
      .where(and(eq(Shifts.TenantId, Ctx.TenantId), eq(Shifts.BranchId, Ctx.BranchId), eq(Shifts.BusinessDate, BusinessDate), eq(Shifts.Status, "Open")))
    if (OpenShifts.length) throw new AppError("SHIFTS_OPEN", 409, { ShiftIds: OpenShifts.map((S) => S.Id) })
    const OpenBaskets = await Tx.select({ Id: Orders.Id }).from(Orders).where(and(Day, inArray(Orders.Status, ["Open", "Suspended"]))).limit(50)
    if (OpenBaskets.length) throw new AppError("OPEN_BASKETS_EXIST", 409, { OrderIds: OpenBaskets.map((O) => O.Id) })
    const Big = (C: unknown) => sql<bigint>`COALESCE(SUM(${C}), 0)`.mapWith(BigInt)
    const [Sales] = await Tx.select({ Count: sql<number>`COUNT(*)`.mapWith(Number), Gross: Big(Orders.SubtotalMinor), Discount: Big(Orders.DiscountMinor), Net: Big(Orders.TotalMinor), Tax: Big(Orders.TaxMinor), First: sql<string>`MIN(${Orders.ReceiptNo})`, Last: sql<string>`MAX(${Orders.ReceiptNo})` })
      .from(Orders).where(and(Day, eq(Orders.Status, "Closed")))
    const VatByRate = await Tx.select({ VatBps: OrderLines.VatBps, Tax: Big(OrderLines.TaxMinor) }).from(OrderLines)
      .innerJoin(Orders, and(eq(Orders.Id, OrderLines.OrderId), eq(Orders.TenantId, OrderLines.TenantId)))
      .where(and(Day, eq(Orders.Status, "Closed"), eq(OrderLines.Status, "Active"))).groupBy(OrderLines.VatBps)
    const Tenders = await Tx.select({ Tender: Payments.Tender, Amount: Big(Payments.AmountMinor) }).from(Payments)
      .innerJoin(Orders, and(eq(Orders.Id, Payments.OrderId), eq(Orders.TenantId, Payments.TenantId)))
      .where(and(Day, eq(Orders.Status, "Closed"), eq(Payments.Status, "Approved"))).groupBy(Payments.Tender)
    const [Change] = await Tx.select({ Change: Big(Orders.ChangeMinor) }).from(Orders).where(and(Day, eq(Orders.Status, "Closed")))
    const [Refunded] = await Tx.select({ Amount: Big(Refunds.AmountMinor) }).from(Refunds)
      .innerJoin(Shifts, and(eq(Shifts.Id, Refunds.ShiftId), eq(Shifts.TenantId, Refunds.TenantId)))
      .where(and(eq(Refunds.TenantId, Ctx.TenantId), eq(Shifts.BranchId, Ctx.BranchId), eq(Refunds.BusinessDate, BusinessDate)))
    const TenderNet = Tenders.reduce((S, T) => S + T.Amount, 0n) - Change.Change
    const Totals = {
      Receipts: Sales.Count, GrossMinor: String(Sales.Gross), DiscountMinor: String(Sales.Discount), NetMinor: String(Sales.Net), TaxMinor: String(Sales.Tax),
      VatByRate: VatByRate.map((V) => ({ VatBps: String(V.VatBps), TaxMinor: String(V.Tax) })),
      Tenders: Tenders.map((T) => ({ Tender: T.Tender, AmountMinor: String(T.Tender === "Cash" ? T.Amount - Change.Change : T.Amount) })),
      RefundsMinor: String(Refunded.Amount), Mismatch: TenderNet !== Sales.Net,
    }
    const Seq = await NextNumber(Tx, Ctx.TenantId, `Z:${BranchCode}`, Number(BusinessDate.slice(0, 4)))
    const [Z] = await Tx.insert(ZReports).values({ TenantId: Ctx.TenantId, BranchId: Ctx.BranchId, BusinessDate, ZNumber: Seq, Totals, FirstReceiptNo: Sales.First, LastReceiptNo: Sales.Last, GeneratedBy: Ctx.UserId }).returning()
    if (Totals.Mismatch) await Enqueue(Tx, Ctx.TenantId, "Pos.ZMismatchAlert", { ZReportId: Z.Id }, `ZMismatch:${Z.Id}`)
    return Z
  })
}
```

The shift cash section (expected, counted, variance per shift) and the late-sales section are two more grouped queries of the same shape, left out for space. Refunds belong to the branch of the shift they were paid from, through the `ShiftId` that `voids-refunds.md` already stores, so `Refunds` needs no extra column. `MIN`/`MAX` on receipt numbers rely on the zero-padded `ReceiptNo` of `pos-sale-flow.md`.

Other stacks: the same snapshot table and precondition checks; never print a Z straight from a live query.

## Verify

- [ ] `[M]` A Z cannot be generated while any shift or basket of the date is open.
- [ ] `[M]` Generating twice returns one row and one `ZNumber`.
- [ ] `[S]` A late offline sale leaves the old Z identical and appears in the next one's late section.
- [ ] `[S]` Sum of VAT by rate equals the order tax total; tenders net of change equal net sales.
- [ ] `[A]` Head-office consolidation of 300 branches reads only `ZReports`.

## Pitfalls

- **Z printed from a live query** → reprints show different numbers after late syncs → stored snapshot.
- **Refunds subtracted from the original day** → yesterday's printed Z no longer matches → refunds by posting date.
- **Cash tender shown gross of change** → drawer looks short by the change every day → net of change.
- **Expected cash on the X report for cashiers** → blind close defeated → hide it by role.

## Related

`domains/restaurants/cash-drawer-shifts.md` · `domains/restaurants/voids-refunds.md` · `domains/retail/pos-sale-flow.md` · `domains/restaurants/offline-pos.md` · `domains/accounting/e-receipt-egypt.md` · `backend/reporting/report-definitions.md` · `backend/data/ids-and-numbers.md`
