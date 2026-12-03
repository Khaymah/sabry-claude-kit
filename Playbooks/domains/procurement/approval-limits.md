# Purchase approval limits

- **Situation:** delegation of authority for purchases (صلاحيات الاعتماد): "the manager approves up to 50,000, above that the GM", limits per role, a purchase split into small orders to stay under a limit ("قسموا الطلب على كذا امر شراء"), a USD order against EGP limits, a yearly contract approved at its monthly value, the buyer approving their own order, an approver related to the supplier, "who raised my limit?".
- **Skip when:** one owner approves every purchase by hand and no limits exist; the generic approval mechanics (steps, rounds, delegation, reminders) are `backend/workflows/approvals.md` and this file only adds what procurement needs on top.
- **Decision:** purchase limits are rows of the existing `ApprovalPolicies(TenantId, Type, MinAmountMinor, Level, ApproverRole)` evaluated at submit on the order's whole commitment in base currency (gross, all lines, the full contract term), and also on the supplier's rolling 30-day total so a split order is routed to the level the combined amount needs and flagged; the requester, the buyer and anyone who declared a conflict with the supplier can never approve. Amount basis, window, bands and codes are defaults when the project has none and the owner's policy wins; materialised steps, no self-approval, the supplier lock during submit, integer minor units and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Amount bands per role, no self-approval |
| Standard | Several currencies, contracts and recurring spend, split-purchase detection, conflict-of-interest exclusion, audited limit changes |
| Advanced | Limits per category, branch or cost centre; limit changes approved by a second admin; periodic split-purchase reports across suppliers |

## Rules

### Minimum — always, never cut

- Steps are materialised at submit from `ApprovalPolicies` (`Type = 'PurchaseOrder'`, every row with `MinAmountMinor <= Amount`, ordered by `Level`), exactly as `backend/workflows/approvals.md` does; the boundary is `>=`, so 50,000.00 EGP (`5000000` piasters) needs the higher level.
- The amount tested is the order's gross total (net plus VAT plus charges) in integer minor units (`backend/data/money.md`), never one line and never the first instalment.
- The person who raised the PO and the requesters of the requisitions it fulfils are all barred from every step: they go in `ApprovalRequests.ExcludedUserIds` next to `RequesterId`, checked by the same eligibility code → `403 SELF_APPROVAL_FORBIDDEN`, also through a delegation.
- An amount below the lowest band gets zero steps and is approved at submit, but it still counts in the split check below; "under the limit" is never "unrecorded".
- The PO leaves `Draft` for `Approved` only through the guarded `Approved → Executed` update of its approval request in the same transaction (`domains/inventory/purchase-orders-receiving.md` states).
- Policy rows are edited only by holders of `Procurement.ManageLimits`; nobody edits a row whose `ApproverRole` they hold → `403 SELF_LIMIT_CHANGE`; every change is audited with before and after (`backend/data/audit-log.md`).

### Standard — adds

- Base currency: a foreign-currency PO is converted at submit with the `ExchangeRates` row for the Cairo submit date (`domains/accounting/multi-currency.md`); `BaseTotalMinor` and the rate are stored on the request, and a later rate change never re-routes it. An amendment re-converts at its own date.
- Recurring and contract spend is approved at its total commitment: monthly × months of the term, or 12 months for an open-ended agreement (`domains/procurement/contract-lifecycle.md`); call-off POs under an approved contract consume its cap instead of being approved again.
- Split check at submit: lock the supplier row (`FOR UPDATE`), sum `BaseTotalMinor` of this supplier's submitted, not-cancelled POs in the last 30 days plus this one; if that sum needs more levels than the PO alone, the PO gets the combined levels, `SplitSuspected = true` and the related PO ids, shown to every approver.
- The same check runs per requester and category across suppliers (three laptops from three shops in one week) as a report for the controller, not a block, unless the owner wants it routed too.
- An approver who declared a conflict with the supplier (`ConflictDeclarations`, `domains/procurement/vendor-management.md`) is skipped as ineligible → `403 CONFLICT_OF_INTEREST`; if nobody else holds the role, the step escalates one level.
- A material edit after submit (amount, supplier, lines, currency) voids the round and re-runs the whole calculation, split check included (`SubjectVersion`, `Round + 1`).

### Advanced — adds

