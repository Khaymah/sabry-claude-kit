# B2B requests for quotation

- **Situation:** a B2B marketplace where a business buyer posts a request for quotation ("طلب عرض سعر", RFQ) for items or a job, invited or matching vendors send priced quotes before a deadline, the buyer compares and awards all or some lines, sealed quotes, "best and final offer" round, "a vendor saw his competitor's price", two companies of the same owner quoting against each other, the vendor asking the buyer to deal outside the platform.
- **Skip when:** an internal purchasing department collecting quotes from its own suppliers with no marketplace in between (procurement); one seller quoting one customer (`domains/crm/quotes-approvals.md`); catalogue prices per buyer (`domains/commerce/b2b-price-lists-credit-terms.md`).
- **Decision:** a quote is an immutable versioned row per `(RfqId, Round, VendorId)` accepted only while the RFQ row (locked for the submission) is `Open` and the database's `now()` is before `ClosesAt`; competing vendors never see each other's quotes, a sealed RFQ shows the buyer prices only after `ClosesAt`, and an award converts the chosen quote lines into a marketplace order at the quoted prices exactly once per RFQ line, with commission resolved and stored at award. Deadlines, round rules and codes are defaults when the project has none; the deadline check in the write, sealed visibility on the server and one award per line are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Open RFQs, vendors quote whole RFQ, buyer awards one quote |
| Standard | Invited or category-matched vendors, sealed quotes, quote versions, line-level split awards, clarifications, linked-vendor rule |
| Advanced | Best-and-final rounds, reverse auctions, award approval chains, credit terms per buyer |

## Rules

### Minimum — always, never cut

- `Rfqs(Id, TenantId, BuyerAccountId, CategoryId, Status, Round, Visibility, Sealed, Currency, ClosesAt)`, `RfqLines(Id, TenantId, RfqId, Description, Quantity, Unit)`, `Quotes(Id, TenantId, RfqId, Round, VendorId, Version, Status, ValidUntil, TotalMinor)`, `QuoteLines(TenantId, QuoteId, RfqLineId, UnitPriceMinor, Quantity, LeadDays)`; statuses `Draft → Open → Closed → Awarded | Cancelled`, quotes `Submitted → Superseded | Withdrawn | Awarded | Lost`.
- Submitting locks the RFQ row (`FOR UPDATE`, with `TenantId`), checks `"Status" = 'Open' AND now() < "ClosesAt"` and the vendor's right to see it (public RFQ, or a `RfqInvites` row), then supersedes the vendor's previous version and inserts the new one; past the deadline → `409 RFQ_CLOSED`, whatever the closing job has done.
- One live quote per vendor per round: partial unique index `(TenantId, RfqId, Round, VendorId) WHERE "Status" = 'Submitted'`.
- Totals are computed on the server from the quote lines (`UnitPriceMinor × Quantity`, integer minor units, `backend/data/money.md`); every `RfqLineId` must belong to that RFQ and appear once; at most 500 lines, quantities 1 to 10^6, unit prices at most 10^11 minor units → else `400 VALIDATION_FAILED` with the line in `Details`.
- A vendor reads only its own quotes (`VendorId` from the session); another vendor's quote id, or an RFQ it was not invited to, → `404`. The buyer reads quotes only for its own `BuyerAccountId`.
- Sealed: before `ClosesAt` the buyer's view returns vendor count and names but `null` prices and totals, decided in SQL with `now()`; staff access to sealed prices is permission-checked and audited (`backend/data/audit-log.md`).
- Award is a guarded update per line: unique `(TenantId, RfqLineId)` in `RfqAwards`, the quote `Submitted` and `ValidUntil >= today` (Cairo); an expired quote → `409 QUOTE_EXPIRED`.

### Standard — adds

