# Price changes and grandfathering

- **Situation:** raising (or lowering) a plan's price for existing subscribers, "هنزود سعر الباقة من الشهر الجاي", giving notice before the new price, keeping early customers on the old price forever or for a year, annual subscribers mid-term, "the customer was charged the new price without notice", a customer who upgrades and loses the old price.
- **Skip when:** only new subscribers see the new price and existing ones never change (store the price on the subscription and stop: `domains/billing/subscriptions.md`); a VAT rate change on unchanged prices (`domains/billing/tax-inclusive-exclusive-pricing.md`); B2B contract renewals negotiated by sales (`domains/crm/contract-renewals.md`).
- **Decision:** a new list price is a dated `PlanPrices` row for new subscribers; existing subscriptions keep their stored `PriceMinor` until a `SubscriptionPriceChanges` row moves them, created per subscription by a campaign, and applied by the renewal transaction only at a period start on or after `NotBefore` = the later of the campaign's earliest date and the end of the notice period counted from the day the notice was delivered; grandfathered subscriptions are excluded explicitly (`GrandfatheredUntil`), never inferred from an old plan id. Notice length, delivery proof, grandfathering terms and codes are the owner's and their lawyer's; never charging a new price before its notice period, never editing stored prices in bulk, and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A handful of subscribers told by email, new price applied by hand at their renewal |
| Standard | Campaigns over hundreds of subscribers, notice tracking, grandfathered cohorts, annual terms |
| Advanced | Price changes per currency and segment, staged rollouts, re-consent for fixed recurring card agreements |

## Rules

### Minimum — always, never cut

- Never run `UPDATE "Subscriptions" SET "PriceMinor" = …` across subscribers; the renewal reads the stored price and only a scheduled change row may move it (`domains/billing/subscriptions.md`).
- A change applies only at a period start, never mid-period, and only when that period start is `>= NotBefore`; a change whose notice was never delivered has `NotBefore = NULL` and never applies.
- The invoice for the new period uses the price after the change, inside the same transaction that locked the subscription; the change row and the invoice commit together.
- New price inputs are positive integer minor units per currency (`backend/data/money.md`); a campaign for another tenant's plan → `404 PLAN_NOT_FOUND`; changing a change row needs `Billing.ManagePrices` and is audited (`backend/data/audit-log.md`).

### Standard — adds

- `PriceChangeCampaigns (TenantId, PlanId, Currency, NewPriceMinor, NoticeDays, EarliestEffectiveAt, Status)` and `SubscriptionPriceChanges (TenantId, SubscriptionId, CampaignId, NewPriceMinor, NoticeDeliveredAt, NotBefore, Status)`, unique `(TenantId, SubscriptionId, CampaignId)` and a partial unique `(TenantId, SubscriptionId) WHERE "Status" = 'Scheduled'`: one pending change per subscription.
- Default notice: 30 full days after the day of delivery, Africa/Cairo calendar days; the owner's lawyer confirms the length per market and plan type, kept as a dated setting.
- Delivery is recorded from the email or WhatsApp provider's delivery status (`domains/messaging/notifications.md`); a bounce leaves `NoticeDeliveredAt` empty, so the change waits; staff may record another channel with proof.
- Grandfathering: `GrandfatheredUntil date` (or a `Forever` flag) on the subscription; the campaign skips subscriptions grandfathered past its earliest date, and a later campaign picks them up when it ends.
- Annual and multi-month terms keep their price to the end of the term; the change lands at the next renewal after `NotBefore`.
- A customer plan change (upgrade, downgrade) moves to the target plan's current list price and cancels any scheduled change in the same transaction; the UI warns that a grandfathered price is lost.
- Price decreases need no notice: `NotBefore` = the campaign date; whether to apply them mid-period with proration is the owner's choice (`domains/billing/proration.md`).
- Percentage coupons keep applying to the new price; fixed-amount coupons stay as amounts (`domains/billing/coupons.md`).
- The customer may cancel at period end before `NotBefore` without any fee; the notice says so.

### Advanced — adds

