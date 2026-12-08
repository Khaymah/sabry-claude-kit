# Hosting cost control

- **Situation:** "why is the server bill so high this month", a forgotten staging or preview box still billing, snapshot and backup storage growing every month, a bandwidth (egress) spike, "do we need a bigger server?", who pays the hosting (client card or our card), USD provider bills while the client pays in EGP, re-billing hosting to clients.
- **Skip when:** LLM and API usage costs (`ai/cost-limits.md`); the client runs their own cloud team and budget (send them the inventory, do the rest there); CI minutes (`devops/github-actions-pipelines.md`).
- **Decision:** every hosting resource is billed to the client's own account and card, or re-billed at the contract's stated pass-through terms; each resource is in one inventory with client, purpose, environment, owner, monthly cost and review date; servers are sized from 30 days of measurements, not guesses; provider budget alerts exist before the first resource; and a monthly review deletes anything without an owner or purpose after a final snapshot and a 7-day notice.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any client hosting: inventory, budget alert, resources in the client's account, teardown of temporary boxes |
| Standard | Several clients or a re-billing contract: monthly review, tags, snapshot and backup lifecycles, sizing from metrics, FX terms written |
| Advanced | Many clients or cloud spend over a few hundred USD a month: per-client cost reports from the provider APIs, anomaly alerts, committed-use discounts after 3 stable months |

## Rules

### Minimum — always, never cut

- Accounts and cards are the client's (`devops/client-cloud-aws-basics.md`, `devops/dns-management.md`); if we pay, the contract states pass-through cost, margin, currency and what happens when an invoice is unpaid. Our card is never the only way to keep a client's site online.
- One inventory row per billed thing (server, volume, bucket, IP, snapshot schedule, backup bucket, CDN, monitoring plan, domain): client, environment, purpose, owner, monthly cost with currency, review date. Nothing exists that the inventory does not list.
- Provider budget alerts at 50%, 80% and 100% of the monthly figure, to the owner and the client.
- Temporary resources (drill servers, previews, one-off migration boxes) get an expiry date at creation and are destroyed by it (`devops/preview-environments.md`, `devops/disaster-recovery-drill.md`).
- Amounts are stored as integer minor units with their currency (`backend/data/money.md`); USD and EGP are never added together.

### Standard — adds

- Every resource carries `client`, `env` and `purpose` labels so the provider's bill groups by them.
- Monthly review (30 minutes per client): compare the bill with the inventory, delete orphans (unattached volumes and IPs, old snapshots, stopped servers still billing for disk), check egress and storage growth.
- Sizing from data: 30 days of CPU p95, RAM used without page cache, disk growth per month. Downsize when CPU p95 stays under 20% and RAM under 40%; upsize when CPU p95 passes 70% or swap is in steady use (`devops/monitoring-logs.md`).
- Snapshots: keep the last 7 daily or 4 weekly; backups follow their lifecycle rules (`devops/backups-restore.md`), and object storage aborts incomplete multipart uploads (`devops/object-storage-s3.md`).
- Egress: images and downloads behind a CDN with long cache headers (`quality/performance/cdn-static-assets.md`), hotlinking blocked, scrapers limited (`devops/cloudflare-ddos-waf.md`).
- Log and monitoring SaaS plans have an ingestion cap set in the tool; logs are sampled or filtered at the shipper, never shipped unbounded (`devops/log-shipping.md`).
- Re-billing in EGP of a USD cost: the contract says which exchange rate (source and date) applies and how often; the rate is a dated row, and the VAT treatment of re-billed hosting is confirmed with the owner's accountant.

### Advanced — adds

- A monthly job pulls costs by label from each provider's billing API into the inventory and flags any resource without labels.
- Annual or committed-use pricing only for resources stable for 3 months and expected to stay 12 more.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A drill server from last quarter is still running | It had an expiry date; the monthly review finds it unmatched in the inventory, takes a final snapshot if it holds anything, deletes it after the 7-day notice |
| Bill doubles because images are hotlinked by another site | CDN cache plus a referrer rule on the image path; the egress graph is checked in the review; the 80% budget alert fired before month end |
| Client stops paying for three months | Hosting is on their account, so their provider suspends it, not us; with pass-through billing, the contract's notice and suspension terms apply, and their data export is offered before deletion |
| EGP falls 20% against USD mid-contract | The contract's rate rule re-prices the next invoice; past invoices keep the rate stored on them |
| "Do we need a bigger server?" with CPU at 90% for 10 minutes a day | Not by itself: find the job or query causing the spike (`quality/performance/slow-query-triage.md`); upsize only when p95 over 30 days says so |
| A client user asks for another client's costs in our portal (edited id in the URL) | `ClientId` comes from the session, never from the URL; another client's resource id returns `404`, and provider account ids and credentials are never in the report |
| Downsizing needs a reboot | Done in the announced maintenance window with a snapshot first; with blue/green the app recovers in seconds after boot |
| Data at 100×: 60 clients, 400 resources | Labels and the billing-API import replace manual matching; the monthly report is one query grouped by client and currency over an index on `(ClientId, EffectiveFrom)` |
| Twice / parallel: the month's re-billing runs twice | The unique index `(ClientId, Month, Currency)` on `HostingRebills` makes the second insert a no-op (`RecordRebills` returns `[]`); the client gets one invoice |
| Committed-use discount bought, client moves provider 4 months later | The commitment is paid until its end; that is why it needs 3 stable months and a 12-month outlook first |

