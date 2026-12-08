# Retries, dead letters and replay

- **Situation:** jobs or outbox events that keep failing, "the job failed 5 times and then what?", a message that crashes the worker every time, an admin screen to retry failed jobs, replaying after a bug fix, "we fixed the bug, now resend the 3,000 failed ones".
- **Skip when:** there is no queue or outbox yet: start with `backend/reliability/background-jobs.md` (retry policy, `singletonKey`) and `architecture/events-side-effects.md` (outbox, `Dead` status). This file covers what happens after retries run out.
- **Decision:** every failure is classified as transient (retry with backoff and jitter inside a retry budget of attempts and total age), permanent (no retry) or poison (crashes or times out the worker); permanent and exhausted ones land in one `DeadLetters` table with the payload, error and a fingerprint, are grouped by fingerprint for operators, and are replayed only by an explicit, audited, rate-limited action into the same idempotent handler. Names and numbers are defaults when the project has none, and the owner's or project's existing ones win; idempotent handlers and the tenant filter in the admin screen are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few job types: dead state visible, manual retry |
| Standard | Production: classification, fingerprint grouping, bulk replay, alerts |
| Advanced | High volume: per-tenant isolation of failures, automatic parking of a failing dependency (circuit breaker) |

## Rules

### Minimum — always, never cut

- Handlers throw typed errors: `TransientError` (timeout, `5xx`, `429`, connection reset, deadlock `40P01`, serialization `40001`) or `PermanentError` (validation, `400`/`401`/`403`/`404`/`422` from a provider, missing configuration). Unknown errors count as transient.
- Permanent errors skip retries and go straight to dead letters with the reason; never retry a `400` five times.
- The attempt is counted when a worker claims the message, not when it fails, so a message that kills the process still reaches its limit.
- A dead letter keeps the original message id, queue, payload, attempts, first and last failure time, last error (message, code, redacted response) and `TenantId`. Payloads hold ids, never secrets (`backend/reliability/background-jobs.md`).
- Nothing is dropped silently: every message ends `Done`, `Skipped` with a reason, or in `DeadLetters`.
- Replay sends the original message id, so the idempotent handler skips work already done (`backend/reliability/idempotency.md`).

### Standard — adds

- Retry budget per type: attempts (default 8) **and** total age (default 24 h); backoff `30 s × 2^attempt` with full jitter, capped at 1 h; `Retry-After` from the dependency is honoured.
- Fingerprint = queue + error code + top stack frame (no ids or timestamps), so 3,000 failures from one bug are one group on the admin screen with a count and a sample.
- Replay by id, by fingerprint or by time range, as a job that re-enqueues at a bounded rate (default 50/s) and records `ReplayedAt`, `ReplayedBy`, `ReplayCount`; a replay that fails again returns to dead letters with `ReplayCount + 1`.
- Discard needs a reason and is audited (`backend/data/audit-log.md`); payloads are never edited in place: fix the code or the data, then replay.
- Alert when dead letters of a queue grow past a threshold in 15 minutes, or any money-related queue gets one (`quality/observability/alerting.md`).
- Dead letters kept 30 days (setting) and purged by a scheduled job; replay older ones only after checking they still make sense.
- The admin screen lists only what the operator may see; tenant admins see their own tenant's failures, filtered by `TenantId`.

### Advanced — adds

- Circuit breaker per dependency: after N transient failures in a window, park new messages for that dependency (delay, not dead-letter) until a probe succeeds.
- One tenant's poison messages do not slow others: per-tenant concurrency and separate retry lanes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider returns `400 invalid phone` | `PermanentError`; no retries; dead letter with reason `PROVIDER_REJECTED` |
| Provider returns `503` with `Retry-After: 120` | Retried after at least 120 s, within the budget |
| Message makes the worker run out of memory every time | Attempt counted at claim; after the limit it is dead-lettered as `POISON` and other messages keep flowing |
| Job times out at 5 min on each attempt | Treated as transient until the budget ends, then dead letter with `TIMEOUT`; the handler was idempotent, so partial work is safe to redo |
| 3,000 failures from one deploy bug | One fingerprint group; after the fix, "replay group" re-enqueues at 50/s; each handler skips work already done |
| Replay of a message whose record was deleted since | Handler finds nothing, completes as `Skipped` with a log line |
| Operator replays the same group twice by accident | Replay job sent with `singletonKey = Replay:<Fingerprint>` on a queue created with `policy: "exclusive"`, so a second request while one is queued or running is refused; even if both run, handlers are idempotent: one effect |
| Payment capture job dead-lettered | Immediate alert; replay only after checking the provider (`domains/fintech/reconciliation.md`), never blind |
| Tenant admin opens the failure screen | Sees only their tenant's dead letters; another tenant's id → `404` |
| Data at 100×: 1M dead letters after an outage | Indexes `(Queue, Fingerprint, CreatedAt)` and `(TenantId, Queue, CreatedAt)` for the tenant screen, unique `MessageId`; the screen shows grouped counts, keyset paging; replay streams by keyset, never loads all ids |
| Twice / parallel: two workers claim the same retry | The queue's lock prevents it; the handler's idempotency makes it harmless if it happens |

