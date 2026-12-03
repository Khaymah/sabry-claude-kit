# Status workflows (any entity)

- **Situation:** statuses on tickets, tasks, leave requests, contracts, applications, listings; "the status jumped from Draft to Closed", "who closed this", "expire it automatically after 7 days", adding a new status to a live table.
- **Skip when:** the entity is an order: `domains/commerce/order-state-machine.md` is the worked case with payments, stock and webhooks. Two states with no side effects: a boolean.
- **Decision:** each entity has one transition map in code (`From → [{ To, Roles }]`) and one `Transition()` that does a tenant-scoped guarded `UPDATE … WHERE "Status" IN (<allowed from>)` and writes the history row in the same statement; an illegal or lost-race transition is `409 INVALID_TRANSITION` with the current status; status never changes through a generic edit. Codes and table names are defaults when the project has none, and the owner's or project's existing ones win; the guard, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few statuses, one actor type |
| Standard | Several roles per transition, history, side effects, time-driven transitions |
| Advanced | Workflows that tenants configure, many entity types sharing one engine |

## Rules

### Minimum — always, never cut

- Statuses are a closed set (Postgres enum or `CHECK`); the map is the only place transitions are defined.
- Status changes only through action endpoints (`POST /tickets/:Id/resolve`); a `PATCH` body containing `Status` → `400 FIELD_NOT_EDITABLE`.
- The change is one guarded `UPDATE … WHERE "Id" = $1 AND "TenantId" = $2 AND "Status" IN (…) RETURNING`; never read the status, check it in JS and save (`backend/data/concurrency.md`).
- No row back → re-read with the tenant filter: missing → `404 <ENTITY>_NOT_FOUND` (the machine's `NotFound` code, same body as a random id); current status equals the target → `200` with the current record and no new history (idempotent default); otherwise `409 INVALID_TRANSITION { Current, Requested }`.
- Who may trigger a transition is part of the map entry; a role with no entry to that target → `403 TRANSITION_FORBIDDEN`.
- Preconditions beyond status ("all subtasks done", "assignee set") are in the same `WHERE` (`AND NOT EXISTS (…)`) or checked under the row lock; failing → `409 PRECONDITION_FAILED` naming the condition.

### Standard — adds

- `StatusHistory(TenantId, EntityType, EntityId, FromStatus, ToStatus, ActorId, ActorType, Reason, CreatedAt)`, append-only, written by the same statement or transaction; index `(EntityType, EntityId, CreatedAt)`.
- Negative transitions (Reject, Cancel, Reopen) require a `Reason` validated at the edge (1–500 chars).
- Side effects ride the transition through an outbox row keyed `(EntityId, ToStatus, HistoryId)` (`architecture/events-side-effects.md`), never inline calls.
- Time-driven transitions (expire `Pending` after 7 days, auto-close `Resolved` after 3 days) are a scheduled job calling the same guarded update with `ActorType = 'System'`, in chunks (`backend/workflows/scheduled-jobs.md`). The deadline is an instant (`ExpiresAt`) set when the state is entered.
- `StatusChangedAt` set by every transition, for SLA reports and the expiry index.
- Adding a status: migration adds the enum value, deploy the code that can read it, then add it to the map. Removing one: map old rows to a kept status first, then drop it from the `CHECK` (`backend/data/migrations.md`).

### Advanced — adds

- Maps stored as data per tenant, validated on save: every non-terminal status has an exit, no unreachable status, terminal statuses have none; changes audited (`backend/data/audit-log.md`).
- One generic engine for all entity types, with per-type map, preconditions and effects registered in code.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `PATCH /tickets/5 { "Title": "x", "Status": "Closed" }` | `400 FIELD_NOT_EDITABLE`; title not saved either |
| `Draft → Closed` when the map has no such edge | `409 INVALID_TRANSITION { Current: "Draft", Requested: "Closed" }`; no history row |
| Status value `"closed"` (wrong case) or `"Archived"` (not in the set) | `400` at validation; never case-folded or guessed |
| Resolve a ticket with 2 open subtasks | `409 PRECONDITION_FAILED { OpenSubtasks: 2 }`; creating a subtask locks the parent, so close and add-subtask cannot interleave |
| Customer reopens while the agent closes at the same instant | One guarded update wins; the other gets `409` with the winner's status |
| Expiry job and the approver act at 7 days minus one second | Whichever commits first wins; the job's guarded update skips the row, or the approver gets `409 { Current: "Expired" }` |
| Old rows hold a status that the new code removed | Migration maps them before the `CHECK` changes; the `CHECK` is added `NOT VALID`, then validated |
| Ticket id of another tenant | `404 TICKET_NOT_FOUND`; same response as a missing id |
| Data at 100×: expiry job over 2M pending rows | Partial index `("ExpiresAt") WHERE "Status" = 'Pending'`; chunks of 1,000 picked with `FOR UPDATE SKIP LOCKED`, history inserted from `RETURNING` in the same statement |
| Twice / parallel: user double-clicks "Close" | First: `200`, one history row, one outbox row. Second: no row matched, current equals target → `200` with no new history |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TEdge<S extends string> = { To: S; Roles: TRole[] }
type TMachine<S extends string> = { Table: string; NotFound: string; Map: Record<S, TEdge<S>[]> }

export const TicketMachine: TMachine<TTicketStatus> = {
  Table: "Tickets",
  NotFound: "TICKET_NOT_FOUND",
  Map: {
    Open: [{ To: "InProgress", Roles: ["Agent"] }, { To: "Closed", Roles: ["Agent", "Customer"] }],
    InProgress: [{ To: "Resolved", Roles: ["Agent"] }, { To: "Open", Roles: ["Agent"] }],
    Resolved: [{ To: "Closed", Roles: ["Agent", "Customer", "System"] }, { To: "Open", Roles: ["Customer"] }],
    Closed: [],
  },
}

export async function Transition<S extends string>(Tx: TTx, M: TMachine<S>, Actor: TActor, Id: string, To: S, Reason?: string) {
  const From = (Object.keys(M.Map) as S[]).filter((F) => M.Map[F].some((E) => E.To === To && E.Roles.includes(Actor.Role)))
  if (From.length === 0) throw new AppError("TRANSITION_FORBIDDEN", 403)
  const Table = sql.identifier(M.Table)
  const Rows = await Tx.execute<{ FromStatus: S }>(sql`
    WITH Old AS (
      SELECT "Id", "Status" FROM ${Table}
      WHERE "Id" = ${Id} AND "TenantId" = ${Actor.TenantId} AND "Status" IN ${From} FOR UPDATE
    ), Changed AS (
      UPDATE ${Table} T SET "Status" = ${To}, "StatusChangedAt" = now()
      FROM Old WHERE T."Id" = Old."Id" RETURNING Old."Status" AS "FromStatus"
    )
    INSERT INTO "StatusHistory" ("TenantId", "EntityType", "EntityId", "FromStatus", "ToStatus", "ActorId", "ActorType", "Reason")
    SELECT ${Actor.TenantId}, ${M.Table}, ${Id}, "FromStatus", ${To}, ${Actor.UserId}, ${Actor.Type}, ${Reason ?? null} FROM Changed
    RETURNING "FromStatus"`)
  if (Rows.length) return { Changed: true }
  const [Current] = await Tx.execute<{ Status: S }>(sql`SELECT "Status" FROM ${Table} WHERE "Id" = ${Id} AND "TenantId" = ${Actor.TenantId}`)
  if (!Current) throw new AppError(M.NotFound, 404)
  if (Current.Status === To) return { Changed: false }
  throw new AppError("INVALID_TRANSITION", 409, { Current: Current.Status, Requested: To })
}
```

`M.Table` and `M.NotFound` come from code, never from the request. Drizzle expands an array after `IN` to `($1, $2, …)`. The caller enqueues side effects only when `Changed` is true.

Other stacks: XState for complex client-side flows is fine, but the server still enforces the map with the guarded update.

## Verify

- [ ] `[M]` A table-driven test over every status pair: edges in the map succeed for allowed roles, every other pair returns 409 or 403.
- [ ] `[M]` `PATCH` with `Status` returns 400.
- [ ] `[M]` Two parallel transitions from the same status: one succeeds, one 409.
- [ ] `[S]` Each successful transition adds exactly one history row; a repeated same-target call adds none.
- [ ] `[S]` The expiry job and a manual action racing leave one history row.
- [ ] `[A]` Saving a tenant map with an unreachable status is rejected.

## Pitfalls

- **`Entity.Status = x; save()` in a controller** → illegal jumps and lost updates → one guarded `Transition()`.
- **Status editable through the generic update** → every rule bypassed → action endpoints only.
- **Expiry computed at job time from `CreatedAt`** → rules change retroactively → `ExpiresAt` set on entry.
- **History written after commit** → transitions without history on crash → same statement or transaction.

## Related

`domains/commerce/order-state-machine.md` · `backend/data/concurrency.md` · `backend/workflows/approvals.md` · `architecture/events-side-effects.md` · `backend/data/audit-log.md`
