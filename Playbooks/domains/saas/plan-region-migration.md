# Moving tenants between plan versions or regions

- **Situation:** "we are raising prices; existing clients move to the new plans", retiring a legacy plan, grandfathered tenants, "notify everyone 30 days before", annual subscribers mid-term, a client that must move to the Saudi or Egypt region, "after the move their SSO and custom domain broke".
- **Skip when:** a single tenant upgrading or downgrading by itself (`domains/saas/billing-portal.md`, `domains/billing/proration.md`); the mechanics of copying a tenant between cells or databases (`architecture/data-residency-multi-region.md`, `architecture/tenant-isolation-tiers.md`), which this file builds on.
- **Decision:** a plan move is a campaign (`PlanMigrations`) with one `PlanMigrationItems` row per tenant that is notified first and applied by the renewal transaction at the first renewal after the notice period, by a guarded update from the old version, so a tenant who changed plan meanwhile is skipped, price-locked contracts wait, nothing changes mid-period, and limits that fall below usage put the tenant over limit instead of deleting data; a region move uses the cell move (writes paused, verify, conditional directory flip) and must also carry everything outside the database that is tied to a cell (domains and certificates, SSO URLs, webhook egress IPs, jobs). Notice periods, statuses and codes are defaults when the project has none; the owner's contracts and lawyer win. Tenant filter, no mid-period price change and no data loss stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One price change: versioned plans, notice, apply at renewal |
| Standard | Campaigns with per-tenant items, skips and price locks, rollback, over-limit handling, progress report |
| Advanced | Region moves between cells with domains, SSO and integrations carried over |

## Rules

### Minimum — always, never cut

