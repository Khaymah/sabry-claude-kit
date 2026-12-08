# Multi-step operations across systems (sagas)

- **Situation:** one business action that calls several outside systems or services in order: reserve stock, charge the card, book the courier, send the SMS; "payment succeeded but shipment failed", "we charged the customer and the order failed", undo steps that already happened, a provisioning flow that half-finished.
- **Skip when:** every step is a write in our own database: one transaction (`backend/data/batch-edits.md`). A single external call plus our write: `backend/reliability/outbound-calls.md` and `backend/reliability/idempotency.md`. Side effects that never need undoing (emails): `architecture/events-side-effects.md`.
- **Decision:** the action is a persisted saga: a `Sagas` row holds the type, the current step and the status, each step runs in a job, calls the outside system with an idempotency key `<SagaId>:<Step>:<run|undo>`, and records its outcome with a conditional update; a permanent failure runs the compensations of completed steps in reverse order, each idempotent and retried until done, and a compensation that keeps failing stops in `CompensationFailed` with an alert for a human. No database transaction spans a network call. Status names, retry counts and deadlines are defaults when the project has none; tenant scoping, idempotent steps and never-silent compensation failures are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two outside steps: persisted status, idempotency keys, one compensation |
| Standard | Three or more steps, money involved: step log, deadlines, cancel, alerts |
| Advanced | Many saga types or separate services: versioned definitions, admin console to retry or resolve |

## Rules

### Minimum — always, never cut

- Order steps so the hardest to undo comes last: reserve (cheap to release) → authorize payment → book courier → capture payment → notify. Capture and messages to customers come after everything that can still fail.
- A timeout is an unknown outcome, never a failure: retry with the same idempotency key, or query the provider's status, before deciding to compensate.
- Every step and every compensation is idempotent on our side (conditional update on the saga row) and on the provider's side (the step's idempotency key).
- Compensation is a business action, not a delete: a refund or void, a courier cancellation, a stock release, a message to the customer.
- A failed compensation is never swallowed: after its retries it sets `CompensationFailed`, alerts, and appears in an admin list.
- The saga row carries `TenantId`; every job sets the tenant context from it and every query filters by it.

### Standard — adds

