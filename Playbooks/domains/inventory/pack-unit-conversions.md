# Pack and unit conversions in stock

- **Situation:** "فك كرتونة", breaking a carton into pieces when the carton and the piece are both stocked items, repacking a 25 kg sack into 1 kg bags ("تعبئة"), selling a piece when only cartons are on the shelf, the carton cost divided by 24 does not come out even, "the piece stock went negative but we have full cartons", wholesale sells sealed cartons and retail sells pieces.
- **Skip when:** the carton is only a unit of the same product (one stock in base units, carton = factor 24): that is `backend/data/units-of-measure.md` and needs no conversion document. Several different outputs from one input (cutting a carcass, kits): `domains/inventory/assembly-bom.md`.
- **Decision:** a pack is a unit of the same product by default; it becomes its own stocked variant only when the owner tracks sealed packs separately from loose units, and then every break or repack is a `Repacks` document that issues the input at its average (`IssueAtAverage`, `RepackOut`) and receives the output at exactly that issued cost (`ReceiveAtCost`, `RepackIn`) in one transaction, under a stored rule (`OutputPerInput`, `MaxLossBps`); a loss within tolerance is absorbed into the output's cost, a loss above it is refused until written off. Rule names, reasons and codes are defaults when the project has none; integer base units, movements instead of edits and value carried over unchanged are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Carton and piece are separate variants; staff break cartons by hand |
| Standard | Repack rules with loss tolerance, automatic break at the till, reports in packs plus pieces |
| Advanced | Bulk repacking with packaging consumed, catch-weight outputs, reverse repack (re-seal) |

## Rules

### Minimum — always, never cut

- Before creating a second variant for a pack, ask: is it physically different (sealed, own barcode, sold at a wholesale price)? If not, it is a `ProductUnits` row with a factor (`backend/data/units-of-measure.md`), never a second stock.
- A break never edits two quantities. It writes a `RepackOut` movement on the input and a `RepackIn` movement on the output, both `ReferenceType = 'Repack'`, `ReferenceId` = the repack id, in one transaction (`domains/inventory/stock-ledger.md`).
- The output's total cost is the input's issue cost, as one `bigint` (`TotalCostMinor`), never `UnitCost × Quantity` re-multiplied: 1 carton at 100.00 EGP into 24 pieces adds exactly 10,000 piasters to the piece variant's `ValueMinor`, and the per-piece average is derived later (`domains/inventory/inventory-valuation.md`). A repack makes no profit and no loss in the books.
- `RepackRules(TenantId, Id, InputVariantId, OutputVariantId, OutputPerInput, MaxLossBps, IsActive)`: `OutputPerInput` an integer 1–100,000, `MaxLossBps` 0–10,000, input ≠ output, unique `(TenantId, InputVariantId, OutputVariantId)`. The client sends the rule id and quantities, never a factor.
- Quantities are integers 1–1,000,000 in each variant's base unit; output above `InputQuantity × OutputPerInput` → `400 VALIDATION_FAILED`.
- Tenant and branch come from the session; a rule, variant or branch of another tenant or outside the user's branches → `404`.

### Standard — adds

- Loss: `Nominal = InputQuantity × OutputPerInput`; when `(Nominal − Output) × 10000 > Nominal × MaxLossBps` → `409 REPACK_LOSS_ABOVE_TOLERANCE`, nothing moves; a manager re-posts it with the loss above tolerance approved as a write-off (`domains/inventory/scrap-write-offs.md`), or a permitted role changes the rule. Within tolerance (25 kg sack → 24.8 kg of bags at 200 bps), the lost grams' cost stays in the output, which is the normal-loss treatment accountants expect; confirm with the owner's accountant.
- Automatic break at the till (owner setting per branch): when a sale needs pieces and pieces are short, the sale transaction first runs a repack of `ceil(Short ÷ OutputPerInput)` cartons, then sells; if the carton issue fails, the whole sale gets `409 OUT_OF_STOCK`. Never let the piece stock go negative because cartons exist.
- Lock both `StockLevels` rows in `ProductId` order before issuing, so a break (carton → piece) and a re-seal (piece → carton) of the same pair cannot deadlock (`backend/data/concurrency.md`).
- The repack id is client-generated (`Idempotency-Key`); `Repacks` has it as primary key, so a retry returns the first result and moves nothing (`backend/reliability/idempotency.md`).
- Stock screens show the pair together ("12 كرتونة + 7 قطعة") from the two variants' base quantities; never one invented total.
- Rules change by a new row (new factor = new rule, old one `IsActive = false`); posted repacks keep the factor they used.