## Example — Standard, inventory and monthly total (Bun + Drizzle)

```ts
export const HostingItems = pgTable("HostingItems", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  ClientId: uuid("ClientId").notNull(),
  Provider: text("Provider").notNull(),
  ResourceRef: text("ResourceRef").notNull(),
  Env: text("Env").notNull(),
  Purpose: text("Purpose").notNull(),
  Owner: text("Owner").notNull(),
  MonthlyCostMinor: bigint("MonthlyCostMinor", { mode: "bigint" }).notNull(),
  Currency: char("Currency", { length: 3 }).notNull(),
  EffectiveFrom: date("EffectiveFrom").notNull(),
  EffectiveTo: date("EffectiveTo"),
  ReviewBy: date("ReviewBy").notNull(),
}, (T) => [
  index("HostingItems_Client_From").on(T.ClientId, T.EffectiveFrom),
  check("HostingItems_To_After_From", sql`${T.EffectiveTo} > ${T.EffectiveFrom}`),
])

export const HostingRebills = pgTable("HostingRebills", {
  Id: uuid("Id").primaryKey().defaultRandom(),
  ClientId: uuid("ClientId").notNull(),
  Month: char("Month", { length: 7 }).notNull(),
  Currency: char("Currency", { length: 3 }).notNull(),
  AmountMinor: bigint("AmountMinor", { mode: "bigint" }).notNull(),
}, (T) => [uniqueIndex("HostingRebills_Client_Month_Currency").on(T.ClientId, T.Month, T.Currency)])

export async function MonthlyTotals(ClientId: string, Month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(Month)) throw new AppError("VALIDATION_FAILED", 400, { Month: "YYYY-MM" })
  const Start = `${Month}-01`
  return db.select({ Currency: HostingItems.Currency, TotalMinor: sql<string>`sum(${HostingItems.MonthlyCostMinor})::text` })
    .from(HostingItems)
    .where(and(
      eq(HostingItems.ClientId, ClientId),
      lt(HostingItems.EffectiveFrom, sql`(${Start}::date + interval '1 month')::date`),
      or(isNull(HostingItems.EffectiveTo), gt(HostingItems.EffectiveTo, sql`${Start}::date`)),
    ))
    .groupBy(HostingItems.Currency)
}

export async function RecordRebills(ClientId: string, Month: string) {
  const Totals = await MonthlyTotals(ClientId, Month)
  if (Totals.length === 0) return []
  return db.insert(HostingRebills)
    .values(Totals.map((T) => ({ ClientId, Month, Currency: T.Currency, AmountMinor: BigInt(T.TotalMinor) })))
    .onConflictDoNothing({ target: [HostingRebills.ClientId, HostingRebills.Month, HostingRebills.Currency] })
    .returning({ Id: HostingRebills.Id })
}
```

A price change is a new row starting on the 1st of a month, and the old row's `EffectiveTo` is that same date (exclusive), so past months keep their cost and no month counts both rows. A resource active for part of a month counts the full monthly figure here; the provider's bill is the source for exact proration, and the review reconciles the two. Totals come back as strings per currency, never summed across currencies or turned into a JS `number`. Other stacks: a spreadsheet with the same columns works for a handful of clients; move to the table when re-billing starts.

## Verify

- [ ] `[M]` Every resource in each provider console matches one inventory row; the reverse also holds.
- [ ] `[M]` Each client account has a budget alert that reached the owner and the client in a test.
- [ ] `[S]` Last month's review note lists orphans removed and the egress and storage trend.
- [ ] `[S]` Sizing decisions in the project memory cite 30-day p95 numbers.
- [ ] `[A]` The billing import flags zero unlabelled resources.

## Pitfalls

- **Hosting on the freelancer's card "to keep it simple"** → we finance the client and cannot hand over → client account or written pass-through.
- **Upsizing on a single spike** → bill up, cause untouched → measure, find the query or job.
- **Snapshots kept forever** → storage line grows every month → retention count.
- **Summing USD and EGP costs** → meaningless totals → group by currency.

## Related

`devops/client-cloud-aws-basics.md` · `devops/object-storage-s3.md` · `devops/backups-restore.md` · `devops/monitoring-logs.md` · `backend/data/money.md` · `backend/data/effective-dating.md`