- `Sagas(Id, TenantId, Type, Version, AggregateId, Status, StepIndex, CancelRequested boolean, Data jsonb, NextRunAt, DeadlineAt, LastErrorCode, CreatedAt, UpdatedAt)` and `SagaSteps(TenantId, SagaId, Step, Attempt, Direction, Outcome, ProviderRef, At)` as the timeline.
- One active saga per aggregate: partial unique index `("TenantId", "AggregateId", "Type") WHERE "Status" IN ('Running', 'Compensating')`; a second start → `409 SAGA_IN_PROGRESS`.
- Errors are classified: retryable (timeout, 5xx, rate limit) → job retry with backoff; permanent (card declined, address rejected) → compensate now.
- A deadline per saga (default 30 minutes, or the payment authorization's lifetime) moves a stuck saga to compensation.
- User cancel sets the `CancelRequested` flag (a column, not a status, so the runner's conditional update on `Status` and `StepIndex` still records the step in flight); the runner finishes that step, then compensates; after the pivot step (capture) cancel is a refund flow, not a saga cancel.
- The client sees `202` and a status (`backend/api/long-running-operations.md`); the order shows `Processing`, `Confirmed` or `Failed` with a reason code.
- Provider webhooks for a step find the saga by `ProviderRef` and only wake the runner; the runner decides.

### Advanced — adds

- Definitions are versioned; an in-flight saga finishes on the version it started with.
- Admin actions: retry a step, mark a compensation done by hand with a note, all audit-logged (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Courier booking rejected permanently after payment authorized | Void the authorization, release stock, order `Failed` with `SHIPPING_UNAVAILABLE`, customer told; no capture ever happened |
| Payment capture call times out | Same idempotency key retried or status queried; compensation only after a confirmed failure |
| Worker dies after the provider succeeded, before the step was saved | Retry sends the same key; the provider returns the first result; the step is recorded once |
| Void-authorization compensation fails 8 times over 6 hours | `CompensationFailed`, alert to the owner, order flagged; nothing hidden |
| User cancels while the courier step runs | Courier step finishes, then cancellation and void run in reverse order |
| Double-click starts a second saga for the same order | Partial unique index → `409 SAGA_IN_PROGRESS` with the running saga's id |
| Attacker: `GET /sagas/<another tenant's id>` or a status for a foreign order | `404`, same as a missing id |
| Provider webhook arrives before our step outcome is written | Looked up by `ProviderRef`; the runner retries until the step is recorded, the webhook only wakes it |
| Saga still `Running` past `DeadlineAt` | A sweeper moves it to compensation; stock is not held forever |
| Data at 100×: 5,000 sagas per hour | One job per step on pg-boss; the sweeper runs every minute and reads due sagas in batches of 500 through a partial index `("NextRunAt") WHERE "Status" IN ('Running', 'Compensating')`; `SagaSteps` purged after 90 days in batches |
| Twice / parallel: the same step job delivered twice | The second conditional update (`WHERE "StepIndex" = $s AND "Status" = 'Running'`) matches nothing; the provider call is deduplicated by its key |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TOutcome = { Kind: "Done"; Ref?: string } | { Kind: "Retry"; Code: string } | { Kind: "Permanent"; Code: string }
type TStep = { Name: string; Run: (S: TSaga, Key: string) => Promise<TOutcome>; Compensate?: (S: TSaga, Key: string) => Promise<TOutcome> }

export const CheckoutSaga: TStep[] = [
  { Name: "ReserveStock", Run: ReserveStockStep, Compensate: ReleaseStockStep },
  { Name: "AuthorizePayment", Run: AuthorizeStep, Compensate: VoidAuthorizationStep },
  { Name: "BookCourier", Run: BookCourierStep, Compensate: CancelCourierStep },
  { Name: "CapturePayment", Run: CaptureStep },
  { Name: "NotifyCustomer", Run: NotifyStep },
]

export async function AdvanceSaga(Job: { SagaId: string; TenantId: string }) {
  const Saga = await InTenant(Job.TenantId, async (Tx) => {
    const [Row] = await Tx.select().from(Sagas).where(and(eq(Sagas.TenantId, Job.TenantId), eq(Sagas.Id, Job.SagaId)))
    return Row
  })
  if (!Saga || (Saga.Status !== "Running" && Saga.Status !== "Compensating")) return
  const Forward = Saga.Status === "Running"
  const Step = CheckoutSaga[Saga.StepIndex]
  const Key = `${Saga.Id}:${Step.Name}:${Forward ? "run" : "undo"}`
  const Result = Forward ? await Step.Run(Saga, Key) : await (Step.Compensate?.(Saga, Key) ?? Promise.resolve<TOutcome>({ Kind: "Done" }))
  if (Result.Kind === "Retry") throw new RetryableError(Result.Code)
  const Next = NextState(Saga, Forward, Result, CheckoutSaga.length)
  await InTenant(Saga.TenantId, async (Tx) => {
    const [Row] = await Tx.update(Sagas)
      .set({ Status: Next.Status, StepIndex: Next.StepIndex, LastErrorCode: Next.ErrorCode, NextRunAt: sql`now() + interval '5 minutes'`, UpdatedAt: sql`now()` })
      .where(and(eq(Sagas.TenantId, Saga.TenantId), eq(Sagas.Id, Saga.Id), eq(Sagas.StepIndex, Saga.StepIndex), eq(Sagas.Status, Saga.Status)))
      .returning({ Status: Sagas.Status })
    if (Row) await Tx.insert(SagaSteps).values({ TenantId: Saga.TenantId, SagaId: Saga.Id, Step: Step.Name, Direction: Forward ? "Run" : "Undo", Outcome: Result.Kind, ProviderRef: Result.Kind === "Done" ? Result.Ref ?? null : null })
    if (Row && (Row.Status === "Running" || Row.Status === "Compensating")) await Enqueue(Tx, Saga.TenantId, "saga.advance", { SagaId: Saga.Id })
  })
}
```

`NextState` moves forward on `Done`, switches to `Compensating` at the previous step on `Permanent`, walks the index down while compensating, and ends in `Completed`, `Failed` (all compensations done) or `CompensationFailed`. A forward run that reads `CancelRequested` before the pivot step skips `Run` and moves to `Compensating` at the previous step with the same conditional update. Retries and backoff come from the queue (`import { PgBoss } from "pg-boss"`, `retryLimit`, `retryBackoff`); when a compensation exhausts them, the failed-job handler sets `CompensationFailed` and alerts. The provider call runs between two short `InTenant` transactions (`backend/data/multi-tenancy.md`; read, then conditional update plus the `SagaSteps` row), never inside one; the job payload carries `SagaId` and `TenantId`, never card data or provider tokens. The next step is enqueued with `Enqueue(Tx, TenantId, …)` (`backend/reliability/background-jobs.md`, an `Outbox` row) in the same transaction as the step's outcome, so it exists if and only if the outcome committed; the sweeper re-enqueues sagas whose `NextRunAt` has passed (a job lost to a crash, or a deadline).

## Verify

- [ ] `[M]` Forcing the courier step to fail permanently ends with stock released and the authorization voided, no capture.
- [ ] `[M]` Killing the worker right after a provider call and retrying produces one provider charge (sandbox).
- [ ] `[S]` Two starts for one order: one saga, one `409`.
- [ ] `[S]` A compensation that always fails ends in `CompensationFailed` and raises an alert.
- [ ] `[S]` A saga past its deadline is compensated by the sweeper.

## Pitfalls

- **Capturing payment first** → every later failure needs a refund with fees and delays → authorize early, capture last.
- **Treating a timeout as failure** → refund for a charge that never happened, or a double charge on retry → same key, then status query.
- **One database transaction around the provider calls** → locks held for seconds and rollback cannot undo the charge → persisted steps.
- **Compensation errors only logged** → the customer stays charged with no order → `CompensationFailed` plus alert.

## Related

`architecture/events-side-effects.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/reliability/retries-dead-letters.md` · `domains/payments-egypt/gateway-refunds-voids.md` · `architecture/when-to-split-service.md`
