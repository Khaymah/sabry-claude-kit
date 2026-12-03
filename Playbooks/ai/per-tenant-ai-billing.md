# Charging tenants for AI usage

- **Situation:** "charge clients for the AI they use", AI credits in the plan, "100 AI summaries per month then pay extra", prepaid AI credit packs, an AI usage page for the tenant, "the provider raised prices, what do we charge", reselling Claude inside our SaaS.
- **Skip when:** AI is included in a flat plan with only a hard budget (`ai/cost-limits.md` is enough), or the tenant brings their own provider key and pays the provider directly. Generic usage billing: `domains/saas/usage-metering.md`.
- **Decision:** AI is sold in integer credits: each delivered call's final usage is converted once into millicredits by a dated rate table per model and token kind (our markup included), written as one `UsageEvents` row on meter `AiCredits` with `EventKey = ai:<CallId>`; included credits, overage and invoices then follow `domains/saas/usage-metering.md`, with the budget check of `ai/cost-limits.md` stopping calls when credits and allowed overage run out. Meter names, units and the repair-call rule are defaults when the project has none; the owner's price list wins; integer units, money in minor units, idempotent counting and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | AI is a paid line: dated credit rates, one usage event per delivered call, included credits per plan, usage page |
| Standard | Overage billing: opt-in overage with a cap, invoice lines with VAT, corrections as negative events, provider price changes |
| Advanced | Credit packs and resale: prepaid credits on a ledger, per-feature pricing, margin per tenant against provider cost |

## Rules

### Minimum — always, never cut

- Unit: millicredits as `bigint` (1 credit = 1,000). Never floats, never cents of a credit in JSON numbers.
- `AiCreditRates(Model, InputPerMTok, OutputPerMTok, CacheReadPerMTok, CacheWritePerMTok, BatchDiscountBps, EffectiveFrom)` in millicredits per million tokens, with our markup already in; a price change is a new row, never an edit. Provider prices are checked against the current price list when the row is written (`ai/cost-limits.md`).
- Conversion happens once, when the call's usage is final: `ceil(Σ tokens × rate / 1,000,000)` per call in integer arithmetic, using the rate in force at the call's time. The event stores `Model` and `RateId` so it can be explained.
- One event per delivered call, `EventKey = ai:<CallId>`, inserted with `ON CONFLICT DO NOTHING` (`domains/saas/usage-metering.md`): a retried worker counts once.
- Billable: calls whose output reached the tenant (including streams the user stopped: tokens used are charged). Not billable by default: failed calls with no usage, our own retries, repair calls after invalid output, shadow and eval runs (`ai/ai-rollout-flags.md`); they stay in the cost table as our cost.
- Included credits per plan are entitlements (`domains/saas/plans-limits.md`); the pre-call budget check (`ai/cost-limits.md`) uses the same credit units so "you have 120 credits left" and the bill agree.
- The usage page shows credits by feature, user and day from an aggregate table, filtered by the session tenant; another tenant's id → `404`.

### Standard — adds

- Overage is opt-in per tenant with a monthly cap; at the cap, calls stop with `429 AI_BUDGET_EXCEEDED` and the reset time. Without opt-in, included credits are the cap.
- Overage becomes an invoice line in minor units: `credits × plan price per credit`, rounded once at the line (`backend/data/money.md`), VAT from the dated rate (`domains/billing/vat-egypt.md`); periods close as in `domains/saas/usage-metering.md`, late events go to the next open period.
- Corrections (a wrong AI answer the tenant disputes, a bug that over-counted) are negative events with their own key and a reason, staff-only and audited; never deletes or edits.
- Alerts to the tenant at 80% and 100% of included credits, in the tenant's zone (Africa/Cairo by default).
- Plan change mid-period: the new plan's included credits apply per the project's proration rule (`domains/billing/proration.md`); used credits are never re-priced.

### Advanced — adds