## Example — Standard, Bun + pg-boss + Drizzle

```ts
export class PermanentError extends Error { constructor(public Code: string, Message?: string) { super(Message ?? Code) } }

export function Classify(Err: unknown): "Transient" | "Permanent" {
  if (Err instanceof PermanentError) return "Permanent"
  if (Err instanceof ProviderError && [400, 401, 403, 404, 422].includes(Err.Status)) return "Permanent"
  return "Transient"
}

export function Handle<T>(Queue: string, Fn: (Data: T, JobId: string) => Promise<void>) {
  return async ([Job]: Job<T>[]) => {
    try {
      await Fn(Job.data, Job.id)
    } catch (Err) {
      if (Classify(Err) === "Transient") throw Err
      await RecordDeadLetter(Queue, Job, Err, "Permanent")
    }
  }
}

export async function RecordDeadLetter(Queue: string, Job: Job<unknown>, Err: unknown, Kind: string) {
  const E = Err instanceof Error ? Err : new Error(String(Err))
  await Db.insert(DeadLetters).values({
    MessageId: Job.id, Queue, Kind, Payload: Job.data, TenantId: (Job.data as { TenantId?: string }).TenantId ?? null,
    ErrorCode: PgCode(E) ?? (E as { Code?: string }).Code ?? E.name, ErrorMessage: PgCode(E) ? null : Redact(E.message).slice(0, 2000),
    Fingerprint: Fingerprint(Queue, E),
  }).onConflictDoUpdate({ target: DeadLetters.MessageId, set: { LastFailedAt: sql`now()`, ErrorMessage: sql`excluded."ErrorMessage"`, ReplayCount: sql`${DeadLetters.ReplayCount} + 1` } })
}

await Boss.createQueue("Sms.Send", { retryLimit: 8, retryBackoff: true, retryDelay: 30, retryDelayMax: 3600, expireInSeconds: 300, deadLetter: "Sms.Send.Dead" })
await Boss.work("Sms.Send", Handle("Sms.Send", SendSms))
await Boss.work("Sms.Send.Dead", { includeMetadata: true }, async ([Dead]) => {
  await RecordDeadLetter("Sms.Send", { ...Dead, id: Dead.sourceId ?? Dead.id }, Dead.sourceOutput ?? "RETRIES_EXHAUSTED", "Exhausted")
})
```

A database error is stored as its SQLSTATE only (`PgCode`, `backend/data/advisory-locks.md`): a Drizzle error's message carries the SQL and every bound value. The dead-letter queue receives a copy of the payload of every job that exhausted its retries (expiry counts as a failed attempt); with `includeMetadata` the copy carries `sourceId` (the failed job's id) and `sourceOutput` (its last error), so the source job need not still exist. Its worker moves them into `DeadLetters` under the original job id, which the admin screen reads. `Fingerprint` hashes the queue, the error code and the first stack frame inside `Src/`. Written for pg-boss 12 (`import { PgBoss, type Job } from "pg-boss"`); on an older major, check the option names.

Other stacks: BullMQ `failed` event plus a DLQ table; SQS and RabbitMQ have native DLQs, but keep the fingerprint grouping and audited replay.

## Verify

- [ ] `[M]` A handler throwing `PermanentError` runs once and appears in dead letters with its reason.
- [ ] `[M]` A message that kills the worker reaches dead letters after the attempt limit; other messages still finish.
- [ ] `[S]` 100 failures from one bug show as one group; replaying it after a fix succeeds and produces no duplicate effect.
- [ ] `[S]` Discard without a reason is rejected; with a reason it writes an audit entry.
- [ ] `[S]` A tenant admin cannot see another tenant's dead letters.

## Pitfalls

- **Retrying every error the same way** → five useless calls per invalid phone and a delayed queue → classify.
- **Counting attempts on failure only** → a crashing message loops forever → count at claim.
- **Editing the payload in the dead-letter table and replaying** → untraceable data changes → fix the source, replay unchanged.
- **Bulk replay at full speed** → the dependency that just recovered goes down again → bounded rate.

## Related

`backend/reliability/background-jobs.md` · `architecture/events-side-effects.md` · `backend/reliability/idempotency.md` · `quality/reliability/timeouts-retries.md` · `quality/observability/alerting.md` · `backend/reliability/webhooks-outgoing.md`