- Limits by category, branch or cost centre: policy rows gain those columns and the most specific matching row set wins; ties are a configuration error rejected on save.
- Limit changes themselves go through an approval by a second admin before taking effect, dated with `ValidFrom` (`backend/data/effective-dating.md`).
- A monthly job lists clusters of just-under-limit POs per supplier, requester and category for internal audit.

## Edge cases

| Case | Expected behaviour |
|---|---|
| PO of exactly 50,000.00 EGP, rule "50,000 and above needs the GM" | GM level included; tests pin `5000000` and `4999999` piasters |
| Three POs of 18,000 EGP to one supplier in 9 days, level 2 starts at 50,000 | First two route on their own amount; the third sums 54,000 → level 2 added, `SplitSuspected`, the two earlier PO ids listed |
| 28 POs of 1,900 EGP each to one supplier in a month, level 1 from 2,000, level 2 from 50,000 | The 1st is auto-approved (0 steps); from the 2nd (window 3,800) each gets level 1 and `SplitSuspected`; from the 27th (51,300) level 2 too; nothing slips through as "auto-approved" |
| USD 2,000 PO, rate 50.00 on the submit date | Tested as 100,000.00 EGP; the stored rate is reused by every approver screen |
| 12-month cleaning contract at 15,000 EGP a month | Tested as 180,000 EGP, not 15,000 |
| Buyer creates the PO for a requester and is also a level-1 approver | Buyer and requester are both in `ExcludedUserIds` → `403 SELF_APPROVAL_FORBIDDEN`; the step goes to another holder or escalates |
| Approver whose brother owns the supplier (declared) clicks Approve | `403 CONFLICT_OF_INTEREST`; audited attempt |
| Admin raises the limit of the role he holds | `403 SELF_LIMIT_CHANGE` |
| PO id or supplier id of another tenant | `404 PO_NOT_FOUND` / `404 SUPPLIER_NOT_FOUND`; nothing revealed |
| Amount `"-5"`, 25 digits, or currency `"XXX"` | `400 VALIDATION_FAILED` at the edge |
| Data at 100×: 2M POs, split check on every submit | Index `("TenantId", "SupplierId", "SubmittedAt") INCLUDE ("BaseTotalMinor", "Status")`: one 30-day index range per submit, a few ms |
| Twice / parallel: two 30,000 POs to one supplier submitted at the same second | The supplier row lock serialises them; the second sees the first in its window (60,000) and gets level 2 with the flag; without the lock both would escape |
| Twice / parallel: double click on Submit | The PO row lock and `ApprovalRequestId IS NULL` check: one request; the second gets `409 PO_ALREADY_SUBMITTED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SplitWindowDays = 30

async function LevelsFor(Tx: TTx, TenantId: string, AmountMinor: bigint) {
  return Tx.select({ Level: ApprovalPolicies.Level, ApproverRole: ApprovalPolicies.ApproverRole }).from(ApprovalPolicies)
    .where(and(eq(ApprovalPolicies.TenantId, TenantId), eq(ApprovalPolicies.Type, "PurchaseOrder"), lte(ApprovalPolicies.MinAmountMinor, AmountMinor)))
    .orderBy(ApprovalPolicies.Level)
}

export async function SubmitPurchaseOrder(Ctx: TCtx, PoId: string, SeenVersion: number) {
  return db.transaction(async (Tx) => {
    const [Po] = await Tx.select().from(PurchaseOrders)
      .where(and(eq(PurchaseOrders.TenantId, Ctx.TenantId), eq(PurchaseOrders.Id, PoId))).for("update")
    if (!Po) throw new AppError("PO_NOT_FOUND", 404)
    if (Po.Status !== "Draft" || Po.ApprovalRequestId) throw new AppError("PO_ALREADY_SUBMITTED", 409)
    if (Po.Version !== SeenVersion) throw new AppError("EDIT_CONFLICT", 409)
    const [Supplier] = await Tx.select({ Status: Suppliers.Status }).from(Suppliers)
      .where(and(eq(Suppliers.TenantId, Ctx.TenantId), eq(Suppliers.Id, Po.SupplierId))).for("update")
    if (!Supplier) throw new AppError("SUPPLIER_NOT_FOUND", 404)
    if (Supplier.Status !== "Approved") throw new AppError("SUPPLIER_NOT_APPROVED", 409)
    const [Window] = await Tx.select({
      Total: sql<string>`coalesce(sum(${PurchaseOrders.BaseTotalMinor}), 0)::text`,
      Ids: sql<string[]>`coalesce(array_agg(${PurchaseOrders.Id}), '{}')`,
    }).from(PurchaseOrders).where(and(eq(PurchaseOrders.TenantId, Ctx.TenantId), eq(PurchaseOrders.SupplierId, Po.SupplierId), ne(PurchaseOrders.Id, Po.Id),
      ne(PurchaseOrders.Status, "Cancelled"), gte(PurchaseOrders.SubmittedAt, sql`now() - make_interval(days => ${SplitWindowDays})`)))
    const Own = await LevelsFor(Tx, Ctx.TenantId, Po.BaseTotalMinor)
    const Combined = await LevelsFor(Tx, Ctx.TenantId, Po.BaseTotalMinor + BigInt(Window.Total))
    const SplitSuspected = Combined.length > Own.length
    const Levels = SplitSuspected ? Combined : Own
    const [Request] = await Tx.insert(ApprovalRequests).values({
      TenantId: Ctx.TenantId, Type: "PurchaseOrder", SubjectId: Po.Id, RequesterId: Po.CreatedBy, ExcludedUserIds: [Po.CreatedBy, ...Po.RequisitionerIds],
      AmountMinor: Po.BaseTotalMinor, SubjectVersion: Po.Version, Round: 1, Status: Levels.length ? "Pending" : "Approved",
      SplitSuspected, RelatedSubjectIds: SplitSuspected ? Window.Ids : [],
    }).returning({ Id: ApprovalRequests.Id })
    if (Levels.length) await Tx.insert(ApprovalSteps).values(Levels.map((L) => ({ TenantId: Ctx.TenantId, RequestId: Request.Id, Round: 1, Level: L.Level, ApproverRole: L.ApproverRole, Status: "Pending" })))
    await Tx.update(PurchaseOrders).set({ ApprovalRequestId: Request.Id, SubmittedAt: sql`now()` })
      .where(and(eq(PurchaseOrders.TenantId, Ctx.TenantId), eq(PurchaseOrders.Id, Po.Id)))
    await WriteAudit(Tx, { TenantId: Ctx.TenantId, ActorId: Ctx.UserId, Action: "PurchaseOrder.Submitted", EntityType: "PurchaseOrder", EntityId: Po.Id, Changes: { Levels: Levels.length, SplitSuspected } })
    return { RequestId: Request.Id, Levels: Levels.length, SplitSuspected }
  })
}
```

