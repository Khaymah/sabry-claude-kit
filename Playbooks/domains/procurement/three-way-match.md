# Three-way match (order, receipt, bill)

- **Situation:** paying a supplier only for what was ordered and actually received at the agreed price (مطابقة امر الشراء والاستلام والفاتورة): the bill says 100 units but 80 arrived, the bill price is 3% above the PO, freight that was never agreed, the same delivery billed twice on two invoices, a bill that arrives before the goods, "who released this payment?".
- **Skip when:** purchases without POs (expense claims, petty cash, utilities): two-way approval in `domains/accounting/accounts-payable.md` is enough; recording bills, payment runs and duplicate bill numbers stay in that file.
- **Decision:** each bill line references a PO line, and the bill can enter approval and payment only when every line matches: quantity within what was accepted and not yet billed (`AcceptedQuantity − ReturnedQuantity − BilledQuantity`), unit price at most the PO price plus the stated tolerance (default +2% and at most 500.00 EGP per line), same currency, VAT equal to the dated rate on the net, no unordered charges; a match consumes the billed quantity by a guarded relative update, so one receipt is never paid twice, and anything else holds the bill in `MatchException`. Tolerances, statuses and codes are defaults when the project has none and the owner's policy wins; never paying for unreceived quantity, the guarded consumption, integer money and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Goods bills against POs and receipts, quantity and price checks, hold on mismatch |
| Standard | Tolerances per supplier or category, automatic re-match on receipt, price-variance posting, overrides with approval, service acceptance |
| Advanced | Landed-cost charges matched to their own POs, foreign currency, e-invoices from the tax authority matched automatically |

## Rules

### Minimum — always, never cut

- `PurchaseOrderLines` (from `domains/inventory/purchase-orders-receiving.md`) gains `AcceptedQuantity` (raised by a receipt without inspection, or by the inspection decision in `domains/inventory/receiving-quality-inspection.md`) and `BilledQuantity`; goods awaiting inspection are not billable.
- `BillLines(Id, TenantId, BillId, PurchaseOrderLineId, Quantity, UnitPriceMinor, NetMinor, VatMinor, MatchStatus, PoUnitPriceMinor, VarianceMinor)`; the PO price is copied onto the line at match time, so a later PO edit never changes a matched result.
- Quantity rule: bill quantity ≤ accepted − returned − already billed for that PO line, with zero tolerance above; quantity exceptions are fixed only by a receipt or a supplier credit note, never by an override.
- Price rule: `UnitPriceMinor ≤ PoUnitPriceMinor + PoUnitPriceMinor × Bps / 10000` and the line's excess `≤ MaxLineExcessMinor`, integers only (`backend/data/money.md`); a lower price matches and its variance is recorded.
- The match and the consumption run in one transaction: lock the bill, lock its PO lines in id order, evaluate, then `UPDATE … SET "BilledQuantity" = "BilledQuantity" + $q WHERE … AND "BilledQuantity" + $q <= "AcceptedQuantity" - "ReturnedQuantity"`; a missed row rolls everything back to `MatchException`.
- A bill moves `Draft → PendingApproval` only with every line `Matched` or `Overridden`; approval and payment-run claims check it again in their guarded update → `409 MATCH_REQUIRED`.
- Bill, PO and supplier are loaded with `TenantId`; a bill line pointing at a PO line of another supplier or tenant → `400 VALIDATION_FAILED` on that line (never matched, never revealed).

### Standard — adds

- Tolerances are rows per tenant with optional supplier or category overrides (`MatchTolerances(TenantId, SupplierId?, CategoryId?, PriceBps, MaxLineExcessMinor)`), the most specific wins; values are the owner's, changes audited.
- VAT per line is checked against the dated rate on the bill date (`domains/billing/vat-egypt.md`), allowing one piaster of rounding per line; charges with no PO line (freight, packing) → `UnorderedCharge` exception unless a PO line covers them.
- A posted receipt or inspection decision enqueues a re-match of that PO's bills in `MatchException` for quantity (`backend/reliability/background-jobs.md`), keyed by the bill id so repeats collapse.
- Price overrides by `AP.OverrideMatch` with a reason: not the bill's creator, not the PO's buyer; an excess above the override limit goes through `backend/workflows/approvals.md`.
- The matched bill posts the PO-price value to inventory or GRNI and the difference to a purchase price variance account (`domains/inventory/inventory-valuation.md` decides where the variance lands under average cost).
- Services: an approved service acceptance (who confirmed the work, quantity or percentage) plays the role of the receipt and raises `AcceptedQuantity`; the acceptor is never the bill's approver.
- A supplier credit note against a matched line lowers `BilledQuantity` by a relative update in its posting transaction; a cancelled bill releases its consumption once.

### Advanced — adds

