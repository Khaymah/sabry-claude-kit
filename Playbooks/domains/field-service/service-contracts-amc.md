# Service contracts and AMC

- **Situation:** annual maintenance contracts (عقد صيانة سنوي) for air conditioners, elevators, generators, water plants or office equipment: which assets are covered, labour-only vs parts-and-labour vs comprehensive, 4 preventive visits a year, a limit on breakdown calls, a parts cap, consumables excluded (فريون، فلاتر), assets added mid-year, billing quarterly in advance, renewal with a price increase, "is this call free or chargeable?".
- **Skip when:** one-off chargeable repairs only; the manufacturer's product warranty (`domains/field-service/warranty-claims.md`); software subscriptions (`domains/billing/subscriptions.md`).
- **Decision:** a contract is a dated document listing covered assets as `ContractAssets` rows (one active contract per asset per date, exclusion constraint) with its terms snapshotted; coverage of a work order is decided once at creation for the work order's local date and stored on it, breakdown calls are counted by a guarded increment against the limit with one usage row per work order, parts are covered under the contract row lock up to the cap with the excess split to the customer, and preventive visits are generated rows unique per `(TenantId, ContractId, AssetId, DueOn)`. Terms, codes and the cancellation formula are the owner's when stated and defaults otherwise; the stored coverage, the guarded counters and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A list of contracts with dates and assets; staff check coverage by hand |
| Standard | Coverage decided by the system, call limits, parts caps, preventive schedule, billing schedule |
| Advanced | SLA penalties, multi-site corporate contracts, price escalation, revenue recognition |

## Rules

### Minimum — always, never cut

- `ServiceContracts (TenantId, Number, CustomerId, Kind, Status, StartsOn, EndsOn, BreakdownCallsLimit, BreakdownCallsUsed, PartsCapMinor, PartsUsedMinor, ExcludedCategories, Version)` with inclusive local `date`s; terms are copied from the template at signing and never follow later template edits.
- `ContractAssets (TenantId, ContractId, AssetId, FromDate, ToDate, Status)` with `EXCLUDE USING gist ("TenantId" WITH =, "AssetId" WITH =, daterange("FromDate", "ToDate", '[]') WITH &&) WHERE ("Status" = 'Active')`; `23P01` → `409 ASSET_ALREADY_UNDER_CONTRACT`.
- An asset joins a contract only if it belongs to the contract's customer (both loaded with `TenantId`); otherwise `404 ASSET_NOT_FOUND`.
- Coverage (`Contract`, `ContractOverLimit`, `Warranty`, `Chargeable`) and `ContractId` are stored on the work order when it is created, for its reported local date (`Africa/Cairo`); later contract edits never change a past work order.
- Breakdown calls: `UPDATE … SET "BreakdownCallsUsed" = "BreakdownCallsUsed" + 1 WHERE "BreakdownCallsLimit" IS NULL OR "BreakdownCallsUsed" < "BreakdownCallsLimit" RETURNING`, plus a `ContractUsage` row unique per `(TenantId, Kind, ReferenceId)`; no row → `ContractOverLimit`, charged at the contract's extra-call rate.
- Preventive visits are not breakdown calls and never consume the limit.

### Standard — adds

- Parts: `LabourOnly` or a category in `ExcludedCategories` → the customer pays the part; otherwise the contract row is locked (`FOR UPDATE`), the covered amount is `min(cost, cap − used)` (all of it when there is no cap), `PartsUsedMinor` rises by it, and any excess becomes a chargeable line on the work order.
- Preventive schedule: at activation, `PmPerYear` visits per asset spread evenly from `StartsOn` (4 a year → every 3 months), inserted as `PmVisits (ContractId, AssetId, DueOn)` with `ON CONFLICT DO NOTHING`; a daily job opens the work order 7 days before `DueOn` and links it, once.
- An asset added mid-term gets coverage from its `FromDate`, a prorated price (price × remaining days ÷ contract days, floored) and its own remaining preventive visits.
- Billing schedule rows unique per `(TenantId, ContractId, PeriodStart)`; contract revenue is deferred and recognised over the term (`domains/accounting/deferred-revenue-recognition.md`); VAT follows `domains/billing/vat-egypt.md`.
- Expiry: no midnight status flip is needed for coverage (dates decide); a job lists contracts ending in 30 days for renewal offers.
- Renewal is a new contract with its own number, linked to the previous one, with the owner's escalation rate; comprehensive renewal of old equipment may require an inspection visit first.
- Cancellation mid-term (default): refund = price × unused days ÷ total days − value of services delivered beyond the pro-rata share at list price, never below zero (`domains/billing/refunds.md`).

### Advanced — adds