### Advanced — adds

- Packaging (bags, labels) consumed per output unit is issued in the same transaction with `Reason = 'Consumption'` and added to the output's `TotalCostMinor`.
- Re-seal (pieces back into a carton) is its own rule in the other direction, with `MaxLossBps = 0`.
- Catch-weight outputs (cheese cut into pieces of varying weight) record pieces and grams per `backend/data/units-of-measure.md` Advanced.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Break 1 carton (cost 100.00) into 24 pieces | Piece `ValueMinor` + 10,000 exactly; carton `ValueMinor` − 10,000; first 23 piece issues cost 417 or 416 by the half-up average, the last takes the rest |
| Sack of 25,000 g into 24 bags of 1,000 g, rule 25 per sack, `MaxLossBps` 500 | Loss 400 bps ≤ 500: allowed; the 24 bags carry the sack's full cost |
| Same sack gives 23 bags (800 bps loss) | `409 REPACK_LOSS_ABOVE_TOLERANCE`; nothing moves until a manager approves the loss above 500 bps as a write-off |
| Output 26 bags from one sack of 25 | `400 VALIDATION_FAILED`, `Code: "too_big"`, `Params: { Max: 25 }` |
| Till sells 30 pieces, 10 pieces and 2 cartons of 24 in stock | One carton broken in the sale transaction, 30 sold, 4 pieces left; one `Repack` and one `Sale` reference |
| Till sells 60 pieces, 10 pieces and 1 carton in stock | `409 OUT_OF_STOCK`; no carton is broken, no partial sale |
| Supplier changes the carton to 20 while 5 old cartons of 24 are on hand | The old rule stays for those cartons until counted; the new carton is a new variant or a new rule picked by barcode; never one rule with an edited factor |
| Rule id of another tenant, or a branch outside the user's list | `404`; the rule is looked up with `TenantId` |
| Data at 100× (8,000 auto-breaks an hour at 300 tills) | Two primary-key row locks and four inserts per break; rules cached per request by id; no scan of movements |
| Twice / parallel: the same repack retried after a timeout | `Repacks` primary key conflict → the first result is returned; one `RepackOut`, one `RepackIn` |
| Twice / parallel: two tills auto-break the last carton | Both lock the carton row in order; the second sees 0 cartons and gets `409 OUT_OF_STOCK` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PostRepack(Tx: Tx, Ctx: Ctx, R: { RepackId: string; BranchId: string; RuleId: string; InputQuantity: number; OutputQuantity: number }) {
  if (!IsUuid(R.RepackId) || !IsUuid(R.RuleId) || [R.InputQuantity, R.OutputQuantity].some((Q) => !Number.isSafeInteger(Q) || Q <= 0 || Q > 1_000_000)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Quantity", Code: "out_of_range", Params: { Max: 1_000_000 } }])
  if (!Ctx.BranchIds.includes(R.BranchId)) throw new AppError("BRANCH_NOT_FOUND", 404)
  const [Rule] = await Tx.select({ InputVariantId: RepackRules.InputVariantId, OutputVariantId: RepackRules.OutputVariantId, OutputPerInput: RepackRules.OutputPerInput, MaxLossBps: RepackRules.MaxLossBps })
    .from(RepackRules).where(and(eq(RepackRules.TenantId, Ctx.TenantId), eq(RepackRules.Id, R.RuleId), eq(RepackRules.IsActive, true)))
  if (!Rule) throw new AppError("REPACK_RULE_NOT_FOUND", 404)
  const Nominal = R.InputQuantity * Rule.OutputPerInput
  if (R.OutputQuantity > Nominal) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OutputQuantity", Code: "too_big", Params: { Max: Nominal } }])
  if ((Nominal - R.OutputQuantity) * 10_000 > Nominal * Rule.MaxLossBps) throw new AppError("REPACK_LOSS_ABOVE_TOLERANCE", 409, { Nominal, MaxLossBps: Rule.MaxLossBps })
  const Fresh = await Tx.insert(Repacks).values({ Id: R.RepackId, TenantId: Ctx.TenantId, BranchId: R.BranchId, RuleId: R.RuleId, InputQuantity: R.InputQuantity, OutputQuantity: R.OutputQuantity, CreatedBy: Ctx.UserId })
    .onConflictDoNothing().returning({ Id: Repacks.Id })
  if (Fresh.length === 0) return { Replayed: true }
  await Tx.execute(sql`SELECT 1 FROM "StockLevels" WHERE "TenantId" = ${Ctx.TenantId} AND "BranchId" = ${R.BranchId}
    AND "ProductId" IN (${Rule.InputVariantId}, ${Rule.OutputVariantId}) ORDER BY "ProductId" FOR UPDATE`)
  const Ref = { TenantId: Ctx.TenantId, BranchId: R.BranchId, ReferenceType: "Repack", ReferenceId: R.RepackId, UserId: Ctx.UserId }
  const { TotalCostMinor } = await IssueAtAverage(Tx, { ...Ref, VariantId: Rule.InputVariantId, Quantity: R.InputQuantity, Reason: "RepackOut" })
  await ReceiveAtCost(Tx, { ...Ref, VariantId: Rule.OutputVariantId, Quantity: R.OutputQuantity, TotalCostMinor, Reason: "RepackIn" })
  return { Replayed: false, TotalCostMinor: String(TotalCostMinor) }
}
```

The caller opens the transaction (alone, or inside the sale for an automatic break). `IssueAtAverage` throws `409 OUT_OF_STOCK` when the input is short, which rolls back the `Repacks` row too. `Replayed: true` means nothing moved; the idempotency layer returns the first response's body (`backend/reliability/idempotency.md`). `Nominal × MaxLossBps` stays below 2^53 because both inputs are capped (10^6 × 10^5 × 10^4 = 10^15). `RepackRules.OutputPerInput` and `MaxLossBps` are `integer` columns.

Other stacks: ERPNext "Repack" stock entries and Odoo "unbuild"/"repack" do the same pairing; keep their valuation so the output takes the input's cost.

## Verify

- [ ] `[M]` Break 1 carton at 100.00 into 24: piece value rises by exactly 10,000, carton value falls by exactly the issue cost; company value unchanged.
- [ ] `[M]` A repack with a rule id of another tenant returns 404 and writes nothing.
- [ ] `[S]` Retrying the same repack id moves stock once.
- [ ] `[S]` A sale of 30 pieces with 10 loose pieces breaks one carton inside the sale transaction; a failing sale leaves the carton unbroken.
- [ ] `[S]` Break and re-seal of the same pair in parallel, 100 times: no deadlock.
- [ ] `[A]` Packaging consumed is included in the output's cost.

## Pitfalls

- **Carton and piece as two variants with no conversion document** → staff "fix" both counts by hand, ledger and shelf drift → a `Repack` with paired movements.
- **Output cost = rounded unit cost × quantity** → piastres appear or vanish on every break → carry the issued total.
- **Auto-break that lets pieces go negative "because cartons exist"** → valuation and counts break → break first, in the same transaction.
- **Editing a rule's factor** → past repacks and open stock reinterpreted → new rule row.

## Related

`backend/data/units-of-measure.md` · `domains/inventory/stock-ledger.md` · `domains/inventory/inventory-valuation.md` · `domains/inventory/assembly-bom.md` · `domains/inventory/scrap-write-offs.md` · `backend/data/concurrency.md` · `backend/reliability/idempotency.md`
