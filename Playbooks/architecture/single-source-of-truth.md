# Single source of truth

- **Situation:** the same data in two places that disagree ("stock in the app differs from the ERP", "the order total doesn't match its lines", "the customer's phone is different on the invoice"), denormalized columns and counters, syncing two systems, an Excel sheet the client still edits, "which one is right?".
- **Skip when:** the data exists in exactly one table and nothing copies it. Sync mechanics with an outside system: `architecture/anti-corruption-layer.md`; screen-specific copies: `architecture/cqrs-read-models.md`.
- **Decision:** every fact has exactly one owner (one table in one module, or one named outside system), written in an ownership list; every other copy is either a **snapshot** (copied on purpose at a business moment and never updated afterwards: price on an order line, address on an invoice) or **derived** (a counter, total, balance, read model or cache that is rebuildable from the owner, updated by the owner's change and checked by reconciliation, where the owner wins). Two writable copies of one fact are never allowed. Which system owns what is the owner's decision; one owner per fact is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every duplicated field labelled owner, snapshot or derived; derived values updated in the owner's transaction with `CHECK`s |
| Standard | Ownership list per entity and field, external owners read-only here, daily reconciliation |
| Advanced | Field-level ownership split between systems, drift metrics, automatic repair from the owner |

## Rules

### Minimum — always, never cut

- Label every copied field: owner, snapshot or derived. A field nobody can label is a bug to fix before adding features on it.
- Snapshots are frozen at their business moment (order placed, invoice issued) and never refreshed from the owner; legal documents always use snapshots.
- Derived values in the same database change in the same transaction as their owner, by relative updates (`SET "OrdersCount" = "OrdersCount" + 1`), with `CHECK` constraints where a sum must hold (`backend/data/money.md`).
- Nothing writes a derived value except its updater: no UI form, import or other module edits a counter, total or balance.
- Clients never send derived values: a `TotalMinor` or `Stock` in a request body is stripped by the schema and recomputed (`security/mass-assignment.md`).

### Standard — adds

- An ownership list in `Plan/` per entity: field, owner, copies, how copies update, how they are checked.
- A field owned by an outside system (ERP stock, HR system salaries) is read-only here: edits go to the owner through its API, our copy updates from its events or sync and shows `AsOf`; a local edit attempt → `409 FIELD_OWNED_EXTERNALLY`.
- An incoming sync never overwrites a newer copy: updates are conditional on the owner's version or timestamp.
- Reconciliation per tenant: owners whose source rows changed daily (by the source's `UpdatedAt`, so a missed increment is caught), a full pass weekly; a mismatch is repaired from the owner, counted and alerted. Money mismatches are reported for the owner to decide, never auto-adjusted.
- When the client's Excel sheet was the truth, the import is a cutover: after it the app owns the data and the sheet becomes an export.

### Advanced — adds

- Field-level ownership when two systems own different fields of one record (CRM owns contact details, billing owns tax id): sync merges per field, never whole records.
- Drift rate per derived field as a metric; a rising rate points at a missing update path.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order `TotalMinor` differs from the sum of its lines | `CHECK` rejects new mismatches at write time; old rows are listed by a one-time query for the owner, not auto-fixed |
| Product price changes after an order | The order line keeps its snapshot; reports on past orders use the snapshot |
| Customer changes phone with an unshipped order | The order keeps its snapshot delivery phone; staff update the order explicitly if the customer asks |
| `Customers.OrdersCount` drifted after a bug | Reconciliation recomputes from `Orders` for that tenant and corrects the counter; drift alert fired |
| ERP owns on-hand stock, the app owns reservations | App shows `Available = ErpOnHand − Reserved` with `AsOf`; stock adjustments are sent to the ERP, never written locally |
| ERP sync delivers an older stock level than the one we hold | Conditional update on the ERP's version: skipped, logged |
| Attacker: request body carries `TotalMinor: "1"` or `OrdersCount` | Stripped by the request schema; the server computes the total from its own prices |
| Attacker: tenant A triggers reconciliation for tenant B's id | Reconciliation runs per tenant from the session or job payload; a foreign id → `404` |
| Old rows: copies made before the ownership list existed, with diverging values | One report per field; the owner's value wins after the client signs off; then the copy is relabelled |
| Data at 100×: reconciling 50M orders | Daily pass reads only customers with orders changed since the last run (index `Orders (TenantId, UpdatedAt)`), 1,000 customers per locked batch, counts through `Orders (TenantId, CustomerId)`; full pass weekly off-hours |
| Twice / parallel: two orders for one customer at the same moment | Both increment `OrdersCount` relatively in their own transactions; the count ends +2 |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PlaceOrder(Tx: TTx, TenantId: string, CustomerId: string, Lines: TPricedLine[]) {
  const Customer = await CustomersService.GetSnapshot(Tx, TenantId, CustomerId)
  const TotalMinor = Lines.reduce((Sum, L) => Sum + L.UnitPriceMinor * BigInt(L.Quantity), 0n)
  const [Order] = await Tx.insert(Orders).values({
    TenantId, CustomerId,
    CustomerName: Customer.Name, DeliveryPhone: Customer.PhoneE164,
    SubtotalMinor: TotalMinor, DiscountMinor: 0n, TaxMinor: 0n, TotalMinor, Currency: Lines[0].Currency,
  }).returning({ Id: Orders.Id })
  await Tx.insert(OrderLines).values(Lines.map((L) => ({ TenantId, OrderId: Order.Id, ProductId: L.ProductId, Quantity: L.Quantity, UnitPriceMinor: L.UnitPriceMinor })))
  await CustomersService.IncrementOrdersCount(Tx, TenantId, CustomerId)
  return Order
}

const ActualOrdersCount = sql<number>`(SELECT count(*)::int FROM "Orders" O WHERE O."TenantId" = "Customers"."TenantId" AND O."CustomerId" = "Customers"."Id" AND O."IsDeleted" = false)`

export async function ReconcileOrdersCount(TenantId: string, Since: Date | null, AfterId = "00000000-0000-0000-0000-000000000000") {
  return db.transaction(async (Tx) => {
    const Batch = await Tx.select({ Id: Customers.Id }).from(Customers)
      .where(and(eq(Customers.TenantId, TenantId), gt(Customers.Id, AfterId), Since ? inArray(Customers.Id,
        Tx.select({ Id: Orders.CustomerId }).from(Orders).where(and(eq(Orders.TenantId, TenantId), gte(Orders.UpdatedAt, Since)))) : undefined))
      .orderBy(Customers.Id).limit(1_000).for("update")
    if (Batch.length === 0) return { Fixed: [], LastId: null }
    const Fixed = await Tx.update(Customers).set({ OrdersCount: ActualOrdersCount })
      .where(and(eq(Customers.TenantId, TenantId), inArray(Customers.Id, Batch.map((B) => B.Id)), ne(Customers.OrdersCount, ActualOrdersCount)))
      .returning({ Id: Customers.Id, OrdersCount: Customers.OrdersCount })
    return { Fixed, LastId: Batch[Batch.length - 1].Id }
  })
}
```

`PlaceOrder` takes snapshots (`CustomerName`, `DeliveryPhone`, `UnitPriceMinor`) and updates the derived counter through the Customers module's relative increment, all in one transaction. `Lines` come from the server's own price lookup, all in one currency. The reconciliation locks its batch of customers first and counts in a second statement, so an order committing in between is either counted or still waiting to increment; recounting in the same statement as the read could write a stale absolute value. It returns what it fixed for the drift metric; the count uses an index on `(TenantId, CustomerId)`, and the weekly full pass is the same function with `Since = null` (every customer, including those whose orders were all deleted), page by page through `LastId`. Under strict module boundaries (`architecture/modular-monolith.md`) the counter belongs to the module that owns `Orders` (a `CustomerOrderStats` table), so the counting query never crosses modules.

Other stacks: the same labels apply in any ORM; Laravel's `withCount` is fine for display but is not a stored counter.

## Verify

- [ ] `[M]` Every column that copies another table's value is labelled in the ownership list.
- [ ] `[M]` Changing a product price leaves past order lines and totals unchanged.
- [ ] `[M]` No route schema accepts `TotalMinor`, counters or balances from the client.
- [ ] `[S]` A local edit of an externally owned field returns 409.
- [ ] `[S]` After corrupting a counter in a test, reconciliation restores it and reports one fix.

## Pitfalls

- **Two systems both editing a field** → silent overwrites in both directions → one owner, the other read-only.
- **Refreshing snapshots from the owner** → past invoices change → snapshots are frozen.
- **Counters updated outside the owner's transaction** → drift on every crash → same transaction, relative update.
- **Auto-fixing money mismatches** → hides the bug that caused them → report, owner decides.

## Related

`backend/data/money.md` · `backend/data/concurrency.md` · `architecture/anti-corruption-layer.md` · `architecture/cqrs-read-models.md` · `security/mass-assignment.md` · `backend/reporting/report-definitions.md`
