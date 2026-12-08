# Suites, entitlements and add-ons

- **Situation:** "sell the HR module separately from Accounting", a bundle of several products, add-ons like "+5 branches", "extra 10 GB", "WhatsApp module", "the client bought the Reports add-on but still sees the upgrade button", an add-on that needs the Pro plan, cancelling one product of the suite while keeping the other.
- **Skip when:** one product with plans and no extras (`domains/saas/plans-limits.md` already has `Entitlements(TenantId)` from plan and overrides). Rollout flags: `domains/saas/feature-flags.md`; usage-priced extras: `domains/saas/usage-alerts-overages.md`.
- **Decision:** a tenant holds one `ProductSubscriptions` row per product of the suite, each with its own plan version and status, plus `TenantAddOns` rows with a quantity; one pure `ResolveEntitlements` merges them in a fixed order: plans of active or trialing products (features OR-ed, limits by the most generous plan), then add-ons whose required products are live (features added, `LimitsPerPack × Quantity` added to the limit), then tenant overrides, which replace. Keys are namespaced per product (`Hr.MaxEmployees`), the result is cached per tenant and copied into `TenantUsage.Limit` in the same transaction as any change, add-ons start only after payment confirms, and losing a prerequisite ends an add-on at period end with notice, never immediately. Keys, statuses and codes are defaults when the project has none; the owner's catalogue wins. Server-side checks, the tenant filter and no data deletion on removal stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One product, a few add-on packs that raise limits or unlock one feature |
| Standard | Add-ons with prerequisites, quantities and proration, several products per tenant, bundles |
| Advanced | Partner-specific catalogues, usage-priced add-ons, product-level trials and cross-product features |

## Rules

### Minimum — always, never cut

- Entitlements are computed on the server by one function; routes check features (`403 FEATURE_DISABLED { Feature }`, `domains/saas/feature-flags.md`) and creates take units from `TenantUsage` (`402 PLAN_LIMIT_REACHED`).
- Merge order and rules are fixed and tested: plan features OR-ed, plan limits by maximum (`NULL` = unlimited wins), add-on packs added, overrides replace (an override of `NULL` is unlimited, a feature override can also remove).
- An add-on purchase or quantity change is a money-moving call with an idempotency key; the add-on becomes `active` only after payment confirms, in the transaction that recomputes `TenantUsage.Limit` (`domains/billing/subscriptions.md`).
- Removing an add-on or lowering its quantity never deletes data: keys over the new limit become `OverLimit` (`domains/saas/plans-limits.md`).
- Quantity is an integer from 1 to the add-on's `MaxQuantity` → else `400 VALIDATION_FAILED`; the tenant comes from the session, an add-on id of another tenant → `404`.

### Standard — adds

- `AddOnVersions(AddOnKey, Version, ProductKey, RequiresPlans, RequiresProducts, Features, LimitsPerPack, PriceMinor, Currency, MaxQuantity)`, versioned like plans; `TenantAddOns(TenantId, AddOnKey, AddOnVersionId, Quantity, Status active|pending_cancel|ended, EndsAt)` with one active row per `(TenantId, AddOnKey)` (partial unique index); a second purchase raises the quantity.
- Buying an add-on whose `RequiresPlans` excludes the current plan → `409 ADDON_REQUIRES_PLAN { Plans }`.
- A downgrade or product cancellation that breaks a prerequisite marks the add-on `pending_cancel` to end at the same period end; the preview lists it (`domains/saas/billing-portal.md`).
- Mid-period purchases and quantity increases are prorated per item (`domains/billing/proration.md`); decreases apply at period end by default.
- `ProductSubscriptions(TenantId, ProductKey, PlanVersionId, Status)`: a product can be `trialing` while another is `active`; a canceled product's routes refuse writes with `403 FEATURE_DISABLED`, its data stays readable and exportable (`domains/saas/tenant-data-export.md`).
- Bundles are a plan version that covers several products at one price; invoice lines show each product and the bundle discount; leaving the bundle happens at renewal.
- The entitlement cache per tenant (60 s) is keyed with an `EntitlementsVersion` bumped by every plan, add-on or override change, so a purchase is visible on the next request (`backend/reliability/caching.md`).
- Upgrade prompts and product messages read the same resolved entitlements, so nobody is offered what they already have (`domains/saas/in-app-announcements.md`).

### Advanced — adds