- Saved-card agreements for a fixed recurring amount may need fresh consent for a higher amount: confirm with the provider and lawyer; until consent is recorded the renewal goes to a pay link (`domains/payments-egypt/saved-cards-tokenization.md`).
- Staged rollout by segment or a share of subscribers, each stage its own campaign with its own dates.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Notice delivered 1 March, 30-day rule, monthly renewal 15 March | `NotBefore` = 1 April 00:00 Cairo; 15 March renews at the old price, 15 April at the new one |
| Notice delivered 20 days before renewal | That renewal is at the old price; the next renewal applies the change |
| Annual subscriber renewed in January, campaign in March | New price at the January renewal of next year |
| Notice email bounced | `NoticeDeliveredAt` empty; the change never applies until a delivered notice is recorded |
| `GrandfatheredUntil` = 31 December | Skipped by this campaign; a campaign after that date includes it with a fresh notice |
| Customer upgrades, then downgrades back to the old plan | Pays the old plan's current list price; the grandfathered price is gone, as the UI warned |
| Subscription with `CancelAtPeriodEnd` | Ends at the old price; the scheduled change is `Cancelled` with it |
| Renewal and campaign creation run at the same moment | The renewal holds the subscription lock; a change created after it applies at the following renewal |
| Admin of tenant A creates a campaign on tenant B's plan id, or a price `"-5"` | `404 PLAN_NOT_FOUND` / `400 VALIDATION_FAILED`; nothing created |
| Old subscriptions without `PriceMinor` | Backfilled from the price row in force at their subscribe date before any campaign may target them |
| Data at 100×: campaign over 300k subscriptions | Change rows inserted by `INSERT … SELECT` in keyset batches of 5,000; notices sent through the outbox at the provider's rate limit; renewal reads one row by the partial unique index |
| Twice / parallel: the campaign job runs twice | Unique `(TenantId, SubscriptionId, CampaignId)` with `ON CONFLICT DO NOTHING`; notices are enqueued only for rows the insert returned: no second change row, no second notice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function MarkNoticeDelivered(Tx: TTx, TenantId: string, ChangeId: string, DeliveredAt: Date) {
  const At = DeliveredAt.toISOString()
  const Rows = await Tx.execute<{ Id: string }>(sql`
    UPDATE "SubscriptionPriceChanges" AS C
    SET "NoticeDeliveredAt" = ${At}::timestamptz,
        "NotBefore" = GREATEST(
          (((${At}::timestamptz AT TIME ZONE 'Africa/Cairo')::date + 1 + K."NoticeDays")::timestamp AT TIME ZONE 'Africa/Cairo'),
          K."EarliestEffectiveAt")
    FROM "PriceChangeCampaigns" AS K
    WHERE C."Id" = ${ChangeId} AND C."TenantId" = ${TenantId} AND K."Id" = C."CampaignId" AND K."TenantId" = C."TenantId"
      AND C."Status" = 'Scheduled' AND C."NoticeDeliveredAt" IS NULL
    RETURNING C."Id"`)
  return Rows.length === 1
}

export async function PriceForNewPeriod(Tx: TTx, Sub: { Id: string; TenantId: string; PriceMinor: bigint }, NewPeriodStart: Date) {
  const [Change] = await Tx.update(SubscriptionPriceChanges).set({ Status: "Applied", AppliedAt: NewPeriodStart })
    .where(and(eq(SubscriptionPriceChanges.SubscriptionId, Sub.Id), eq(SubscriptionPriceChanges.TenantId, Sub.TenantId),
      eq(SubscriptionPriceChanges.Status, "Scheduled"), lte(SubscriptionPriceChanges.NotBefore, NewPeriodStart)))
    .returning({ NewPriceMinor: SubscriptionPriceChanges.NewPriceMinor })
  if (!Change) return Sub.PriceMinor
  await Tx.update(Subscriptions).set({ PriceMinor: Change.NewPriceMinor })
    .where(and(eq(Subscriptions.Id, Sub.Id), eq(Subscriptions.TenantId, Sub.TenantId)))
  return Change.NewPriceMinor
}
```

A JS `Date` interpolated in a raw `sql` template throws in the postgres driver, so the time goes in as `toISOString()` with `::timestamptz`. `PriceForNewPeriod` is called by the billing run after it has locked the subscription and before it inserts the period's invoice (`BillOnePeriod` in `subscriptions.md`); a `NULL` `NotBefore` never matches `lte`, so an undelivered notice can never raise a price.

## Verify

- [ ] `[M]` A change with no delivered notice never alters a renewal invoice.
- [ ] `[M]` No code path updates `Subscriptions.PriceMinor` outside a renewal or a customer plan change.
- [ ] `[S]` Notice on 1 March with 30 days: the 15 March renewal is old price, 15 April new price.
- [ ] `[S]` A grandfathered subscription is skipped; an annual one changes only at its next renewal.
- [ ] `[S]` The campaign job run twice creates one change row and one notice per subscription.

## Pitfalls

- **Bulk update of stored prices** → customers charged before notice, and no history → per-subscription change rows applied at renewal.
- **Notice counted from "sent"** → bounced emails still raise prices → count from delivery.
- **Grandfathering by old plan id** → a later plan edit silently re-prices them → explicit `GrandfatheredUntil`.
- **Applying the change mid-period** → a surprise partial charge → period start only.

## Related

`domains/billing/subscriptions.md` · `domains/billing/coupons.md` · `domains/billing/proration.md` · `domains/messaging/notifications.md` · `backend/data/effective-dating.md` · `domains/saas/plans-limits.md`
