# Provider rate limits and quotas

- **Situation:** a provider answers `429 Too Many Requests`, "Google says quota exceeded", Meta throttles the whole app because one client ran a big sync, the SMS credit ran out mid-campaign, Amazon or Shopify limits per operation, a daily meeting-creation cap, scaling from 2 to 20 servers and getting banned, OTPs delayed behind a bulk job.
- **Skip when:** limits we impose on our own users: `backend/reliability/rate-limit.md` and `backend/reliability/quotas-soft-limits.md`. Concurrency compartments per dependency: `quality/reliability/bulkheads.md`. Timeouts, retry counts and breakers: `quality/reliability/timeouts-retries.md`.
- **Decision:** every limit a provider imposes on us is a row with its scope (our whole app, one connection, one operation) and window; jobs take tokens from a shared bucket per scope with one atomic statement before calling, a `429` pauses that scope until the provider's reset and re-schedules the job without counting it as a failure, daily or monthly quotas are counted per provider period with headroom reserved for interactive work (OTP, checkout), and app-wide quotas are shared fairly between tenants. Limits and names are defaults when the project has none; the provider's published limits and the owner's priorities win; atomic token taking and never retrying faster than the provider allows are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider and server: honour `Retry-After`, bounded retries, calls from jobs |
| Standard | Several servers or tenants: shared bucket per scope, pause on `429`, daily quota counter, priority headroom, alerts at 80% |
| Advanced | App-wide quotas shared by many tenants: fair shares, header-driven limits, quota dashboards, quota increase requests planned ahead |

## Rules

### Minimum — always, never cut

- Bulk provider work (syncs, campaigns, pushes) runs in jobs, never in a request handler that a user can repeat.
- Honour the provider's signal: `Retry-After` (seconds or a date), or its documented reset headers; never retry sooner, and never retry a `429` in a tight loop.
- A throttled job is re-scheduled with a delay (`startAfter`) and keeps its attempt count; `429` is not an error that dead-letters a job after three tries.
- Limits are per provider scope, written down from the provider's docs: `ProviderLimits (Provider, Scope, Operation, WindowSeconds, Limit, Source, CheckedAt)`; a limit nobody confirmed is set conservatively and marked unconfirmed.
- Every user-triggered call that costs money or quota (SMS, OTP, LLM, maps) also has a per-user and per-tenant limit on our side, so an attacker cannot spend the provider quota (`security/sms-pumping-otp-fraud.md`).

### Standard — adds

- Shared token bucket per scope in Postgres: `ProviderBuckets (Scope, Tokens double precision, Capacity, RefillPerSecond, UpdatedAt, PausedUntil)`; one `UPDATE … RETURNING` refills by elapsed time and takes tokens only if enough remain, so 20 instances together never exceed the limit. Above a few hundred takes per second per scope, move the bucket to Redis or let each worker lease 10 tokens at a time.
- Split with messaging: `ProviderBuckets` meter API calls (sync, lookups, management endpoints); outgoing messages (SMS, WhatsApp, email) are paced only by the per-sender `SendBuckets` of `domains/messaging/broadcast-throttling.md`, so a send never takes from both.
- Scope names: `<Provider>:App` for limits on our app or project (Meta app rate limits, a Google Cloud project quota), `<Provider>:Conn:<ConnectionId>` for per-account limits (a Shopify store, an Amazon seller), and an `:Op:<Name>` suffix where the provider limits per operation.
- On `429`: set `PausedUntil` on the scope to the reset time from the response, so every worker stops at once instead of each discovering the limit; log the scope and reset, alert if a scope is paused more than a few times an hour.
- Where the provider returns usage headers (remaining calls, a usage percentage, the current limit), the adapter records them and lowers the bucket's rate before hitting `429`.
- Period quotas (daily, monthly, credits): `ProviderUsage (Scope, PeriodKey, Used, Limit)` with a conditional increment `WHERE "Used" + $n <= "Limit"`; `PeriodKey` uses the provider's reset zone (Google's daily quotas reset at midnight Pacific time, per Google's docs), not Cairo's midnight.
- Priority: interactive work (payment, checkout lookups) has a reserved share (default 20% of each bucket and period); bulk jobs may not take the last 20%. Bulk queues run below the limit, not at it.
- Fair sharing of app-wide scopes: each tenant takes from its own sub-bucket sized `Limit ÷ active tenants` (with a floor), refilled from the shared one, so one tenant's 200,000-row sync cannot use the whole app quota (`backend/reliability/tenant-fairness-noisy-neighbour.md`).
- Alerts at 80% of any period quota, and when prepaid credit (SMS balance) falls below N days of average use.

### Advanced — adds

