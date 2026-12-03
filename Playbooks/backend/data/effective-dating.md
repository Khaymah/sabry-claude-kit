# Effective-dated values

- **Situation:** "the new price starts on the 1st of next month", salary or allowance changes from a date, commission or tax rates by period, rent increases, a supplier price list valid until a date, "what was the price on 15 March", scheduling a change ahead, two periods overlapping, a report using today's rate for last year's sales.
- **Skip when:** the value only ever changes now and the past is never asked about (a display setting). Full snapshots of a document's content: `backend/data/versioned-records-history.md`. Legal rates such as VAT or income tax brackets: the domain file owns the table (`domains/billing/vat-egypt.md`, `domains/hr/income-tax-egypt.md`); this file gives the mechanics.
- **Decision:** a value that changes on a known date is a set of rows per key with `ValidFrom date` and nullable `ValidTo date` (half-open `[ValidFrom, ValidTo)`, `NULL` = open-ended), kept non-overlapping by an exclusion constraint; reads are "as of" a business date in the tenant's zone; a change is a new row that closes the covering row in the same transaction under a lock on the key's parent; rows already used by issued documents are never edited, and the documents store the value they used. Names, codes and the retroactive policy are defaults when the project has none; non-overlap in the database, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One value per key scheduled ahead (a price from a date); as-of reads |
| Standard | Several keys and rates, retroactive corrections, reports that must use the value valid at the time |
| Advanced | Bitemporal questions ("what did we believe on 1 April about March"), approvals before a change takes effect |

## Rules

### Minimum — always, never cut

- `ValidFrom date NOT NULL`, `ValidTo date NULL`, `CHECK ("ValidTo" IS NULL OR "ValidTo" > "ValidFrom")`. Business dates are `date` in the tenant's zone (`backend/data/time-zones.md`), not `timestamptz`; a change that starts at a specific instant uses `tstzrange` instead, with the same rules.
- `CREATE EXTENSION btree_gist` and `EXCLUDE USING gist ("TenantId" WITH =, "ProductId" WITH =, daterange("ValidFrom", "ValidTo", '[)') WITH &&)`: overlap is impossible whatever the code does. Drizzle Kit does not generate exclusion constraints; they go in a hand-written migration.
- As-of read: `"ValidFrom" <= $D AND ("ValidTo" IS NULL OR "ValidTo" > $D)`. "Today" is the tenant's local date, not the server's UTC date.
- Every document that used a dated value (order line, payslip, invoice, commission) stores the value itself (and the row id when useful); it is never recomputed from the table later (`backend/data/money.md`).
- Inputs: `ValidFrom` a valid calendar date, not more than 5 years ahead; the amount per its own rules. Bad input → `400 VALIDATION_FAILED` with `Details`.
- The key (product, employee) is loaded with `TenantId`; another tenant's id → `404`.

### Standard — adds

- Scheduling a change locks the key's parent row (`SELECT … FOR UPDATE` on the product), finds the row covering `NewFrom`, sets its `ValidTo = NewFrom`, and inserts the new row with `ValidTo` = the covering row's old `ValidTo`; inserting between two future rows therefore needs no special case.
- A new row starting on the same date as an existing future row replaces that row's value (an edit of the schedule); one starting before the tenant's local today is a retroactive change (today itself is not: orders already placed today stored their own price).
- Retroactive changes (`NewFrom` before today) need a permission and a reason, are audited (`backend/data/audit-log.md`), and never touch documents already issued; affected open drafts are listed for the user.
- Deleting a future row merges its period into the previous row (`previous.ValidTo = deleted.ValidTo`) in the same transaction; rows that have started are never deleted.
- An exclusion violation (`23P01`) maps to `409 PERIOD_OVERLAP`.
- Reports read the value valid on each fact's own date (join on the range), not today's value.

### Advanced — adds