- SLA terms (response, restore per priority) live on the contract and drive the clocks of `domains/field-service/sla-response-times.md`; penalties become credit notes at month end (`domains/accounting/credit-notes.md`).
- Corporate contracts across many sites carry per-site asset lists and one billing account.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Contract allows 12 breakdown calls, 12 used, a 13th comes in | `ContractOverLimit`; the call-out and labour are charged at the extra-call rate |
| Two calls for the last included call created at the same moment | The guarded increment passes once; the other work order is `ContractOverLimit` |
| Comprehensive, cap 20,000 EGP, 18,500 used, compressor 4,000 EGP | 1,500 EGP covered, 2,500 EGP on a chargeable line |
| Gas refill on a contract excluding `Refrigerant` | Customer pays the refill; labour still covered |
| Work order reported 2026-12-31 23:30 Cairo, contract ends 2026-12-31 | Covered (local date); reported 00:10 on 1 January → `Chargeable` |
| Asset added on day 100 of a 365-day, 10,000 EGP-per-asset contract | Price 10,000 × 266 ÷ 365 = 7,287.67 EGP; preventive visits only for the remaining quarters |
| Same asset added to a second active contract for overlapping dates | `409 ASSET_ALREADY_UNDER_CONTRACT` |
| Preventive generation job runs twice or crashes midway | Unique `(TenantId, ContractId, AssetId, DueOn)`: rerun inserts only what is missing |
| Another tenant's contract id or an asset of a different customer | `404 CONTRACT_NOT_FOUND` / `404 ASSET_NOT_FOUND` |
| Data at 100×: 20k contracts, 300k covered assets, coverage check on every new work order | One indexed lookup on the gist index of `ContractAssets` by asset and date, then one guarded update; no scan of contracts |
| Twice / parallel: a retried work-order creation resolves coverage again | The usage row's unique key `(TenantId, Kind, ReferenceId)` fails the second attempt and rolls back its increment; the call is counted once, and the creation's `Idempotency-Key` returns the first work order |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ResolveCoverage(Tx: TTx, TenantId: string, AssetId: string, WorkOrderId: string, Day: string) {
  const [C] = await Tx.select({ Id: ServiceContracts.Id }).from(ContractAssets)
    .innerJoin(ServiceContracts, and(eq(ServiceContracts.TenantId, ContractAssets.TenantId), eq(ServiceContracts.Id, ContractAssets.ContractId)))
    .where(and(eq(ContractAssets.TenantId, TenantId), eq(ContractAssets.AssetId, AssetId), eq(ContractAssets.Status, "Active"),
      lte(ContractAssets.FromDate, Day), gte(ContractAssets.ToDate, Day), eq(ServiceContracts.Status, "Active")))
  if (!C) return { Coverage: "Chargeable", ContractId: null }
  const Counted = await Tx.update(ServiceContracts).set({ BreakdownCallsUsed: sql`${ServiceContracts.BreakdownCallsUsed} + 1` })
    .where(and(eq(ServiceContracts.TenantId, TenantId), eq(ServiceContracts.Id, C.Id),
      or(isNull(ServiceContracts.BreakdownCallsLimit), lt(ServiceContracts.BreakdownCallsUsed, ServiceContracts.BreakdownCallsLimit))))
    .returning({ Id: ServiceContracts.Id })
  if (!Counted.length) return { Coverage: "ContractOverLimit", ContractId: C.Id }
  await Tx.insert(ContractUsage).values({ TenantId, ContractId: C.Id, Kind: "BreakdownCall", ReferenceId: WorkOrderId, AmountMinor: 0n })
  return { Coverage: "Contract", ContractId: C.Id }
}

export async function CoverPart(Tx: TTx, TenantId: string, ContractId: string, Part: { Category: string; CostMinor: bigint; UsageId: string }) {
  const [K] = await Tx.select().from(ServiceContracts).where(and(eq(ServiceContracts.TenantId, TenantId), eq(ServiceContracts.Id, ContractId))).for("update")
  if (!K) throw new AppError("CONTRACT_NOT_FOUND", 404)
  if (K.Kind === "LabourOnly" || K.ExcludedCategories.includes(Part.Category)) return { CoveredMinor: 0n, CustomerMinor: Part.CostMinor }
  const Room = K.PartsCapMinor === null ? Part.CostMinor : K.PartsCapMinor - K.PartsUsedMinor
  const Covered = Room <= 0n ? 0n : Room < Part.CostMinor ? Room : Part.CostMinor
  if (Covered > 0n) {
    await Tx.update(ServiceContracts).set({ PartsUsedMinor: sql`${ServiceContracts.PartsUsedMinor} + ${Covered}::bigint` })
      .where(and(eq(ServiceContracts.TenantId, TenantId), eq(ServiceContracts.Id, ContractId)))
    await Tx.insert(ContractUsage).values({ TenantId, ContractId, Kind: "Part", ReferenceId: Part.UsageId, AmountMinor: Covered })
  }
  return { CoveredMinor: Covered, CustomerMinor: Part.CostMinor - Covered }
}
```

Both run inside the work-order transaction: `ResolveCoverage` at creation, `CoverPart` when a part is consumed (`domains/field-service/van-stock-parts.md`). A retried creation for the same work order fails on the `ContractUsage` unique key and rolls back its increment. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16: two parallel calls for the last included call gave one `Contract` and one `ContractOverLimit`; the cap row above split 4,000 EGP into 1,500 covered and 2,500 chargeable.

Other stacks: the same conditional counter and row lock; the exclusion constraint becomes a locked overlap check where it is missing.

## Verify

- [ ] `[M]` 10 parallel work orders on a contract with 1 call left: exactly one is `Contract`.
- [ ] `[M]` One asset cannot be active on two contracts for overlapping dates.
- [ ] `[S]` Parts coverage never pushes `PartsUsedMinor` above `PartsCapMinor` under parallel use.
- [ ] `[S]` The preventive generation job run twice creates each visit once.
- [ ] `[A]` A breached response on an SLA contract produces one credit note line at month end.

## Pitfalls

- **Coverage computed when the invoice is made** → a contract renewed or expired in between changes old jobs → stored on the work order at creation.
- **Counting calls with `COUNT(*)` of work orders** → parallel calls both free → guarded counter plus usage row.
- **Contract end compared with a UTC timestamp** → last-evening calls charged wrongly → local dates.
- **Consumables covered by default** → gas and filters eat the margin → explicit exclusions on the contract.

## Related

`domains/field-service/work-orders-dispatch.md` · `domains/field-service/sla-response-times.md` · `domains/field-service/warranty-claims.md` · `domains/accounting/deferred-revenue-recognition.md` · `domains/billing/refunds.md` · `backend/data/concurrency.md`
