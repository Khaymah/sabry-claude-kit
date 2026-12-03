# Action endpoints (approve, cancel, send, recalculate)

- **Situation:** an endpoint that does something rather than edit fields: approve, cancel, void, send the invoice, mark as delivered, recalculate prices, "should it be `PATCH { Status }` or `POST /approve`", "preview the totals before saving", "the button was clicked twice and the email went twice".
- **Skip when:** the transition rules and history table themselves (`backend/workflows/state-machines.md`); acting on many selected rows (`backend/workflows/bulk-operations.md`); work that takes minutes (`backend/api/long-running-operations.md`).
- **Decision:** each business intent is its own `POST /<resources>/:Id/<verb>` with its own permission and a small validated body; it runs one service function that applies a tenant-scoped guarded `UPDATE … WHERE "Status" IN (<allowed>) RETURNING`, writes history and queues side effects in the same transaction, and returns the updated resource in the same schema as `GET`. A wrong state is `409 INVALID_TRANSITION { Current, Requested }`, while an action whose target is already the current status answers `200` with the record and writes nothing (the default of `backend/workflows/state-machines.md`); actions with external side effects require an `Idempotency-Key`. Side-effect-free calculations are `POST` endpoints that never write and whose results the server recomputes at save. Route style, codes and names are defaults when the project has none; the guard, the tenant filter, per-action permission and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A record with statuses changed by buttons: one route per action, guarded update, `409` |
| Standard | Actions with emails, payments or providers: idempotency, outbox, audit, preview endpoints |
| Advanced | Destructive admin actions or provider round trips: dry runs, pending states, compensation |

## Rules

### Minimum — always, never cut

- Status never changes through `PATCH` or `PUT`; the field is not in the edit schema (`security/mass-assignment.md`).
- One route per intent, named with a business verb in kebab case: `/invoices/:Id/void`, `/orders/:Id/mark-delivered`; never `/invoices/:Id/status` with a free `Status` value, never `/doVoid`.
- Each action has its own permission (`Invoices.Void`), narrower than `Invoices.Edit` (`backend/auth/rbac.md`).
- The body holds only the action's inputs (`Reason` 3–500 characters, `DeliveredAt` within the allowed range), validated by its own Zod schema.
- The state check is in the `UPDATE`'s `WHERE`, with the tenant filter, through the one `Transition()` of `backend/workflows/state-machines.md` (history in `StatusHistory`); no row back → load the current row: missing or another tenant's → `404`, the same body as a random id; already in the target status → `200` with it and no new history or job; else `409 INVALID_TRANSITION { Current, Requested }`.
- External effects (email, SMS, provider calls, webhooks) are queued with `EnqueueMany(Tx, TenantId, Jobs)` (or `Enqueue`) in the transaction and run after commit (`backend/reliability/background-jobs.md`); no network call inside the transaction.

### Standard — adds

- Actions with side effects require `Idempotency-Key`; a retry replays the stored response, so a double click sends one email (`backend/reliability/idempotency.md`).
- The response is `200` with the updated resource in the `GET` schema, so the client needs no refetch.
- Every action writes its history row (actor, from, to, reason) in the same transaction (`backend/data/audit-log.md`).
- Calculations without writes (`POST /orders/quote`, `POST /shipments/estimate`) take the draft in the body, never reserve stock or numbers, and answer with `Cache-Control: no-store`. The save recomputes; when the client sends `ExpectedTotalMinor` and it differs, the save is `409 PRICE_CHANGED` with the new totals.
- The OpenAPI `operationId` is `<Resource>.<Action>` (`Invoices.Void`), so generated clients read like the business (`backend/api/openapi-docs.md`).

### Advanced — adds