- Freight and customs bills match their own service POs and feed landed cost (`domains/accounting/landed-cost.md`).
- Foreign-currency POs match in the PO currency; exchange differences belong to payment, never to the price tolerance.
- Bills received as e-invoices are matched to the PO by the supplier's reference and pre-filled, then follow the same rules (`domains/accounting/e-invoice-egypt.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| PO 100, received 80, bill 100 | Line `QtyNotAvailable { Available: 80 }`, bill in `MatchException`; when the other 20 arrive, the re-match job matches it |
| PO 100 at 50.00, bill 100 at 50.90 (+1.8%), tolerance 2% / 500.00 | Price within 2%, excess 90.00 ≤ 500.00 → matched; 90.00 to price variance |
| Same price excess on 2,000 units (excess 1,800.00) | Over the 500.00 line cap → `PriceOverTolerance`; override with approval or supplier credit |
| Bill at a lower price than the PO | Matched; favourable variance recorded |
| Two bills from the same supplier for the same delivery, different numbers | First consumes the 80 accepted; the second finds 0 left → `QtyNotAvailable { Available: 0 }`; never paid twice |
| 30 of 80 rejected by inspection, bill for 80 | Billable 50 → `QtyNotAvailable { Available: 50 }`; resolved by a credit note for 30 or a bill for 50 |
| Goods returned to the supplier after the bill was matched | `ReturnedQuantity` rises; the next bill sees less available; the paid excess needs a debit note (`domains/accounting/credit-notes.md`) |
| PO buyer tries to override the price exception | `403 OVERRIDE_FORBIDDEN` |
| Freight 1,500.00 on the bill, not on the PO | `UnorderedCharge` exception |
| Bill line pointing to another tenant's or another supplier's PO line | Not joined, so the line count differs → `400 VALIDATION_FAILED`; nothing about the other tenant returned, the bill never matches without that line |
| Data at 100×: 50k bills a month, 20 lines each | One locked fetch of the PO lines per bill (ordered by id), one `UPDATE … FROM (VALUES …)` for the PO lines and one for the bill lines, no per-line round trip; re-match only bills in `MatchException` with a line on the received PO's lines, via `BillLines ("TenantId", "PurchaseOrderLineId")` and partial `Bills ("TenantId", "SupplierId") WHERE "Status" = 'MatchException'` |
| Twice / parallel: two bills for the same PO line matched at the same moment | PO line row locks plus the guarded update: the second sees the first's `BilledQuantity`; only what is left is matched |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TTolerance = { PriceBps: bigint; MaxLineExcessMinor: bigint }
type TLine = { Id: string; PoLineId: string; Quantity: number; UnitPriceMinor: bigint; Available: number; PoUnitPriceMinor: bigint; SameCurrency: boolean }

export function EvaluateLine(L: TLine, T: TTolerance) {
  if (!L.SameCurrency) return { Status: "CurrencyMismatch" as const }
  if (L.Quantity > L.Available) return { Status: "QtyNotAvailable" as const, Available: L.Available }
  const Ceiling = L.PoUnitPriceMinor + (L.PoUnitPriceMinor * T.PriceBps) / 10_000n
  const ExcessMinor = (L.UnitPriceMinor - L.PoUnitPriceMinor) * BigInt(L.Quantity)
  if (L.UnitPriceMinor > Ceiling || ExcessMinor > T.MaxLineExcessMinor) return { Status: "PriceOverTolerance" as const, ExcessMinor }
  return { Status: "Matched" as const, VarianceMinor: ExcessMinor }
}