- A quota dashboard per provider and scope: usage, pauses, reserved share consumed, forecast to period end.
- Quota increases requested ahead of a known peak (Ramadan campaign, Black Friday) with the provider's lead time noted in `ProviderLimits`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `429` with `Retry-After: 30` during a sync | Scope paused 30 s; all jobs on that scope delayed; none counted as failed; sync resumes on its own |
| `429` with no `Retry-After` | Pause with exponential backoff from 5 s, capped at 5 minutes, with jitter |
| 20 instances each believing they may send 50/s | Shared bucket: the provider sees at most 50/s in total |
| Tenant A starts a 150,000-message campaign while tenant B's customers need OTPs | Messages are paced by `SendBuckets`, one per sender and stream (`domains/messaging/broadcast-throttling.md`): the campaign stream cannot use the OTP stream's rate, so OTPs go out within seconds |
| Daily quota exhausted at 15:00 Cairo | Bulk jobs wait until the provider's reset; interactive calls use the reserved part; alert sent at 80% earlier in the day |
| Provider lowers our limit without notice | Usage headers lower the bucket rate; repeated `429`s alert so the limit row is updated |
| Attacker triggers thousands of OTP sends to burn our SMS quota | Our per-user, per-IP and per-tenant limits refuse them before any send bucket (`security/sms-pumping-otp-fraud.md`) |
| Cross-tenant: one tenant's own connection hits its per-account limit | Only that connection's scope pauses; other tenants' connections keep working |
| Data at 100×: 2,000 connections each with its own bucket, 300 takes/s overall | One row per scope, each touched only by its own jobs; no single hot row; rows for inactive connections created lazily |
| Twice / parallel: two workers take the last token at the same moment | The conditional `UPDATE` lets one through; the other gets no row and re-schedules |

## Example — Standard, Bun + Drizzle

```ts
export async function TakeProviderTokens(Scope: string, Count = 1, Interactive = false) {
  const Floor = Interactive ? 0 : 0.2
  const Rows = await db.execute<{ Tokens: number }>(sql`
    UPDATE "ProviderBuckets" SET
      "Tokens" = LEAST("Capacity", "Tokens" + EXTRACT(EPOCH FROM (now() - "UpdatedAt")) * "RefillPerSecond") - ${Count},
      "UpdatedAt" = now()
    WHERE "Scope" = ${Scope}
      AND ("PausedUntil" IS NULL OR "PausedUntil" < now())
      AND LEAST("Capacity", "Tokens" + EXTRACT(EPOCH FROM (now() - "UpdatedAt")) * "RefillPerSecond") - ${Count} >= "Capacity" * ${Floor}
    RETURNING "Tokens"`)
  return Rows.length > 0
}

export async function PauseScope(Scope: string, RetryAfterHeader: string | null) {
  const Seconds = ParseRetryAfter(RetryAfterHeader) ?? 5
  await db.execute(sql`
    UPDATE "ProviderBuckets" SET "PausedUntil" = GREATEST(COALESCE("PausedUntil", now()), now() + make_interval(secs => ${Math.min(Seconds, 3600)}))
    WHERE "Scope" = ${Scope}`)
}

export async function CallWithQuota<T>(Scope: string, Job: TJobContext, Call: () => Promise<Response>, Read: (R: Response) => Promise<T>) {
  if (!(await TakeProviderTokens(Scope))) return Job.RescheduleIn(1 + Math.random() * 2)
  const Res = await Call()
  if (Res.status === 429) {
    await PauseScope(Scope, Res.headers.get("Retry-After"))
    return Job.RescheduleIn(ParseRetryAfter(Res.headers.get("Retry-After")) ?? 5)
  }
  return Read(Res)
}
```

`ParseRetryAfter` accepts seconds or an HTTP date and returns seconds, bounded to one hour. `Job.RescheduleIn` sends a new job with `startAfter` and the same data and attempt count, then completes the current one. `Call` uses `OutboundFetch` with `Retries: 1` (a single attempt), so the `429` response reaches this function instead of `OutboundFetch` sleeping or throwing `RATE_LIMITED_UPSTREAM`. Bulk message sends keep the per-sender `SendBuckets` of `domains/messaging/broadcast-throttling.md`; this bucket is for every other provider scope. Each `TakeProviderTokens` is its own short statement, outside any transaction that would wait on the provider.

Other stacks: Redis-based limiters (`rate-limiter-flexible`, Bottleneck with Redis) implement the same shared bucket; keep the pause-on-429 and the reserved share.

## Verify

- [ ] `[M]` A stub answering `429` with `Retry-After: 10` is not called again for 10 seconds.
- [ ] `[M]` A throttled job is not dead-lettered after three `429`s.
- [ ] `[S]` 20 workers against a stub limited to 50/s produce no `429`s over a minute.
- [ ] `[S]` During a bulk campaign using all bulk tokens, an OTP send still succeeds within 5 seconds.
- [ ] `[A]` One tenant's large sync leaves other tenants' syncs progressing at their fair share.

## Pitfalls

- **Per-instance limits** → the provider sees N times the allowed rate after scaling out → shared bucket.
- **Treating `429` as a failure** → jobs dead-letter during every busy hour → pause and reschedule.
- **Bulk and interactive work in one bucket** → OTPs wait behind a campaign → reserved share.
- **Daily quota counted by Cairo midnight** → hours of false "quota left" → the provider's reset zone.

## Related

`quality/reliability/bulkheads.md` · `quality/reliability/timeouts-retries.md` · `backend/reliability/tenant-fairness-noisy-neighbour.md` · `backend/reliability/background-jobs.md` · `security/sms-pumping-otp-fraud.md` · `integrations/per-tenant-connections-credentials.md`