- Award creates the order from the stored `QuoteLines` (never re-priced), one `VendorOrders` row per awarded vendor (`domains/marketplace/multi-vendor-orders.md`), with commission per line from the rules at award time (`domains/marketplace/commissions.md`) and VAT per the vendor's registration (`domains/marketplace/marketplace-tax-invoicing.md`).
- Split award: each line goes to at most one vendor; partial quantities per line only if the owner enables it (then award rows carry `Quantity`, the unique key is dropped, and their sum is capped at the line's quantity under the RFQ row lock).
- Buyer contact details (phone, email, named person) stay hidden from vendors until award; clarifying questions go through the platform and the answer is published to every vendor on the RFQ with the asker anonymised.
- Linked vendors (shared owners, tax registration, payout bank account or verified phone) may hold only one live quote per RFQ: the second → `409 LINKED_VENDOR_ALREADY_QUOTED`; this blocks cover quotes that fake competition.
- Losing vendors are told "not selected" when the RFQ is awarded or closed; they never receive the winning price.
- A closing job sets `Closed` after `ClosesAt` for notifications only; an RFQ closed with no award for 30 days expires and its quotes become `Lost`.
- Quotes and messages are scanned for phone numbers, emails and "deal directly" offers before award (`domains/messaging/in-app-chat.md`); hits are masked and counted on the vendor.

### Advanced — adds

- Best-and-final round: the buyer opens `Round + 1` with a new `ClosesAt` for selected vendors; earlier rounds stay readable, only the last round is awardable.
- Reverse auction: vendors see their rank (not prices) and lower their own quote; each new version must be lower than their previous one, checked in the insert's transaction.
- Award above a buyer-set amount needs a second approver in the buyer company (`backend/workflows/approvals.md`); buying on credit terms follows `domains/commerce/b2b-price-lists-credit-terms.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Quote submitted at `ClosesAt` + 2 s, closing job not run | `409 RFQ_CLOSED`: the check is `now() < "ClosesAt"` on the locked row |
| Vendor sends version 2 while version 1 is open | Version 1 `Superseded`, version 2 `Submitted`; only version 2 is awardable |
| Buyer opens a sealed RFQ before the deadline | Vendor names and count; prices and totals `null` |
| Vendor B requests vendor A's quote id, or an invite-only RFQ it was not invited to | `404 QUOTE_NOT_FOUND` / `404 RFQ_NOT_FOUND` |
| Two companies with the same owner both quote | The second gets `409 LINKED_VENDOR_ALREADY_QUOTED` |
| Buyer awards a quote whose `ValidUntil` passed yesterday (Cairo) | `409 QUOTE_EXPIRED`; the buyer can ask the vendor to resubmit if the RFQ is reopened |
| Quote line with a `RfqLineId` from another RFQ, or the same line twice | `400 VALIDATION_FAILED` naming the line |
| Data at 100×: 20k open RFQs, 30k vendors browsing matches | Vendor feed reads `(TenantId, CategoryId, Status, ClosesAt)` with keyset pages of 30, invites via `(TenantId, VendorId, RfqId)`; quote comparison loads one RFQ's quotes, then their lines by index `(TenantId, QuoteId)` with `QuoteId = ANY(<those ids>)` (`QuoteLines` has no `RfqId`): two queries, not one per vendor |
| Twice / parallel: buyer double-clicks award on line 3 | Unique `(TenantId, RfqLineId)` on `RfqAwards`: one award, one order; the second gets `409 ALREADY_AWARDED` |
| Twice / parallel: vendor double-submits the same quote | The RFQ row lock serialises them; the second supersedes the first with identical lines; one live quote |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SubmitQuote(Ctx: TCtx & { VendorId: string }, RfqId: string, Lines: { RfqLineId: string; UnitPriceMinor: bigint; LeadDays: number }[], ValidUntil: string) {
  const { TenantId, VendorId } = Ctx
  if (Lines.length === 0 || Lines.length > 500 || new Set(Lines.map((L) => L.RfqLineId)).size !== Lines.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "invalid" }])
  if (Lines.some((L) => L.UnitPriceMinor < 0n || L.UnitPriceMinor > 100_000_000_000n || !Number.isInteger(L.LeadDays) || L.LeadDays < 0 || L.LeadDays > 365)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "out_of_range" }])
  const Linked = await LinkedVendorIds(TenantId, VendorId)
  return db.transaction(async (Tx) => {
    const [Rfq] = await Tx.select({ Round: Rfqs.Round, Open: sql<boolean>`${Rfqs.Status} = 'Open' AND now() < ${Rfqs.ClosesAt}` }).from(Rfqs)
      .where(and(eq(Rfqs.TenantId, TenantId), eq(Rfqs.Id, RfqId), or(eq(Rfqs.Visibility, "Public"),
        sql`EXISTS (SELECT 1 FROM "RfqInvites" I WHERE I."TenantId" = ${TenantId} AND I."RfqId" = ${RfqId} AND I."VendorId" = ${VendorId})`)))
      .for("update")
    if (!Rfq) throw new AppError("RFQ_NOT_FOUND", 404)
    if (!Rfq.Open) throw new AppError("RFQ_CLOSED", 409)
    if (Linked.length) {
      const [Other] = await Tx.select({ Id: Quotes.Id }).from(Quotes).where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.RfqId, RfqId), eq(Quotes.Status, "Submitted"), inArray(Quotes.VendorId, Linked))).limit(1)
      if (Other) throw new AppError("LINKED_VENDOR_ALREADY_QUOTED", 409)
    }
    const RfqLineRows = await Tx.select({ Id: RfqLines.Id, Quantity: RfqLines.Quantity }).from(RfqLines)
      .where(and(eq(RfqLines.TenantId, TenantId), eq(RfqLines.RfqId, RfqId), inArray(RfqLines.Id, Lines.map((L) => L.RfqLineId))))
    const Qty = new Map(RfqLineRows.map((R) => [R.Id, R.Quantity]))
    const Bad = Lines.findIndex((L) => !Qty.has(L.RfqLineId))
    if (Bad >= 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: `Lines.${Bad}.RfqLineId`, Code: "not_in_rfq" }])
    const Prev = await Tx.update(Quotes).set({ Status: "Superseded" })
      .where(and(eq(Quotes.TenantId, TenantId), eq(Quotes.RfqId, RfqId), eq(Quotes.Round, Rfq.Round), eq(Quotes.VendorId, VendorId), eq(Quotes.Status, "Submitted")))
      .returning({ Version: Quotes.Version })
    const TotalMinor = Lines.reduce((S, L) => S + L.UnitPriceMinor * BigInt(Qty.get(L.RfqLineId)!), 0n)
    const [Quote] = await Tx.insert(Quotes).values({ TenantId, RfqId, Round: Rfq.Round, VendorId, Version: (Prev[0]?.Version ?? 0) + 1, Status: "Submitted", ValidUntil, TotalMinor }).returning()
    await Tx.insert(QuoteLines).values(Lines.map((L) => ({ TenantId, QuoteId: Quote.Id, RfqLineId: L.RfqLineId, UnitPriceMinor: L.UnitPriceMinor, Quantity: Qty.get(L.RfqLineId)!, LeadDays: L.LeadDays })))
    return Quote
  })
}
```

The `Open` flag is computed by the database in the same statement that takes the lock, so the deadline uses one clock. `LinkedVendorIds` returns the other vendors that share any `IdentitySignals` hash (tax registration, owner's verified phone, payout account) with this vendor, the vendor-to-vendor form of `IsLinkedParty` in `security/promo-coupon-abuse.md` (one self-join on `(TenantId, Kind, ValueHash)`, `LIMIT 100`). Locking the RFQ row serialises submissions on one RFQ (a handful per minute), which also makes the linked-vendor check and the version number race-free. `ValidUntil` is validated at the edge as a Cairo date between today and 180 days ahead.

Other stacks: the same lock-check-insert in one short transaction.

## Verify

- [ ] `[M]` A quote one second after `ClosesAt` is rejected with the closing job stopped.
- [ ] `[M]` No vendor endpoint returns another vendor's quote; a sealed RFQ returns no prices to the buyer before `ClosesAt`.
- [ ] `[S]` Two parallel awards of one line create one order line.
- [ ] `[S]` A second quote from a linked vendor is refused.
- [ ] `[A]` Only the last round's quotes can be awarded.

## Pitfalls

- **Deadline enforced by hiding the button** → late quotes after seeing the market → `now() < "ClosesAt"` in the write.
- **Prices sent to the browser and hidden in the UI for sealed RFQs** → anyone reads them in dev tools → null them in SQL.
- **Order prices re-read from the vendor's catalogue at award** → buyer charged a different price than quoted → copy the quote lines.

## Related

`domains/marketplace/multi-vendor-orders.md` · `domains/marketplace/commissions.md` · `domains/marketplace/marketplace-tax-invoicing.md` · `domains/crm/quotes-approvals.md` · `domains/commerce/b2b-price-lists-credit-terms.md` · `backend/workflows/approvals.md` · `domains/messaging/in-app-chat.md` · `backend/data/audit-log.md`