export async function MatchBill(Tx: TTx, TenantId: string, BillId: string, T: TTolerance) {
  const [Bill] = await Tx.select({ Status: Bills.Status, Currency: Bills.Currency, SupplierId: Bills.SupplierId }).from(Bills)
    .where(and(eq(Bills.TenantId, TenantId), eq(Bills.Id, BillId))).for("update")
  if (!Bill) throw new AppError("BILL_NOT_FOUND", 404)
  if (Bill.Status !== "Draft" && Bill.Status !== "MatchException") throw new AppError("BILL_NOT_MATCHABLE", 409)
  const Rows = await Tx.execute<{ Id: string; PoLineId: string; Quantity: number; UnitPriceMinor: string; PoUnitPriceMinor: string; Available: number; Currency: string }>(sql`
    SELECT B."Id", P."Id" AS "PoLineId", B."Quantity", B."UnitPriceMinor"::text, P."UnitCostMinor"::text AS "PoUnitPriceMinor",
      P."AcceptedQuantity" - P."ReturnedQuantity" - P."BilledQuantity" AS "Available", O."Currency"
    FROM "BillLines" B
    JOIN "PurchaseOrderLines" P ON P."TenantId" = B."TenantId" AND P."Id" = B."PurchaseOrderLineId"
    JOIN "PurchaseOrders" O ON O."TenantId" = P."TenantId" AND O."Id" = P."PurchaseOrderId" AND O."SupplierId" = ${Bill.SupplierId}
    WHERE B."TenantId" = ${TenantId} AND B."BillId" = ${BillId}
    ORDER BY P."Id" FOR UPDATE OF P`)
  const [All] = await Tx.select({ N: sql<number>`count(*)::int` }).from(BillLines).where(and(eq(BillLines.TenantId, TenantId), eq(BillLines.BillId, BillId)))
  if (Rows.length !== All.N) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "po_line_not_found" }])
  const Used = new Map<string, number>()
  const Results = Rows.map((R) => {
    const Prior = Used.get(R.PoLineId) ?? 0
    Used.set(R.PoLineId, Prior + R.Quantity)
    const Line = { Id: R.Id, PoLineId: R.PoLineId, Quantity: R.Quantity, Available: R.Available - Prior, UnitPriceMinor: BigInt(R.UnitPriceMinor), PoUnitPriceMinor: BigInt(R.PoUnitPriceMinor), SameCurrency: R.Currency === Bill.Currency }
    return { R, E: EvaluateLine(Line, T) }
  })
  const Failed = Results.filter((X) => X.E.Status !== "Matched")
  if (Rows.length === 0 || Failed.length > 0) {
    await Tx.update(Bills).set({ Status: "MatchException" }).where(and(eq(Bills.TenantId, TenantId), eq(Bills.Id, BillId)))
    return { Matched: false, Exceptions: Failed.map((X) => ({ LineId: X.R.Id, ...X.E, ExcessMinor: "ExcessMinor" in X.E ? String(X.E.ExcessMinor) : undefined })) }
  }
  const Values = sql.join(Results.map((X) => sql`(${X.R.PoLineId}::uuid, ${X.R.Quantity}::int)`), sql`, `)
  const Consumed = await Tx.execute<{ Id: string }>(sql`
    UPDATE "PurchaseOrderLines" AS P SET "BilledQuantity" = P."BilledQuantity" + V."Q"
    FROM (SELECT "Id", sum("Q")::int AS "Q" FROM (VALUES ${Values}) AS X("Id", "Q") GROUP BY "Id") AS V
    WHERE P."TenantId" = ${TenantId} AND P."Id" = V."Id" AND P."BilledQuantity" + V."Q" <= P."AcceptedQuantity" - P."ReturnedQuantity"
    RETURNING P."Id"`)
  if (Consumed.length !== new Set(Results.map((X) => X.R.PoLineId)).size) throw new AppError("MATCH_RACE", 409)
  const Marks = sql.join(Results.map((X) => sql`(${X.R.Id}::uuid, ${X.R.PoUnitPriceMinor}::bigint, ${String("VarianceMinor" in X.E ? X.E.VarianceMinor : 0n)}::bigint)`), sql`, `)
  await Tx.execute(sql`
    UPDATE "BillLines" AS B SET "MatchStatus" = 'Matched', "PoUnitPriceMinor" = M."Po", "VarianceMinor" = M."Var"
    FROM (VALUES ${Marks}) AS M("Id", "Po", "Var") WHERE B."TenantId" = ${TenantId} AND B."Id" = M."Id"`)
  await Tx.update(Bills).set({ Status: "PendingApproval" }).where(and(eq(Bills.TenantId, TenantId), eq(Bills.Id, BillId)))
  return { Matched: true }
}
```

The bill row lock serialises matching of one bill and the PO line locks (in id order) serialise bills sharing lines; `FOR UPDATE OF P` returns the latest committed quantities after any wait. Two lines of one bill on the same PO line draw from one running `Available`; the grouped guarded update stays the last check, and `MATCH_RACE` (which should never fire under these locks) rolls the whole transaction back. VAT and unordered-charge checks run before this call. With bigint division, `PriceBps` rounds the ceiling down, never in the supplier's favour.

## Verify

- [ ] `[M]` A bill for more than the accepted quantity stays in `MatchException` and cannot enter a payment run (409).
- [ ] `[M]` Two parallel bills for the same 80 accepted units: billed quantity ends at 80.
- [ ] `[S]` Prices at exactly +2% and at +2% plus one piaster per unit fall on either side of the tolerance.
- [ ] `[S]` Posting the missing receipt re-matches the held bill without a user action.
- [ ] `[S]` The PO's buyer and the bill's creator cannot override.
- [ ] `[A]` A USD bill paid at a different rate shows an exchange difference, not a price exception.

## Pitfalls

- **Matching against ordered quantity** → paying for goods that never came → accepted minus returned minus billed.
- **Match result computed but quantity not consumed** → a second invoice for the same delivery matches too → guarded `BilledQuantity`.
- **Percentage-only tolerance** → small percentages on big lines pay thousands extra → add an absolute cap per line.
- **Overrides on quantity** → the control is gone → quantity is fixed by receipts or credit notes only.

## Related

`domains/accounting/accounts-payable.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/inventory/receiving-quality-inspection.md` · `domains/inventory/inventory-valuation.md` · `domains/procurement/approval-limits.md` · `backend/data/concurrency.md`
