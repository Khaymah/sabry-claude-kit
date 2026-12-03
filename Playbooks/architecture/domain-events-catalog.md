# Domain events catalog

- **Situation:** "list every event we have", naming events, what goes in an event payload, who listens to what, "a payload change broke the email consumer", versioning events, events that partners will receive as webhooks.
- **Skip when:** one or two internal events with one consumer each; `architecture/events-side-effects.md` alone is enough until a third appears.
- **Decision:** every event is declared once in `Core/EventBus/Events.Registry.ts` as `<Module>.<PastTenseFact>` with its owning module, its consumers and a Zod payload schema that carries `SchemaVersion`; one `EmitEvent` validates the payload against it and writes the `Outbox` row inside the business transaction. Within a version only optional fields are added; anything else is a new `SchemaVersion` that consumers accept alongside the old one for a release. Public webhook events are a separate allow-listed mapping, never the internal payload. Names and file paths are defaults when the project has an event convention; validation before insert and `TenantId` in every payload are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A registry with names, owners and payload schemas; emit validates |
| Standard | Compatibility rules, versioned payloads, generated event docs, dedupe keys |
| Advanced | Public events with JSON Schema contracts, deprecation dates, consumer usage metrics |

## Rules

### Minimum — always, never cut

- Names state a fact that already happened, prefixed by the owning module: `Orders.Paid`, `Invoices.Issued`, `Customers.Merged`. A command (`SendInvoiceEmail`) is a job, not an event.
- Only the owning module emits its events; a registry key has one `Owner`.
- `EmitEvent` throws on a name missing from the registry or a payload that fails its schema; the transaction rolls back, so no half-recorded fact.
- Payloads carry `TenantId`, the aggregate ids and the facts as they were at that moment (amounts as minor-unit digit strings, times as ISO UTC); no names, phones, emails, tokens or whole ORM rows.
- Consumers parse with the same registry schema (`safeParse`); a payload that fails goes to `Dead` with an alert, never a guessed default.
- Registry lookups from stored topics use `Object.hasOwn(EVENTS, Topic)`, so a topic like `constructor` is unknown.

### Standard — adds

- Compatible change, same version: add an optional field. Breaking, new `SchemaVersion`: remove, rename, retype, make required, or change the meaning or unit of a field.
- Consumers deploy first and accept the previous version for one release (`z.discriminatedUnion("SchemaVersion", [V1, V2])`): `Outbox` rows written by the old code are still pending after a deploy.
- Consumer schemas strip unknown keys (no `.strict()`), and enums from the producer are open: an unknown value is logged and skipped by that consumer.
- Topic names already stored or consumed (`OrderCreated`, `order.status`) are kept: renaming one is a breaking change (pending `Outbox` rows and handlers use the old string), so the project's existing names are registered as they are and only new events use `<Module>.<PastTenseFact>`.
- A fact that must be emitted once sets `DedupeKey` (`Orders.Paid:<OrderId>`); the unique `(TenantId, DedupeKey)` index makes a retried request a no-op.
- A test fails when a `Handlers` key is not in the registry, when a registry entry has no consumer, or when the generated `docs/events.md` table differs from the registry.

### Advanced — adds

- Public events map from internal ones through an explicit field list per event, versioned separately, with a JSON Schema per event (`quality/testability/contract-tests.md`, `backend/reliability/webhooks-outgoing.md`).
- Deprecated entries carry `DeprecatedAt` and `RemoveAfter`; the emitter stops when the last consumer moved.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Producer adds optional `CouponCode` to `Orders.Paid` | Same `SchemaVersion`; old consumers strip it; no deploy order needed |
| `AmountMinor` renamed to `TotalMinor` | `SchemaVersion: 2`; consumers accept 1 and 2 for a release; v1 rows still pending after the deploy are processed |
| Code emits `Order.Paid` (typo) | Not in the registry: `EmitEvent` throws, the order transaction rolls back, the integration test fails |
| Payload amount passed as a JS `number` over 2^53 or as `bigint` | Schema demands a digit string: rejected at emit, never stored rounded |
| A developer adds the customer's email to `Orders.Paid` | Review and the schema reject it; consumers load contact data from the Customers service with `TenantId` |
| Consumer receives an event whose order is gone or belongs to another tenant | It loads with the payload's `TenantId`; not found → logged and marked processed, no write |
| Attacker: a partner webhook exposes an internal field such as `CostMinor` | Public mapping is an allow-list; internal fields never reach it, a test compares the public payload keys with the list |
| Old rows: outbox payloads written before `SchemaVersion` existed | Treated as version 1 by a preprocess step in the consumer schema |
| Data at 100×: 200 event names, 60 consumers, 500 events/s | Registry is a constant object (O(1) lookup); validation is one schema parse per emit; the outbox throughput rules of `events-side-effects.md` apply unchanged |
| Twice / parallel: the request that emits `Orders.Paid` is retried after a timeout | Same `DedupeKey`: the second insert hits `ON CONFLICT DO NOTHING`; consumers run once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const MinorString = z.string().regex(/^-?\d{1,18}$/)