- Cross-product features list `RequiresProducts` with all products (payroll journal posting needs HR and Accounting).
- Partner catalogues restrict which add-ons a reseller can sell and at what price (`domains/saas/reseller-partner-hierarchies.md`).
- Usage-priced add-ons register a meter (`domains/saas/usage-metering.md`) instead of packs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Plan gives 3 branches, tenant has 2 packs of "+5 branches" | `MaxBranches = 13` |
| Enterprise override `MaxBranches = 50` and 2 packs | Override replaces: 50 |
| Packs reduced from 2 to 0 with 11 branches in use | At period end `OverLimit` on `MaxBranches`; all 11 readable and editable; new branches blocked |
| Basic tenant buys a Pro-only add-on | `409 ADDON_REQUIRES_PLAN { Plans: ["Pro"] }`; no charge |
| Tenant downgrades from Pro while holding a Pro-only add-on | Add-on `pending_cancel`, ends with the downgrade at period end; listed in the preview |
| HR canceled, Accounting active; HR add-on "Attendance" still paid | Add-on's required product is gone: features not granted; add-on ended at period end and not renewed |
| Add-on payment webhook delivered twice | `ProcessedWebhooks` unique key: quantity raised once |
| Tenant A posts `/addons/<B's TenantAddOnId>/quantity` | `404` |
| Old tenants with modules sold by hand as overrides | Migration converts them to `TenantAddOns` with the same effect and removes the override; resolved entitlements compared before and after |
| Data at 100×: 50k tenants, 5 products, entitlement checked on every request | Cached per tenant and version; a miss is three indexed reads by `TenantId`; no per-request join over catalogues |
| Twice / parallel: "Buy add-on" double-clicked | Idempotency key returns the first result; partial unique index keeps one active row; quantity increments once |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TGrant = { Features: string[]; Limits: Record<string, number | null> }
type TPlanLayer = TGrant & { ProductKey: string; Status: string }
type TAddOnLayer = { Features: string[]; LimitsPerPack: Record<string, number>; Quantity: number; RequiresProducts: string[] }
type TOverride = { Key: string; Value: number | null } | { Feature: string; Enabled: boolean }

export const TenantAddOns = pgTable("TenantAddOns", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  TenantId: uuid("TenantId").notNull(),
  AddOnKey: text("AddOnKey").notNull(),
  AddOnVersionId: uuid("AddOnVersionId").notNull(),
  Quantity: integer("Quantity").notNull(),
  Status: text("Status").notNull(),
  EndsAt: timestamp("EndsAt", { withTimezone: true }),
}, (T) => [uniqueIndex("TenantAddOnsActive").on(T.TenantId, T.AddOnKey).where(sql`"Status" IN ('active', 'pending_cancel')`)])

export function ResolveEntitlements(Plans: TPlanLayer[], AddOns: TAddOnLayer[], Overrides: TOverride[]) {
  const Live = Plans.filter((P) => P.Status === "active" || P.Status === "trialing")
  const Products = new Set(Live.map((P) => P.ProductKey))
  const Features = new Set(Live.flatMap((P) => P.Features))
  const Limits = new Map<string, number | null>()
  for (const P of Live) for (const [Key, Value] of Object.entries(P.Limits)) {
    const Prev = Limits.get(Key)
    Limits.set(Key, Prev === null || Value === null ? null : Math.max(Prev ?? 0, Value))
  }
  for (const A of AddOns) {
    if (!A.RequiresProducts.every((K) => Products.has(K))) continue
    A.Features.forEach((F) => Features.add(F))
    for (const [Key, PerPack] of Object.entries(A.LimitsPerPack)) {
      const Prev = Limits.get(Key)
      if (Prev !== null) Limits.set(Key, (Prev ?? 0) + PerPack * A.Quantity)
    }
  }
  for (const O of Overrides) {
    if ("Key" in O) Limits.set(O.Key, O.Value)
    else if (O.Enabled) Features.add(O.Feature)
    else Features.delete(O.Feature)
  }
  return { Products, Features, Limits }
}
```

`ResolveEntitlements` is pure, so the merge rules have unit tests (13 branches from 3 + 2 × 5; a canceled product's features absent; an add-on whose product is canceled ignored; a `NULL` override unlimited). The loader reads the three layers by `TenantId` and the cache wraps the result; the same function feeds `TenantUsage.Limit` refreshes.

## Verify

- [ ] `[M]` Unit tests cover each merge rule, including `NULL` limits and overrides that remove a feature.
- [ ] `[M]` Removing an add-on leaves every row readable and only blocks new creates over the limit.
- [ ] `[S]` A purchase is visible on the very next request; a failed payment changes nothing.
- [ ] `[S]` Canceling one product keeps the other products and their add-ons working.
- [ ] `[A]` A cross-product feature disappears when either required product ends.

## Pitfalls

- **Feature checks against the plan name** → add-on buyers still blocked or upsold → resolved entitlements everywhere.
- **Add-on limits that replace instead of add** → buying a pack lowers the limit → packs add, overrides replace.
- **Cutting an add-on the moment its prerequisite ends** → paid time lost and support tickets → end at period end.
- **Global entitlement cache without a version** → purchases appear minutes later → version bump on change.

## Related

`domains/saas/plans-limits.md` · `domains/saas/feature-flags.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `domains/saas/billing-portal.md` · `backend/reliability/caching.md`