- Bitemporal: add `RecordedAt` / `SupersededAt` (`tstzrange`) so a correction keeps what was believed before; "as known on" queries filter on both ranges.
- Changes needing approval are rows with `Status = 'Pending'` excluded from the constraint (`WHERE ("Status" = 'Active')` on the exclusion) until approved (`backend/workflows/approvals.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Price 100 open-ended; new price 120 from 2027-03-01 | Old row closed at `ValidTo = 2027-03-01`; new row `[2027-03-01, NULL)`; an order on 28 Feb uses 100, on 1 March uses 120 |
| Order at 00:20 Africa/Cairo on 1 March (22:20 UTC on 28 February) | "Today" is the tenant's local date 1 March: price 120 |
| Rows `[Jan, Mar)`, `[Mar, NULL)`; new value from Feb 1 | `[Jan, Feb)`, `[Feb, Mar)` new, `[Mar, NULL)` unchanged |
| New value from 2026-11-01 when today is 2026-12-03 | Retroactive: `403` without the permission; with it, applied, audited, issued invoices untouched |
| Delete the scheduled March row | February's row extends to the March row's old end (open-ended); no gap |
| Two admins schedule different prices for the same product at the same moment | The product row lock serialises them; the second sees the first's row; if both use the same date the second replaces the value it just saw and the audit shows both |
| A bug inserts an overlapping row directly | The exclusion constraint rejects it: `409 PERIOD_OVERLAP`, no double price |
| `ValidFrom: "2027-02-30"` or 2040-01-01 | `400 VALIDATION_FAILED`, `Details` on `ValidFrom`; nothing written |
| Attacker: tenant B schedules a price on tenant A's `ProductId` | Product lookup with `TenantId` fails → `404 PRODUCT_NOT_FOUND`; nothing inserted |
| Data at 100×: 200k products × 30 periods, price list page of 50 products as of a date | One query: `DISTINCT ON ("ProductId")` over `inArray` ids with the range condition, served by `("TenantId", "ProductId", "ValidFrom" DESC)`; never one query per product |
| Twice / parallel: the same schedule request retried | Same date and value: the covering row already starts on `NewFrom` with that value → no change, `200` |

## Example — Standard, Bun + Hono + Drizzle

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE "ProductPrices" ADD CONSTRAINT "ProductPricesNoOverlap"
  EXCLUDE USING gist ("TenantId" WITH =, "ProductId" WITH =, daterange("ValidFrom", "ValidTo", '[)') WITH &&);
CREATE INDEX "ProductPricesAsOf" ON "ProductPrices" ("TenantId", "ProductId", "ValidFrom" DESC);
```

```ts
export const LocalToday = (Zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: Zone }).format(new Date())

export async function SchedulePrice(TenantId: string, Zone: string, ProductId: string, NewFrom: string, PriceMinor: bigint, CanBackdate: boolean) {
  if (NewFrom < LocalToday(Zone) && !CanBackdate) throw new AppError("PERIOD_IN_PAST", 403)
  return db.transaction(async (Tx) => {
    const [Product] = await Tx.select({ Id: Products.Id }).from(Products)
      .where(and(eq(Products.TenantId, TenantId), eq(Products.Id, ProductId), NotDeleted(Products))).for("update")
    if (!Product) throw new AppError("PRODUCT_NOT_FOUND", 404)
    const Key = and(eq(ProductPrices.TenantId, TenantId), eq(ProductPrices.ProductId, ProductId))
    const [Covering] = await Tx.select().from(ProductPrices)
      .where(and(Key, lte(ProductPrices.ValidFrom, NewFrom), or(isNull(ProductPrices.ValidTo), gt(ProductPrices.ValidTo, NewFrom))))
    if (Covering?.ValidFrom === NewFrom) {
      await Tx.update(ProductPrices).set({ PriceMinor }).where(and(Key, eq(ProductPrices.Id, Covering.Id)))
      return
    }
    const [Next] = Covering ? [] : await Tx.select({ ValidFrom: ProductPrices.ValidFrom }).from(ProductPrices)
      .where(and(Key, gt(ProductPrices.ValidFrom, NewFrom))).orderBy(asc(ProductPrices.ValidFrom)).limit(1)
    if (Covering) await Tx.update(ProductPrices).set({ ValidTo: NewFrom }).where(and(Key, eq(ProductPrices.Id, Covering.Id)))
    await Tx.insert(ProductPrices).values({ TenantId, ProductId, ValidFrom: NewFrom, ValidTo: Covering ? Covering.ValidTo : Next?.ValidFrom ?? null, PriceMinor })
  })
}

export const PricesAsOf = (TenantId: string, ProductIds: string[], Day: string) =>
  db.selectDistinctOn([ProductPrices.ProductId], { ProductId: ProductPrices.ProductId, PriceMinor: ProductPrices.PriceMinor })
    .from(ProductPrices)
    .where(and(eq(ProductPrices.TenantId, TenantId), inArray(ProductPrices.ProductId, ProductIds),
      lte(ProductPrices.ValidFrom, Day), or(isNull(ProductPrices.ValidTo), gt(ProductPrices.ValidTo, Day))))
    .orderBy(ProductPrices.ProductId, desc(ProductPrices.ValidFrom))
```

`ValidFrom`/`ValidTo` are `date(…, { mode: "string" })`, so `YYYY-MM-DD` strings compare correctly; the route validates `NewFrom` as a real calendar date at most 5 years ahead and `ProductIds` as at most 100 ids. Changing a started row's value is the same function with `CanBackdate` and an audit row. The transaction helper maps `23P01` to `409 PERIOD_OVERLAP`. `Zone` is the tenant's zone, never a fixed offset.

Other stacks: the same SQL from Prisma `$queryRaw`; Laravel with `lockForUpdate()` on the product.

## Verify

- [ ] `[M]` Inserting an overlapping row by hand fails with the exclusion constraint.
- [ ] `[M]` An order at 00:20 Cairo on the change date uses the new price.
- [ ] `[S]` Scheduling between two future rows leaves no gap and no overlap; deleting a future row closes the gap.
- [ ] `[S]` An issued invoice keeps its price after a retroactive change.
- [ ] `[A]` A pending change is ignored by as-of reads until approved.

## Pitfalls

- **Inclusive `ValidTo` (`<= ValidTo`)** → two prices valid on the change day → half-open ranges everywhere.
- **"Today" from `new Date()` in UTC** → the new price starts two or three hours late in Cairo → tenant local date.
- **Updating the current price in place** → past orders and reports change → new row, documents store their value.
- **Overlap prevented only in code** → a race or a script creates two prices → exclusion constraint.

## Related

`backend/data/time-zones.md` · `backend/data/money.md` · `backend/data/concurrency.md` · `backend/data/versioned-records-history.md` · `backend/data/audit-log.md` · `domains/logistics/zones-pricing.md`