`BaseTotalMinor` was converted and stored when the PO was saved with the rate for its date. A zero-step request is `Approved` and still needs the guarded `Approved → Executed` step that moves the PO to `Approved`. The `ResolveApprover` of `approvals.md` additionally returns `null` for a user in `ExcludedUserIds` or with a `ConflictDeclarations` row for the supplier.

## Verify

- [ ] `[M]` The PO's creator and its requisitioner both get 403 on every step, directly and through a delegation.
- [ ] `[M]` 4,999,999 and 5,000,000 piasters pick different level sets.
- [ ] `[S]` Two parallel 30,000 POs to one supplier: exactly one of them is flagged and routed to level 2.
- [ ] `[S]` A USD PO keeps its routing after the exchange rate changes.
- [ ] `[S]` Editing an approved limit row writes an audit entry; editing one's own role's row returns 403.
- [ ] `[A]` The monthly report lists a cluster of ten 4,900 POs to one supplier.

## Pitfalls

- **Limit checked against each order alone** → one 150,000 purchase becomes three of 50,000 minus one pound → rolling supplier window under a lock.
- **Monthly value of a contract compared with the limit** → a two-year contract approved by a clerk → total commitment.
- **Only `RequesterId` excluded** → the buyer approves the PO he typed → `ExcludedUserIds`.
- **Converting at decision time** → routing changes while the request waits → convert and store at submit.

## Related

`backend/workflows/approvals.md` · `domains/procurement/purchase-requisitions.md` · `domains/procurement/vendor-management.md` · `domains/inventory/purchase-orders-receiving.md` · `domains/accounting/multi-currency.md` · `backend/auth/rbac.md`
