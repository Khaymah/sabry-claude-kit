# GraphQL subscriptions and socket transports

- **Situation:** GraphQL subscriptions (live order status, notifications) over WebSockets or SSE, `graphql-ws` or Socket.IO added next to an API whose security lives in HTTP middleware, "the depth limit works on /graphql but not on the socket", a token in `connectionParams`, a user who lost access still receiving updates, a pentest on the realtime endpoint.
- **Skip when:** no subscriptions and no socket carries API operations. Plain WebSocket upgrade checks, message validation and backpressure: `backend/api/websockets.md`; SSE notifications: `backend/api/realtime-sse.md`; GraphQL limits, loaders and masking over HTTP: `backend/api/graphql-api.md`. This file covers what changes when operations run over a long-lived connection.
- **Decision:** subscriptions run over the same HTTP route as queries (GraphQL Yoga's SSE transport) so every HTTP control applies; when a WebSocket transport is required, it goes through a parity checklist (origin and session at the upgrade, the same validation rules, persisted operations, rate limits and masking on every `subscribe` message); a subscription is authorized when it starts and re-authorized on session or membership change and at most every 60 seconds, and it yields only `{ Type, EntityId, Version }` hints so data is fetched through normal queries. Limits and close codes are defaults when the project has none; transport parity and re-authorization stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any subscription: SSE transport by default, authorization at start, hint-only payloads, a per-user cap |
| Standard | Production or a WebSocket transport: parity checklist, periodic re-authorization, revocation closes streams, connection limits |
| Advanced | Public API with subscriptions or thousands of live clients: cost per subscription, per-tenant caps, persisted subscriptions only |

## Rules

### Minimum — always, never cut

- Default transport is SSE on `/graphql` (Yoga serves subscriptions as `text/event-stream`): the body limit, auth middleware, CSRF prevention, rate limits, validation rules and error masking already wrap that route.
- A subscription resolver authorizes its arguments through the same service as the query (`OrdersService.AssertCanRead(Actor, OrderId)`); not allowed or another tenant's id → a `NOT_FOUND` GraphQL error, and no stream starts.
- The tenant and user come from the session at connection time, never from subscription arguments or `connectionParams` fields other than the token.
- Payloads are hints (`{ Type, EntityId, Version }` from the `Events` table); the client refetches with a normal query, which applies field authorization. A subscription never pushes full records that bypass field rules.
- Subscriptions share the stream caps of `backend/api/realtime-sse.md` (5 per user per instance, 5,000 per instance), reserved before the stream starts; excess → a `TOO_MANY_STREAMS` (or `OVERLOADED`) error on that operation. A screen that needs more topics uses one subscription with several ids.
- Tokens never travel in the socket URL query string; for WebSockets the browser uses the session cookie at the upgrade, and native apps send a single-use ticket (`backend/api/websockets.md`).

### Standard — adds

- WebSocket transport parity checklist, each with a test: exact `Origin` allow-list and session check at the upgrade; message size cap; the same `validationRules` (depth, aliases, tokens, cost) run on every `subscribe` message; persisted-operation enforcement for first-party clients; per-connection operation rate limit; masked errors; introspection off.
- `connection_init` must arrive within 10 seconds or the socket is closed (`4408` in `graphql-ws`); a second `connection_init` closes it (`4429`).
- Re-authorization: each instance re-checks the sessions and memberships of its live subscriptions every 60 seconds in one batched query, and immediately on a `SessionRevoked` or `MembershipChanged` event; a failed check ends that subscription (and the connection, for a revoked session).
- Queries and mutations sent over the socket are disabled unless the client truly needs them; if allowed, they go through the same resolvers, limits and idempotency keys as HTTP.
- Long-lived connections still expire: the connection closes when the access token it was opened with expires, and the client reconnects with a fresh one.

### Advanced — adds

- Each subscription has a cost (fan-out of its topic), counted against a per-tenant budget, so one tenant cannot hold 10,000 expensive streams.
- Public API clients may start only registered (persisted) subscriptions; arbitrary subscription documents are refused.
- Subscription start, stop and forced close are counted per tenant in metrics, with an alert on sudden growth.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `subscription { OrderChanged(OrderId: "<tenant A's order>") }` from a tenant B user | Service check fails → `NOT_FOUND` error, no stream; no event for A's order ever reaches B |
| A user is removed from the branch while subscribed to its orders | `MembershipChanged` event ends the subscription within seconds; at worst the 60-second re-check ends it |
| Session revoked on another device | The revocation aborts the session's signal: every stream of that session completes at once, even with no events flowing, and WebSocket connections close with `4401`; reconnect fails with `401` |
| Subscription document nested 20 levels deep or with 300 aliases sent over WebSocket | The same validation rules reject it before `subscribe` runs, exactly as on HTTP |
| Page on `evil.com` opens a WebSocket to our `/graphql` with the victim's cookie | `Origin` not in the allow-list → `403` at the upgrade; no `connection_init` processed |
| Client sends 500 `subscribe` messages in a second | Per-connection operation rate limit; beyond 5 active subscriptions for the user on that instance → `TOO_MANY_STREAMS`; a sustained flood closes the socket with `1008` |
| Access token used at `connection_init` expires after 15 minutes | Server closes the connection at expiry; the client reconnects with a refreshed token; no stream lives on an expired token |
| 100×: 20,000 live subscriptions on 4 instances, 300 events/s | One `LISTEN` per instance fans out in memory by topic map; re-authorization is one batched query per instance per minute, not per event; payloads are a few bytes |
| Twice / parallel: the client subscribes twice to the same topic after a reconnect race | Each operation id is unique per connection; duplicate operation ids close the socket (`4409` in `graphql-ws`); two ids on one topic count twice against the cap |
| Events for a deleted order arrive after the client unsubscribed | The stream is already completed; the fan-out map drops topics with no subscribers |

## Example — Standard, Yoga + Pothos

```ts
builder.subscriptionField("OrderChanged", (T) => T.field({
  type: ChangeHint,
  args: { OrderId: T.arg.id({ required: true }) },
  subscribe: async function* (_Root, Args, Ctx) {
    const OrderId = z.uuid().parse(String(Args.OrderId))
    await OrdersService.AssertCanRead(Ctx.Actor, OrderId)
    const Slot = Ctx.Live.Reserve(Ctx.Actor.UserId)
    if (Slot !== "Ok") throw new GraphQLError("Too many streams", { extensions: { code: Slot === "UserFull" ? "TOO_MANY_STREAMS" : "OVERLOADED" } })
    const Stop = AbortSignal.any([Ctx.request.signal, Ctx.Live.SessionSignal(Ctx.Actor.SessionId)])
    try {
      for await (const Event of Ctx.Events.Listen(Ctx.Actor.TenantId, `Order:${OrderId}`, Stop)) {
        if (Ctx.Live.NeedsRecheck(Ctx.Actor.SessionId) && !(await OrdersService.CanRead(Ctx.Actor, OrderId))) return
        yield Event
      }
    } finally {
      Ctx.Live.Release(Ctx.Actor.UserId)
    }
  },
  resolve: (Event: TChangeHint) => Event,
}))

export const Yoga = createYoga<{ Actor: TActor }>({
  schema: builder.toSchema(),
  maskedErrors: true,
  graphiql: false,
  plugins: [useDisableIntrospection(), useCSRFPrevention({ requestHeaders: ["x-graphql-yoga-csrf"] }), ...ValidationLimitPlugins],
})
```

`Ctx.Events.Listen` is an async iterator over the instance's in-memory fan-out from `backend/api/realtime-sse.md`, filtered by tenant and topic, and it ends when the request's `AbortSignal` fires. `Ctx.Live` wraps the same per-instance counters as `Hub.Reserve` in `backend/api/realtime-sse.md`, so SSE streams and subscriptions share one cap; `SessionSignal` is aborted by a `SessionRevoked` event or the 60-second batch check, which ends idle streams too; `NeedsRecheck` returns true once the 60-second window passed or a `MembershipChanged` event marked the session, so the service check runs about once a minute per subscription, not per event. `ValidationLimitPlugins` is the same list `backend/api/graphql-api.md` installs, which is the point: one list, every transport.

Other stacks: with `graphql-ws`, put the auth and `Origin` check in the HTTP upgrade, run the same validation inside its `onSubscribe` hook, and reject from `onConnect` when the session is invalid; Apollo Server's subscription setup follows the same split. Socket.IO carrying API calls gets the same parity checklist.

## Verify

- [ ] `[M]` A tenant B user subscribing to tenant A's order gets `NOT_FOUND` and receives no events when A's order changes.
- [ ] `[M]` The 6th concurrent subscription of one user on one instance is refused with `TOO_MANY_STREAMS`.
- [ ] `[S]` Every parity test (origin, depth, aliases, cost, persisted ops, masking) passes on the WebSocket path, not only on HTTP.
- [ ] `[S]` Revoking a session ends its live subscriptions within 60 seconds, measured in a test.
- [ ] `[S]` An expired access token does not keep a WebSocket connection open.
- [ ] `[A]` A tenant over its subscription budget gets `RATE_LIMITED` while others are unaffected.

## Pitfalls

- **Security middleware only on the HTTP handler, a second WebSocket server beside it** → depth limits, rate limits and masking silently missing → one validation list for every transport.
- **Authorizing only at subscribe time** → a removed employee keeps receiving updates for hours → periodic and event-driven re-checks.
- **Pushing full objects in subscription payloads** → field-level rules bypassed → hints and a refetch.
- **Token in `wss://…?token=`** → tokens in proxy logs → cookie at the upgrade or a single-use ticket.

## Related

`backend/api/graphql-api.md` · `backend/api/websockets.md` · `backend/api/realtime-sse.md` · `backend/auth/sessions.md` · `security/headers-cors-csrf.md` · `backend/reliability/rate-limit.md`