export const EVENTS = {
  "Orders.Paid": {
    Owner: "Orders",
    Consumers: ["Inventory", "Notifications", "OrderListView"],
    Payload: z.object({
      SchemaVersion: z.literal(1),
      TenantId: z.string().uuid(),
      OrderId: z.string().uuid(),
      PaymentId: z.string().uuid(),
      AmountMinor: MinorString,
      Currency: z.string().length(3),
      PaidAt: z.string().datetime(),
    }),
  },
  "Invoices.Issued": {
    Owner: "Billing",
    Consumers: ["EInvoice", "Notifications"],
    Payload: z.object({ SchemaVersion: z.literal(1), TenantId: z.string().uuid(), InvoiceId: z.string().uuid(), Number: z.string().max(40) }),
  },
} as const satisfies Record<string, IEventDefinition>

export type TEventName = keyof typeof EVENTS
export type TEventPayload<N extends TEventName> = z.infer<(typeof EVENTS)[N]["Payload"]>

export async function EmitEvent<N extends TEventName>(Tx: TTx, TenantId: string, Name: N, AggregateId: string, Payload: TEventPayload<N>, DedupeKey?: string) {
  const Parsed = EVENTS[Name].Payload.parse(Payload)
  if (Parsed.TenantId !== TenantId) throw new AppError("EVENT_TENANT_MISMATCH", 500)
  await Tx.insert(Outbox).values({ TenantId, AggregateId, Topic: Name, DedupeKey: DedupeKey ?? null, Payload: Parsed })
    .onConflictDoNothing({ target: [Outbox.TenantId, Outbox.DedupeKey], where: sql`"DedupeKey" IS NOT NULL` })
}

export function ParseEvent(Row: TOutboxRow) {
  if (!Object.hasOwn(EVENTS, Row.Topic)) throw new AppError("EVENT_UNKNOWN", 500, { Topic: Row.Topic })
  return EVENTS[Row.Topic as TEventName].Payload.safeParse(Row.Payload)
}

await EmitEvent(Tx, TenantId, "Orders.Paid", Order.Id, {
  SchemaVersion: 1, TenantId, OrderId: Order.Id, PaymentId,
  AmountMinor: String(Order.TotalMinor), Currency: Order.Currency, PaidAt: PaidAt.toISOString(),
}, `Orders.Paid:${Order.Id}`)
```

`EmitEvent` runs inside the business transaction, next to the write it describes, with the dedupe key `Orders.Paid:<OrderId>` for a fact that must exist once.

Other stacks: NestJS or .NET keep the registry as a typed class per event with a version attribute; the rules hold.

## Verify

- [ ] `[M]` `grep -rn "insert(Outbox)" Src/` finds only `EmitEvent` and `EnqueueMany`.
- [ ] `[M]` Emitting an unregistered name or an invalid payload in a test rolls back the business write.
- [ ] `[S]` A consumer test feeds a v1 and a v2 payload of each versioned event and both pass.
- [ ] `[S]` The registry test fails when a handler topic is missing from `EVENTS` or `docs/events.md` is stale.
- [ ] `[A]` Each public webhook payload validates against its published JSON Schema.

## Pitfalls

- **Event named as a command** → consumers coupled to one intended action → past-tense facts, commands as jobs.
- **Whole entity in the payload** → every column change becomes a breaking change and PII spreads → ids plus the facts consumers need.
- **Renaming a field in place** → pending outbox rows and old consumers break on deploy → new `SchemaVersion`, accept both.
- **Internal payload sent to partners** → internal fields leak and every refactor breaks partners → separate public mapping.

## Related

`architecture/events-side-effects.md` · `backend/reliability/background-jobs.md` · `backend/reliability/webhooks-outgoing.md` · `quality/maintainability/module-boundaries.md` · `quality/testability/contract-tests.md` · `architecture/contract-first.md`
