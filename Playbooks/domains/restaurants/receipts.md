# POS receipts and thermal printing

- **Situation:** customer receipts (فاتورة / ايصال) from a restaurant POS: receipt numbers per branch, reprints, Arabic text on 58/80 mm thermal printers (ESC/POS), mixed Arabic and English item names, QR codes, the Egyptian e-receipt, "العربي بيطلع مقلوب او علامات استفهام".
- **Skip when:** B2B tax invoices with ETA e-invoice submission: `domains/billing/vat-egypt.md`. This file covers B2C POS receipts and printing.
- **Decision:** a receipt number is assigned once, in the transaction that closes the order, from a counter row per branch (or a block reserved per device when offline), and stored on the order; the receipt is rendered from the order's stored snapshot, never the live menu, and printed as a raster image so Arabic shaping and right-to-left order never depend on the printer's code pages; every reprint is marked as a copy and counted. Numbering format, reset period and fiscal requirements the owner or the tax authority states win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch, one printer, receipts printed at close |
| Standard | Several branches and terminals, reprints, Arabic thermal printing, return receipts |
| Advanced | Offline terminals, fiscal e-receipt submission, receipts by SMS or WhatsApp link |

## Rules

### Minimum — always, never cut

- `ReceiptCounters (TenantId, BranchId, Period, Last)` with primary key `(TenantId, BranchId, Period)`; close runs `UPDATE … SET "Last" = "Last" + 1 … RETURNING "Last"` in its transaction; never `MAX(Number) + 1` (`domains/billing/vat-egypt.md`). `Orders.ReceiptNo` is unique per tenant.
- Number format default `<BranchCode>-<YYYY>-<Seq>` (e.g. `NC01-2026-000154`), reset yearly; the period is the business date's year in `Africa/Cairo`.
- A receipt shows only stored data: order lines with name and price snapshots, service, VAT, total, tenders, change, cashier, table, business date and closed time.
- Printing never blocks the close: the close commits, then a print job is queued (`backend/reliability/background-jobs.md`).

### Standard — adds

- Render the receipt to a bitmap at the printer's dot width (576 px for 80 mm, 384 px for 58 mm, 203 dpi) using an Arabic-capable font (Noto Naskh/Kufi Arabic, Cairo, Tajawal) with proper shaping and bidi, then send it as an ESC/POS raster image (`GS v 0`). Do not rely on code pages 864/1256 unless that exact printer model was tested.
- Layout: right-aligned Arabic, numbers kept left-to-right inside RTL lines (bidi isolation), prices right-aligned in a fixed column, long names wrapped to two lines, never truncated mid-word.
- Digits: Western digits by default (receipts are read by machines and accountants), Arabic-Indic only if the owner asks.
- Reprints: `ReceiptPrints (OrderId, Kind, PrintedBy, PrintedAt)`, `Kind` in `Original`, `Reprint`; a reprint is stamped "نسخة / COPY" with its count; reprints need a permission and are audited.
- A refund prints a return receipt with its own number from the same counter (or a separate return series if the owner wants) and the original receipt number (`domains/restaurants/voids-refunds.md`).
- Printer status: a job that fails retries with backoff; after 30 s the POS shows "printer offline" and offers another printer; a failed print never consumes a new number.

### Advanced — adds

