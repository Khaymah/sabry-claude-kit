# Event sourcing: when not

- **Situation:** "should we use event sourcing", "store every change as an event", "we need full history", "rebuild the state at any date", "undo", EventStoreDB or Kafka as the database, a consultant recommending ES for an ERP or a wallet.
- **Skip when:** the project is already event-sourced; keep it and apply the Advanced rules below to new streams.
- **Decision:** no event sourcing by default: state tables stay the truth, and each need behind the request gets its targeted tool: `backend/data/audit-log.md` for who changed what, an append-only ledger with a cached balance for money and stock, a status-history table for workflows, an effective-dated history table for "as of" questions, the `Outbox` for integration events. Event sourcing is used for one aggregate only when its truth really is an ordered list of facts that are never edited and the owner accepts the costs, recorded through the `architecture-decision` skill.

## Levels

| Level | Pick when |
|---|---|
| Minimum | State tables plus an audit log |
| Standard | Ledgers for money and stock, status and effective-dated history tables |
| Advanced | One event-sourced aggregate with an ADR: streams, snapshots, upcasters, projections |

## Rules

### Minimum — always, never cut

- Map the request to its need before naming a pattern: "who did it" → audit log; "prove the balance" → ledger; "what was it on 1 March" → history table; "tell other modules" → outbox. None of these needs event sourcing.
- One truth per fact. Either the ledger is the truth and the balance column is a cache updated in the same transaction, or the state row is the truth and events are notifications. Never both writable (`architecture/single-source-of-truth.md`).
- Outbox rows are notifications, not history: purging delivered rows loses nothing.
- Append-only tables (ledger, history, streams) are append-only in the database: the app role has no `UPDATE` or `DELETE` grant on them; corrections are reversing entries.
- Personal data stays out of append-only payloads: they hold ids, and names, phones and addresses live in rows that erasure can reach (`security/personal-data.md`).

### Standard — adds

- "As of" history: `<Entity>History (TenantId, EntityId, ValidFrom, …)` insert-only (no `ValidTo` to update, so the no-`UPDATE` grant holds), written in the same transaction as the change, unique `(TenantId, EntityId, ValidFrom)`; the version at `$At` is `WHERE "TenantId" = $t AND "EntityId" = $e AND "ValidFrom" <= $At ORDER BY "ValidFrom" DESC LIMIT 1` on that index.
- "Undo" is a new compensating action that the audit log records, never a rewind of stored rows.
- Money and stock: `backend/data/money.md` Advanced and `domains/inventory/stock-ledger.md`.

### Advanced — adds (only with an ADR)

- `Streams (Id, TenantId, Type, Version)` plus `StreamEvents (StreamId, Version, Type, SchemaVersion, Payload, RecordedAt)` with primary key `(StreamId, Version)`; append checks the expected version in one conditional update.
- Stored events are never changed; old shapes are upcast to the current shape when read.
- A snapshot every 500 events (default); load the latest snapshot plus the tail.
- Projections follow `architecture/cqrs-read-models.md`; integration events still go through the `Outbox` in the append transaction.
- Erasure inside a stream uses a per-subject encryption key that is destroyed (crypto-shredding), confirmed with the owner's lawyer.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "We need to know who changed the price and when" | Audit log row with before and after in the same transaction; no event store |
| "The wallet balance must be provable" | `LedgerEntries` plus a cached balance updated in the same transaction; the reconciliation job sums the ledger |
| "Show the contract as it was on 2025-03-01" | Latest history row with `ValidFrom` before the end of that tenant-local day (`DayBounds`, Africa/Cairo); one index lookup |
| A customer asks for erasure and their name sits in old event payloads | Payloads hold `CustomerId` only, so erasing the customer row is enough; with ES and PII, the subject's key is destroyed |
| A bug wrote wrong state in a state-table system | A reviewed data-fix migration plus audit rows; no replay needed |
| ES: event shape changed after a year of stored events | An upcaster maps `SchemaVersion` 1 to 2 when read; stored rows never rewritten |
| ES: two requests append to the same stream at once | Both expect version 7; the conditional update lets one through; the other gets `409 STREAM_CONFLICT` and the client reloads |
| Attacker: tenant A loads a stream by tenant B's `StreamId` | The append and the load filter by `TenantId`: `404 STREAM_NOT_FOUND` |
| Data at 100×: one account stream with 2M events | Snapshot every 500 events, load snapshot plus at most 500 rows by `(StreamId, Version)`; if that is still the bottleneck, the aggregate is a ledger with a cached balance, not a stream |
| Twice / parallel: the same command retried after a timeout | Request idempotency key (`backend/reliability/idempotency.md`) returns the first result; no second append |
| An MVP asks for ES "for audit" | Minimum: audit log table; ES rejected with the cost list in the ADR |