- Prepaid credit packs are ledger entries (`domains/fintech/wallet-double-entry.md`): purchase credits the balance, each billable event debits it in the same transaction as the event; expiry rules stated in the pack.
- Fixed credits per action for predictable features ("a summary costs 2 credits"), still capped by tokens so a huge input cannot cost us more than it earns.
- Monthly margin report: provider cost (from usage and the provider's rates, in its currency) against credits billed (in EGP), per tenant and feature; a negative margin flags the rate row for review.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider `529` twice, then success | Only the successful call has usage; one event, one charge |
| Model output invalid, one repair call succeeds | Tenant charged for the delivered call only; the repair is our cost (`Billable = false` in the cost table) |
| User stops a streamed answer after 300 tokens | Charged for the tokens used, shown on the usage page as "stopped" |
| Worker crashes after the call and the job reruns | `EventKey = ai:<CallId>` already exists; no second event |
| Provider raises prices on the 15th | New rate row effective the 15th; earlier events keep their `RateId`; the tenant's price changes only if the owner changes ours |
| Call at 23:59:59 on the 31st, Africa/Cairo | Counted in the old period by `OccurredAt` in the tenant zone (`backend/data/time-zones.md`) |
| Credits exhausted, overage off | `429 AI_BUDGET_EXCEEDED` before the call, with the reset time |
| Two parallel calls race for the last 50 credits | Atomic conditional reservation of `ai/cost-limits.md`: one passes, one gets `429` |
| 1,000 calls of 0.3 credits each | Each stored as 300 millicredits; the period sums to 300 credits; no per-call rounding to whole credits |
| `GET /tenants/:id/ai-usage` with another tenant's id | Session tenant only → `404` |
| Data at 100×: 50M AI events a month | `UsageEvents` partitioned by month; a daily rollup per `(TenantId, Feature, Day)` feeds the usage page and the invoice; no page scans raw events |
| Twice / parallel: the overage invoice job runs twice | Period close plus the unique index `Invoices (SubscriptionId, PeriodStart)` of `domains/billing/subscriptions.md`; one invoice |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TUsage = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }

export function MilliCredits(U: TUsage, R: TCreditRate, IsBatch: boolean) {
  const Raw =
    BigInt(U.input_tokens) * R.InputPerMTok +
    BigInt(U.output_tokens) * R.OutputPerMTok +
    BigInt(U.cache_read_input_tokens ?? 0) * R.CacheReadPerMTok +
    BigInt(U.cache_creation_input_tokens ?? 0) * R.CacheWritePerMTok
  const Discounted = IsBatch ? (Raw * (10_000n - R.BatchDiscountBps)) / 10_000n : Raw
  return (Discounted + 999_999n) / 1_000_000n
}

export async function BillAiCall(Tx: TTx, Call: { Id: string; TenantId: string; Feature: string; Model: string; Usage: TUsage; IsBatch: boolean; Billable: boolean; At: Date }) {
  if (!Call.Billable) return
  const [Rate] = await Tx.select().from(AiCreditRates)
    .where(and(eq(AiCreditRates.Model, Call.Model), lte(AiCreditRates.EffectiveFrom, Call.At)))
    .orderBy(desc(AiCreditRates.EffectiveFrom)).limit(1)
  if (!Rate) throw new AppError("AI_RATE_MISSING", 500)
  const Quantity = MilliCredits(Call.Usage, Rate, Call.IsBatch)
  await Tx.insert(UsageEvents)
    .values({ TenantId: Call.TenantId, Meter: "AiCredits", Quantity, OccurredAt: Call.At, EventKey: `ai:${Call.Id}`, Feature: Call.Feature, RateId: Rate.Id })
    .onConflictDoNothing()
}
```

Rate columns are `bigint` millicredits per million tokens, so a rate like 0.4 credits per million tokens is `400n`. `BillAiCall` runs in the same transaction as the cost-table row for the call (`ai/cost-limits.md`) and the settlement of the budget reservation, so the bill, the budget and our cost cannot drift. `Feature` and `RateId` are extra columns on `UsageEvents` for explanation, so the insert is written out instead of `RecordUsage` of `domains/saas/usage-metering.md`; `onConflictDoNothing()` relies on that file's unique key (which includes `OccurredAt` once the table is partitioned). A missing rate row is an alert, never a free call or a guessed price.

Other stacks: a metering service (Stripe Meters, Orb, Lago) can receive the same event with the same key; keep the conversion and the rate table on our side.

## Verify

- [ ] `[M]` Processing the same call twice leaves one `UsageEvents` row.
- [ ] `[M]` A rate change leaves earlier events' quantities unchanged.
- [ ] `[M]` Repair and retry calls add no billable event.
- [ ] `[S]` With overage off, the call after the last credit returns `429 AI_BUDGET_EXCEEDED`.
- [ ] `[S]` The invoice overage line equals the period's credits × price, rounded once.
- [ ] `[A]` The margin report flags a feature whose provider cost exceeds its credits billed.

## Pitfalls

- **Pricing from characters or messages** → Arabic users overcharged or undercharged → tokens through the rate table.
- **Float credits** → totals that never reconcile → integer millicredits.
- **Editing the rate row** → last month's bill changes → dated rows.
- **Charging repair calls** → tenants pay for our bad prompts → our cost.

## Related

`domains/saas/usage-metering.md` · `ai/cost-limits.md` · `domains/saas/plans-limits.md` · `backend/data/money.md` · `domains/billing/vat-egypt.md` · `domains/billing/proration.md` · `domains/fintech/wallet-double-entry.md` · `backend/reliability/idempotency.md`