- Offline numbering: each device reserves a block (`ReceiptBlocks (DeviceId, From, To)`) while online; offline closes take the next number from the block; unused numbers are reported as `Unused` when the block is returned, so gaps are explained (`domains/restaurants/offline-pos.md`).
- Egyptian e-receipt (ETA B2C): whether the business must submit, from which date, and the exact fields, signing, POS registration and QR content come from the current ETA e-receipt documentation and the owner's accountant, never from this file. The engineering shape that holds whatever the spec: the document is built from the stored snapshot, submitted by an idempotent background job keyed by the receipt's own id, the authority's response is stored raw with its status, and a rejected receipt is fixed and resubmitted, never dropped.
- A receipt link sent by SMS or WhatsApp carries a random 128-bit token stored hashed, never the order id or receipt number, expires (default 30 days) and shows no customer phone or card data.
- Keep e-receipt rules in a dated settings row (`FiscalRules (EffectiveFrom, Mode, Notes)`) so a rule change applies to receipts closed after its date only.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two terminals close orders in the same branch at the same moment | Counter row update serialises them: two consecutive numbers, no duplicates |
| Close transaction rolls back after taking a number | The counter update rolls back too; no gap |
| Printer out of paper mid-receipt | Job retried after paper change; the same receipt number prints, marked original only once |
| Cashier presses "print" three times | One original and two copies stamped "COPY 1", "COPY 2"; all audited |
| Item named `برجر Classic 250g` | Rendered with bidi isolation; the Latin and digits stay in reading order inside the Arabic line |
| Menu item renamed after the sale; customer asks for a reprint | Reprint shows the stored old name and price |
| Order closed at 00:20 on Jan 1 with the shift opened Dec 31 | Period from the business date: number in the old year's series |
| 58 mm printer and a 40-character Arabic name | Wrapped to two lines within 384 px; price column unaffected |
| E-receipt submission rejected by the authority | Receipt stays printed; submission marked `Rejected` with the raw response; staff fix and resubmit with the same receipt id |
| Cashier asks to reprint an order of another branch, or a guessed receipt link | Branch-scoped lookup returns `404`; receipt links are random tokens, so a sequential receipt number opens nothing |
| Data at 100×: 300 branches × 2,000 receipts a day | One counter row per branch per period, so no cross-branch contention; rendering happens in the print agent, not the API |
| Twice / parallel: close retried after a timeout | The order already has a number; the retry returns it and does not increment the counter |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function AssignReceiptNumber(Tx: TTx, TenantId: string, BranchId: string, OrderId: string, Period: number) {
  const [Existing] = await Tx.select({ ReceiptNo: Orders.ReceiptNo }).from(Orders)
    .where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId)))
  if (Existing?.ReceiptNo) return Existing.ReceiptNo
  const [Counter] = await Tx.insert(ReceiptCounters).values({ TenantId, BranchId, Period, Last: 1 })
    .onConflictDoUpdate({ target: [ReceiptCounters.TenantId, ReceiptCounters.BranchId, ReceiptCounters.Period], set: { Last: sql`${ReceiptCounters.Last} + 1` } })
    .returning({ Last: ReceiptCounters.Last })
  const [Branch] = await Tx.select({ Code: Branches.Code }).from(Branches).where(and(eq(Branches.TenantId, TenantId), eq(Branches.Id, BranchId)))
  const ReceiptNo = `${Branch.Code}-${Period}-${String(Counter.Last).padStart(6, "0")}`
  await Tx.update(Orders).set({ ReceiptNo }).where(and(eq(Orders.TenantId, TenantId), eq(Orders.Id, OrderId)))
  return ReceiptNo
}
```

Called inside the close transaction after the order row is locked. Rendering: draw the snapshot to a canvas (`@napi-rs/canvas` or a headless browser) at 576 px, threshold to 1-bit, send as raster.

## Verify

- [ ] `[M]` 50 parallel closes in one branch produce 50 consecutive numbers.
- [ ] `[M]` A rolled-back close leaves no gap.
- [ ] `[S]` A receipt with mixed Arabic, English and digits prints correctly on the target 58 mm and 80 mm printers (photo kept in the project).
- [ ] `[S]` Reprints are stamped and counted; a reprint after a menu rename shows the old name.
- [ ] `[A]` Offline block numbers never collide with online numbers; unused ones are reported.

## Pitfalls

- **Sending Arabic text to ESC/POS as UTF-8** → question marks or reversed, unjoined letters → raster image.
- **Numbering per terminal without a branch scope** → duplicate numbers across terminals → counter per branch or device blocks.
- **Printing before commit** → receipt for an order that rolled back → print from a queued job after commit.
- **Rendering from the live menu** → reprints don't match the original → stored snapshot.

## Related

`domains/billing/vat-egypt.md` · `domains/restaurants/pos-orders.md` · `domains/restaurants/voids-refunds.md` · `domains/restaurants/offline-pos.md` · `frontend/rtl-i18n.md` · `backend/reliability/background-jobs.md`