## Example — Advanced append, Bun + Hono + Drizzle

```ts
export const Streams = pgTable("Streams", {
  Id: uuid("Id").primaryKey(),
  TenantId: uuid("TenantId").notNull(),
  Type: text("Type").notNull(),
  Version: integer("Version").notNull().default(0),
}, (T) => [index("StreamsTenant").on(T.TenantId, T.Id)])

export const StreamEvents = pgTable("StreamEvents", {
  StreamId: uuid("StreamId").notNull().references(() => Streams.Id),
  Version: integer("Version").notNull(),
  Type: text("Type").notNull(),
  SchemaVersion: integer("SchemaVersion").notNull(),
  Payload: jsonb("Payload").notNull(),
  RecordedAt: timestamp("RecordedAt", { withTimezone: true }).notNull().defaultNow(),
}, (T) => [primaryKey({ columns: [T.StreamId, T.Version] })])

export async function AppendEvents(Tx: TTx, TenantId: string, StreamId: string, Expected: number, Events: TNewEvent[]) {
  if (Events.length === 0 || Events.length > 100) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Events", Code: "invalid", Params: { Min: 1, Max: 100 } }])
  const [Head] = await Tx.update(Streams)
    .set({ Version: sql`${Streams.Version} + ${Events.length}` })
    .where(and(eq(Streams.Id, StreamId), eq(Streams.TenantId, TenantId), eq(Streams.Version, Expected)))
    .returning({ Version: Streams.Version })
  if (!Head) {
    const [Exists] = await Tx.select({ Id: Streams.Id }).from(Streams).where(and(eq(Streams.Id, StreamId), eq(Streams.TenantId, TenantId)))
    if (!Exists) throw new AppError("STREAM_NOT_FOUND", 404)
    throw new AppError("STREAM_CONFLICT", 409)
  }
  await Tx.insert(StreamEvents).values(Events.map((E, I) => ({ StreamId, Version: Expected + I + 1, Type: E.Type, SchemaVersion: E.SchemaVersion, Payload: E.Payload })))
}
```

The conditional update on `Streams` is the concurrency check; the primary key on `(StreamId, Version)` is the backstop. Revoke `UPDATE, DELETE` on `StreamEvents` from the app role.

Other stacks: the same two tables work anywhere; adopt EventStoreDB or Marten only with the ADR and a team that has run it in production.

## Verify

- [ ] `[M]` Each history or audit need in the spec names its table (audit, ledger, history, outbox), not "events".
- [ ] `[M]` The app role cannot `UPDATE` or `DELETE` ledger or history rows (`has_table_privilege` returns false).
- [ ] `[S]` An "as of" query for a past date returns the version valid in Cairo on that day.
- [ ] `[A]` Two concurrent appends with the same expected version: one succeeds, one gets 409.
- [ ] `[A]` Loading a stream with 10,000 events reads one snapshot and at most 500 events.

## Pitfalls

- **ES chosen "for audit"** → months on projections, replays and upcasters for what one audit table gives → audit log.
- **Events and state both writable** → two truths that drift → one owner, the other derived.
- **PII inside immutable payloads** → erasure impossible → ids in payloads, PII in rows.
- **Editing stored events to fix a bug** → history no longer trustworthy → compensating events and upcasters.

## Related

`backend/data/audit-log.md` · `backend/data/money.md` · `domains/inventory/stock-ledger.md` · `domains/fintech/wallet-double-entry.md` · `architecture/events-side-effects.md` · `architecture/cqrs-read-models.md`