- Destructive admin actions accept `DryRun: true` and return what would change without changing it.
- An action that needs a provider's answer moves to a pending state (`VoidPending`) and a job finishes or compensates it (`backend/reliability/sagas-compensation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `PATCH /invoices/:Id { "Status": "Void" }` | `Status` is not in the edit schema and is stripped; the status is unchanged |
| Void an invoice that is already `Paid` | `409 INVALID_TRANSITION { Current: "Paid", Requested: "Void" }`; nothing written |
| Two managers press "approve" at the same moment | The guarded update matches once and writes one history row; the other finds `Approved` already and gets `200` with the record, no second history row or job |
| Double click on "send invoice" with the same `Idempotency-Key` | One email job; the second request replays the first response |
| Attacker: `POST /invoices/<another tenant's id>/void` | `404 INVOICE_NOT_FOUND`, byte-for-byte the body of a random id; nothing written |
| Cashier without `Invoices.Void` | `403 FORBIDDEN` before any query |
| `Reason` of 10,000 characters, or empty | `400 VALIDATION_FAILED` with `Details` on `Reason` |
| Void an e-invoice already submitted to the tax authority | Status moves to `VoidPending` and a job sends the cancellation; the final status follows the authority's answer, never assumed |
| The email provider is down after the action committed | The action stays done; the outbox job retries the email (`backend/reliability/retries-dead-letters.md`) |
| Quote says 1,500.00 EGP, a price changed before save | Save recomputes 1,550.00; with `ExpectedTotalMinor: "150000"` it answers `409 PRICE_CHANGED` with the new totals |
| Data at 100×: 5M invoices, 50 actions/s | Each action is one primary-key `UPDATE` with the tenant filter plus one history insert and one outbox insert; cost does not grow with the table |
| Twice / parallel: the same void retried after a timeout without an idempotency key | The invoice is already `Void`: `200` with the record, no second `StatusHistory` row, no second `Invoices.SendVoidNotice` job (its `DedupeKey` also blocks it) |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const VoidBody = z.object({ Reason: z.string().trim().min(3).max(500) })

InvoicesRoutes.post("/:Id/void", Auth, Require("Invoices.Void"), Idempotent,
  zValidator("param", z.object({ Id: z.uuid() })), zValidator("json", VoidBody),
  async (c) => c.json({ Success: true, Data: await VoidInvoice(c.get("User"), c.req.valid("param").Id, c.req.valid("json").Reason) }))

export async function VoidInvoice(User: TUser, Id: string, Reason: string) {
  return db.transaction(async (Tx) => {
    const Actor = { TenantId: User.TenantId, UserId: User.Id, Role: User.Role, Type: "User" as const }
    const { Changed } = await Transition(Tx, InvoiceMachine, Actor, Id, "Void", Reason)
    if (Changed) await EnqueueMany(Tx, User.TenantId, [{ Name: "Invoices.SendVoidNotice", Data: { InvoiceId: Id }, DedupeKey: `Invoices.SendVoidNotice:${Id}` }])
    const [Row] = await Tx.select().from(Invoices).where(and(eq(Invoices.TenantId, User.TenantId), eq(Invoices.Id, Id)))
    return InvoiceResponse.parse(Row)
  })
}
```

`Transition` and `InvoiceMachine` (the transition map) are from `backend/workflows/state-machines.md`: one statement locks the row in an allowed source state, updates it and writes the `StatusHistory` row with `FromStatus`; no row back → `404` for a missing or foreign id, `Changed: false` when it is already `Void`, else `409 INVALID_TRANSITION`. The job is queued only when `Changed` is true, and its `DedupeKey` stops a second one. `InvoiceResponse` is the same schema the `GET` route uses. `Idempotent` is the middleware from `backend/reliability/idempotency.md`; `Require` is from `backend/auth/rbac.md`. The history row and the outbox row commit with the status change or not at all.

Other stacks: tRPC names procedures `invoices.void` with the same guarded service; Laravel uses invokable controllers per action with the same conditional update.

## Verify

- [ ] `[M]` No edit schema contains `Status`; `PATCH` with `Status` leaves it unchanged.
- [ ] `[M]` Concurrency test: two parallel approvals both return 200 with one history row; voiding a `Paid` invoice returns 409.
- [ ] `[M]` Voiding another tenant's invoice returns 404 and writes nothing.
- [ ] `[S]` Two requests with the same `Idempotency-Key` create one outbox row.
- [ ] `[S]` The quote endpoint leaves the database unchanged (row counts before and after).

## Pitfalls

- **`PATCH { Status }` for every transition** → any editor can jump states, no per-action permission → one route per action.
- **Read the status, check in JS, then update** → two approvals both write history and send two emails → `Transition()`'s guarded `UPDATE … WHERE "Status" IN (…)`.
- **Sending the email inside the transaction** → email sent for a rolled-back action, or a held lock while SMTP hangs → outbox after commit.
- **Trusting totals from the preview at save** → stale prices saved → recompute, compare `ExpectedTotalMinor`.

## Related

`backend/workflows/state-machines.md` · `backend/api/rest-design.md` · `backend/reliability/idempotency.md` · `architecture/events-side-effects.md` · `backend/data/concurrency.md` · `backend/data/money.md`
