# Broadcast throttling and pacing

- **Situation:** sending one message to 50,000 or 500,000 people by WhatsApp, SMS, email or push, "the provider returned 429 and half the list got nothing", WhatsApp messaging-limit tiers, a new sending domain, "the OTPs stopped while the Ramadan campaign was going out", how long a broadcast will take and what it will cost, pausing or cancelling half-way.
- **Skip when:** a few hundred messages at a time, or the provider's campaign tool sends the broadcast. The audience snapshot, per-recipient rows and claim-and-send loop: `domains/crm/email-campaigns.md` (same pattern for every channel); fairness between tenants in shared queues: `backend/reliability/tenant-fairness-noisy-neighbour.md`.
- **Decision:** every sender (provider account, sender ID, WhatsApp number, email domain) has a `SendBuckets` token bucket in Postgres, one for each stream, whose rates add up to the provider's limit; a broadcast worker claims a batch of recipient rows, takes that many tokens in one conditional `UPDATE`, sends, marks each row, and on a refusal or a provider `429` waits for the computed time and halves the stream's rate. Before start, the broadcast shows its duration and cost from the recipient count, the daily unique-recipient limit and the price, and needs approval above a threshold. Rates, shares and thresholds are defaults when the project has none; the provider's published limits and the owner's budget win. Transactional capacity reserved from marketing and no recipient sent twice are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Occasional broadcasts of a few thousand on one channel |
| Standard | Regular broadcasts of tens of thousands, several channels, transactional traffic on the same senders |
| Advanced | Hundreds of thousands per send, many tenants sharing senders, new domains or numbers warming up |

## Rules

### Minimum — always, never cut