- Plans are versioned (`PlanVersions`: price in minor units, currency, limits, features, `Status` `current | legacy | retired`); a version in use is never edited; subscriptions point at `PlanVersionId`.
- Price and limit changes for existing tenants apply only at a renewal (`domains/billing/subscriptions.md`), never mid-period; annual subscribers move at their annual renewal.
- The notice (default 30 days, confirm with the owner's lawyer and the contracts) is sent and recorded (`NotifiedAt`) before `EffectiveAt` is set; an item without a recorded notice is never applied.
- Applying is a guarded update `WHERE "PlanVersionId" = <From>` inside the renewal transaction; no row → `skipped`, not an error.
- New limits below current usage → `OverLimit` per `domains/saas/plans-limits.md`; features removed by the new version are listed in the notice.

### Standard — adds

- `PlanMigrationItems(MigrationId, TenantId, SubscriptionId, FromVersionId, ToVersionId, NotifiedAt, EffectiveAt, Status)`, unique `(TenantId, MigrationId)`; statuses `scheduled → notified → applying → applied | skipped | failed | rolled_back`.
- Items are created in batches of 1,000 from tenants on the from-version; notices go through the outbox with `DedupeKey PlanMigration:<MigrationId>` (one email per tenant even on reruns).
- `PriceLockedUntil` on a subscription (enterprise contracts, promotions) defers the item until the lock ends.
- Rollback before the next invoice restores `FromVersionId` with the same guarded update in reverse; after an invoice, corrections are credits (`domains/billing/proration.md`).
- Legacy versions stay billable for grandfathered tenants and are hidden from sale; retiring one requires zero subscriptions on it.
- A campaign dashboard shows counts per status and the projected revenue change; every apply and skip writes an audit row the tenant can see.

### Advanced — adds

- Region move: `503 TENANT_MIGRATING` with `Retry-After` for writes during the freeze, verify counts and money sums, flip `TenantDirectory` with `WHERE "CellId" = <Source>` (`architecture/data-residency-multi-region.md`).
- Before the freeze: custom domains point to a global target routed by the directory, and certificates for them are issued in the target cell (`domains/saas/custom-domains-ssl.md`); SAML ACS URL, entity id and OIDC redirect URIs live on a host that does not change with the cell, or the client's IdP admin updates them in a scheduled window (`backend/auth/sso-saml-oidc.md`).
- Tenants with IP allow-lists are told the new webhook egress IPs 14 days ahead; outbox and webhook deliveries are drained in the source before the freeze and recreated from tables in the target, never copied as queue state.
- API keys, hashes and SCIM tokens move with the tenant; the public API host stays the same.
- The source copy is read-only for 7 days (or until the client confirms), then purged with a record (`domains/saas/tenant-offboarding.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tenant upgrades to another plan after the notice, before renewal | Guarded update finds a different version: item `skipped`; the tenant keeps its choice |
| Annual subscriber renewing in 9 months | Item waits; applied at that renewal, with the notice still on record |
| Enterprise contract with `PriceLockedUntil` next June | Item deferred until the lock ends; no change before |
| New version allows 3 branches, tenant uses 8 | Applied; `OverLimit` on `MaxBranches`; all 8 readable and editable; listed in the notice |
| Campaign batch job crashes after 4,000 of 10,000 items | Rerun inserts the rest; unique `(TenantId, MigrationId)` skips existing ones |
| Owner rolls back the price change a week later | Items not yet invoiced restored to the old version; invoiced ones get a credit |
| Region move, tenant writes during the freeze | `503 TENANT_MIGRATING` with `Retry-After`; reads continue from the source |
| Client's Okta still posts SAML responses to the old cell host after the move | Avoided by the cell-independent auth host; if the host changed, the old cell answers with a redirect page for the scheduled window and the move checklist was not complete |
| Tenant admin opens `/billing/plan-change-notice/<Id>` with another tenant's item id | `404`; items are read with the session tenant filter, and staff changes go through console actions with audit |
| Data at 100×: 50k tenants on the legacy plan | Items created in batches; apply happens inside each tenant's own renewal, so no big-bang update; notices rate-limited by the email provider's quota |
| Twice / parallel: the renewal run processes the same subscription twice | Item update `WHERE "Status" = 'notified'` succeeds once; the invoice unique key `(TenantId, SubscriptionId, PeriodStart)` prevents a second invoice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PlanMigrationItems = pgTable("PlanMigrationItems", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  MigrationId: uuid("MigrationId").notNull(),
  TenantId: uuid("TenantId").notNull(),
  SubscriptionId: uuid("SubscriptionId").notNull(),
  FromVersionId: uuid("FromVersionId").notNull(),
  ToVersionId: uuid("ToVersionId").notNull(),
  NotifiedAt: timestamp("NotifiedAt", { withTimezone: true }),
  EffectiveAt: timestamp("EffectiveAt", { withTimezone: true }),
  Status: text("Status").notNull().default("scheduled"),
  AppliedAt: timestamp("AppliedAt", { withTimezone: true }),
}, (T) => [uniqueIndex("PlanMigrationItemsTenant").on(T.TenantId, T.MigrationId)])

export async function ApplyAtRenewal(Tx: TTx, TenantId: string, SubscriptionId: string, PeriodStart: Date) {
  const [Sub] = await Tx.select({ LockedUntil: Subscriptions.PriceLockedUntil }).from(Subscriptions)
    .where(and(eq(Subscriptions.Id, SubscriptionId), eq(Subscriptions.TenantId, TenantId)))
  if (!Sub || (Sub.LockedUntil && Sub.LockedUntil > PeriodStart)) return null
  const [Item] = await Tx.update(PlanMigrationItems).set({ Status: "applying" })
    .where(and(eq(PlanMigrationItems.TenantId, TenantId), eq(PlanMigrationItems.SubscriptionId, SubscriptionId),
      eq(PlanMigrationItems.Status, "notified"), lte(PlanMigrationItems.EffectiveAt, PeriodStart)))
    .returning()
  if (!Item) return null
  const Moved = await Tx.update(Subscriptions).set({ PlanVersionId: Item.ToVersionId })
    .where(and(eq(Subscriptions.Id, SubscriptionId), eq(Subscriptions.TenantId, TenantId), eq(Subscriptions.PlanVersionId, Item.FromVersionId)))
    .returning({ Id: Subscriptions.Id })
  const Status = Moved.length ? "applied" : "skipped"
  const OverLimit = Moved.length ? await RefreshUsageLimits(Tx, TenantId, Item.ToVersionId) : []
  await Tx.update(PlanMigrationItems).set({ Status, AppliedAt: sql`now()` })
    .where(and(eq(PlanMigrationItems.Id, Item.Id), eq(PlanMigrationItems.TenantId, TenantId)))
  await WriteAudit(Tx, { TenantId, ActorType: "System", Action: `PlanMigration.${Status}`, EntityType: "Subscription", EntityId: SubscriptionId,
    Changes: { PlanVersionId: [Item.FromVersionId, Item.ToVersionId], OverLimit: [[], OverLimit] } })
  return { Status, OverLimit }
}
```

`ApplyAtRenewal` runs inside the billing run's transaction, after it locked the subscription row, before the period's invoice is priced, so the invoice uses the new version. A price lock returns `null` and leaves the item `notified`, so it applies at the first renewal after the lock ends. Dates go through `lte` (the column maps them); a JS `Date` inside a raw `sql` template makes the postgres driver throw, so raw SQL takes `toISOString()` with `::timestamptz`. `RefreshUsageLimits` copies the new limits into `TenantUsage.Limit` and returns the keys now over limit. `EffectiveAt` was set to the first renewal on or after `NotifiedAt + notice` when the notice was sent.

## Verify

- [ ] `[M]` No subscription's price or limits change between two renewals during a campaign.
- [ ] `[M]` An item without `NotifiedAt` is never applied.
- [ ] `[S]` A tenant who switched plans before renewal is `skipped`, and rerunning the campaign does not email anyone twice.
- [ ] `[S]` Over-limit tenants after the move keep every row readable.
- [ ] `[A]` A rehearsed region move keeps the custom domain, SSO sign-in and webhook deliveries working without client changes.

## Pitfalls

- **Editing the price of a plan version in use** → every tenant's next invoice changes without notice → new version plus campaign.
- **One big `UPDATE` of all subscriptions** → mid-period changes and no record of who moved → per-tenant items at renewal.
- **Moving the database but not the cell-bound edges** → SSO, domains and IP allow-lists break after the flip → move checklist.
- **Copying queued jobs between regions** → duplicated sends → drain, then recreate from tables.

## Related

`domains/saas/plans-limits.md` · `domains/billing/subscriptions.md` · `domains/billing/proration.md` · `architecture/data-residency-multi-region.md` · `architecture/tenant-isolation-tiers.md` · `domains/saas/custom-domains-ssl.md`