- Recipients are rows frozen at start (`domains/crm/email-campaigns.md`): claimed in batches with `FOR UPDATE SKIP LOCKED`, marked one by one with the provider message id, so a crash or retry never sends twice; the provider idempotency key is the recipient row id.
- Tokens are taken in the database with one conditional `UPDATE … WHERE <available> >= $n RETURNING` per batch (default batch 50), never counted in each worker's memory; several workers on several servers share one bucket.
- Each sender has a transactional and a marketing bucket; their rates add up to the provider limit, and the transactional share (default 20%) is never lent to a broadcast. OTP and receipts also run on their own queues (`backend/reliability/job-priorities.md`).
- A provider `429` or throttling error: the unsent part of the batch returns to `Pending`, the worker waits for `Retry-After` (or the bucket's computed wait), and the marketing rate is halved (floor 1/s); it rises 10% per minute without errors up to the configured maximum.
- The broadcast's status (`sending`, `paused`, `canceled`) is read before every batch; pause or cancel takes effect within one batch.
- Marketing broadcasts pass consent, quiet hours and `NotAfter` per batch (`domains/messaging/consent-quiet-hours.md`); at the window end the worker stops and the remaining rows resume at the next window start.

### Standard — adds

- Provider limits are settings, read from the provider where it exposes them: WhatsApp Cloud API throughput per phone number (Meta's throughput page, checked 2026-12: 80 messages/s by default, automatic upgrade to 1,000 for eligible numbers) and the messaging limit of unique users reached outside a customer service window per rolling 24 hours, which Meta's messaging-limits page (checked 2026-12) sets per business portfolio and shares across all its numbers (read `whatsapp_business_manager_messaging_limit` on the phone number; the older `messaging_limit_tier` is deprecated; Meta changes tiers and fields, so confirm on its current page and never hard-code them); SMS transactions per second per account (confirm with the provider); email provider rate and per-receiving-domain limits.
- The WhatsApp messaging limit is a second, capped counter of distinct recipients per business portfolio per rolling 24 hours, shared by every number and tenant on that portfolio; a broadcast larger than what remains is scheduled over several days, with the plan shown before start.
- Cost estimate before start: recipients × segments (UCS-2 for Arabic, `domains/messaging/sms.md`) or × the template category price; above the tenant's approval threshold the start returns `409 BROADCAST_APPROVAL_REQUIRED` until an owner approves. The per-tenant daily cap of `security/sms-pumping-otp-fraud.md` still applies.
- Several tenants on one shared sender are served round-robin, least recently served first, at most N batches in flight per tenant (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- Health stops: WhatsApp quality rating drop, a spike of error 131049 (Meta's "not delivered to maintain healthy ecosystem engagement"; do not resend to that user for 24 h), error 130429 (throughput reached: treated like a `429`) or email complaints above threshold pause the marketing bucket (`domains/messaging/transactional-vs-marketing.md`).
- Progress (`sent`, `skipped`, `failed`, `pending`, estimated finish) is computed from recipient row counts by status, not from counters.

### Advanced — adds

- Warm-up for a new email domain or IP: a daily cap schedule (start with a few hundred to the most engaged recipients, roughly doubling per day while complaints and bounces stay low), stored as dated settings.
- Per-receiving-domain email buckets (`gmail.com`, `yahoo.com`, `outlook.com`) on top of the provider bucket.
- Pacing a broadcast to finish by a target time instead of as fast as possible, so the support team is not flooded by replies.

## Edge cases

| Case | Expected behaviour |
|---|---|
| 300,000 WhatsApp recipients, portfolio messaging limit 100,000 unique users per 24 h, 20% reserved for transactional templates | 80,000 marketing recipients a day: plan shows 4 days (80k, 80k, 80k, 60k); after approval each day re-checks consent and `NotAfter` |
| Provider returns `429` on a batch of 50 after 20 were accepted | 20 rows marked `sent` with ids, 30 back to `Pending`; worker waits `Retry-After`; marketing rate halved |
| OTPs requested during a 1M-recipient broadcast on the same SMS account | OTP takes tokens from the transactional bucket on its own queue; latency unchanged |
| Two tenants broadcast on the same shared WhatsApp number | Round-robin batches; neither starves; both draw from the same marketing bucket |
| Window ends at 21:00 with 40,000 recipients left | Worker stops; rows resume at 10:00 local next day if `NotAfter` allows, else `Expired` |
| Owner cancels mid-send | Status `canceled`; the batch in flight finishes; remaining rows `skipped` with reason `canceled` |
| Worker crashes after the provider accepted a batch, before marking | Stale `sending` rows re-queued by the sweeper; resend uses the row id as idempotency key; providers without keys are reconciled against their log first |
| 20 workers ask for 10 tokens each from a bucket holding 100 | Exactly 10 succeed (row lock serialises the conditional update); the rest wait the computed time |
| Tenant user starts a broadcast to an uploaded list of numbers | Only contacts with recorded consent are in the snapshot; cost above the threshold needs approval; the tenant daily cap stops the rest |
| Data at 100×: 1M SMS recipients on an 80/s account, marketing bucket 64/s (80%) | About 4.3 hours (1,000,000 ÷ 64 = 15,625 s); the bucket row is updated once per batch of 50 (about 1.3 updates/s); recipients read through the partial index `(BroadcastId, Id) WHERE "Status" = 'pending'` |
| Twice / parallel: "Start" pressed twice | The guarded `draft → sending` transition succeeds once; the second gets `409 CAMPAIGN_ALREADY_SENDING` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function TakeTokens(Tx: TTx | TDb, Key: string, Count: number) {
  const Rows = await Tx.execute<{ Tokens: number }>(sql`
    WITH C AS (SELECT clock_timestamp() AS T)
    UPDATE "SendBuckets" B
    SET "Tokens" = LEAST(B."Burst", B."Tokens" + GREATEST(0, EXTRACT(EPOCH FROM C.T - B."UpdatedAt")) * B."RatePerSecond") - ${Count},
        "UpdatedAt" = GREATEST(B."UpdatedAt", C.T)
    FROM C
    WHERE B."Key" = ${Key} AND LEAST(B."Burst", B."Tokens" + GREATEST(0, EXTRACT(EPOCH FROM C.T - B."UpdatedAt")) * B."RatePerSecond") >= ${Count}
    RETURNING B."Tokens"`)
  if ([...Rows].length > 0) return { Ok: true as const }
  const [B] = await Tx.select({ Tokens: SendBuckets.Tokens, Rate: SendBuckets.RatePerSecond }).from(SendBuckets).where(eq(SendBuckets.Key, Key))
  if (!B) throw new AppError("SEND_BUCKET_MISSING", 500, { Key })
  return { Ok: false as const, WaitSeconds: Math.ceil(Math.max(1, (Count - B.Tokens) / B.Rate)) }
}

export const SlowDown = (Key: string) => Db.update(SendBuckets)
  .set({ RatePerSecond: sql`GREATEST(${SendBuckets.MinRatePerSecond}, ${SendBuckets.RatePerSecond} / 2)` }).where(eq(SendBuckets.Key, Key))

export async function BroadcastBatch(Job: { data: { TenantId: string; BroadcastId: string } }) {
  const { TenantId, BroadcastId } = Job.data
  const B = await LoadBroadcast(TenantId, BroadcastId)
  if (!B || B.Status !== "sending") return
  const Key = `${B.Channel}:${B.SenderId}:Marketing`
  const Claimed = await ClaimRecipients(TenantId, BroadcastId, 50)
  if (Claimed.length === 0) return FinishBroadcast(TenantId, BroadcastId)
  const Tokens = await TakeTokens(Db, Key, Claimed.length)
  if (!Tokens.Ok) {
    await ReleaseRecipients(TenantId, Claimed.map((R) => R.Id))
    return Boss.send("BroadcastBatch", Job.data, { startAfter: Tokens.WaitSeconds })
  }
  const Results = await SendEach(B, Claimed)
  await MarkResults(TenantId, Results)
  const Throttled = Results.find((R) => R.Status === "Throttled")
  if (Throttled) await SlowDown(Key)
  await Boss.send("BroadcastBatch", Job.data, Throttled ? { startAfter: Throttled.RetryAfterSeconds ?? 5 } : undefined)
}
```

`ClaimRecipients` is the `FOR UPDATE SKIP LOCKED` claim of `domains/crm/email-campaigns.md` (re-checking consent, suppression and the window inside it); `ReleaseRecipients` and `MarkResults` update with `TenantId` and `inArray`; `MarkResults` puts throttled rows back to `pending`. A recovery job raises `RatePerSecond` by 10% per clean minute up to `MaxRatePerSecond`. `Burst` must be at least the batch size (50), or `TakeTokens` never succeeds. `SendBuckets` is only for message sending; every other provider scope (syncs, lookups, Graph API calls) uses `ProviderBuckets` of `integrations/provider-quotas.md`, and a `PausedUntil` set there for the same provider account also stops the broadcast. The `UPDATE` reads `clock_timestamp()` once in the CTE; `GREATEST(0, …)` covers a statement that waited for the row lock behind a newer update. The bucket statement was run on PostgreSQL 16: 20 parallel takes of 10 from 100 tokens, exactly 10 succeeded.

## Verify

- [ ] `[M]` Killing a worker mid-broadcast and restarting sends every recipient exactly once.
- [ ] `[M]` A load test of OTP requests during a large broadcast keeps OTP send latency within its target.
- [ ] `[M]` With a provider mock returning `429`, no recipient is lost or sent twice and the rate halves.
- [ ] `[S]` A broadcast larger than the WhatsApp tier shows a multi-day plan before start.
- [ ] `[S]` Cost above the threshold returns `409 BROADCAST_APPROVAL_REQUIRED` until approved.
- [ ] `[A]` A new domain's daily cap follows the warm-up schedule.

## Pitfalls

- **`setTimeout`-based throttling per worker** → three servers send three times the limit → shared bucket in the database.
- **One bucket for everything** → a campaign eats the OTP budget → per-stream buckets that add up to the limit.
- **Retrying the whole batch after a partial `429`** → the accepted part is sent twice → mark per recipient, retry only the unsent.
- **Ignoring the WhatsApp daily tier** → hundreds of thousands of failed sends and a quality hit → plan over days.

## Related

`domains/crm/email-campaigns.md` · `domains/messaging/transactional-vs-marketing.md` · `domains/messaging/consent-quiet-hours.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `backend/reliability/job-priorities.md` · `backend/reliability/rate-limit.md` · `integrations/provider-quotas.md` · `security/sms-pumping-otp-fraud.md`
