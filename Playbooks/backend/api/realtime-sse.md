# Realtime updates: SSE and WebSockets on the backend

- **Situation:** "the screen should update by itself", live order board for the kitchen or warehouse, notifications badge, job progress, dashboards that refresh when data changes, chat, "should we use WebSockets or Socket.IO".
- **Skip when:** a refresh every 30–60 s is acceptable (poll with `frontend/data-fetching.md`); or a managed realtime service is already in the project.
- **Decision:** server-to-client updates use Server-Sent Events on an authenticated route; an event is a small hint (`Type`, `EntityId`, `Version`, event `Id`) and the client refetches through the normal API, so authorization stays in one place. Events are rows in an `Events` table written in the business transaction, with `pg_notify` as a wake-up; each instance holds one `LISTEN` connection and fans out in memory; reconnects resume from `Last-Event-ID`. WebSockets only when the client streams messages to the server (chat typing, collaborative editing). Channel names, caps and intervals are defaults when the project has none; tenant-derived subscriptions and authorization on every refetch are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One live screen, one instance: SSE with heartbeat, hints only |
| Standard | Production: `Events` table and resume, several instances via `LISTEN/NOTIFY`, connection caps, session re-check |
| Advanced | Thousands of connections or bidirectional needs: WebSockets with validated messages, Redis pub/sub where the project already runs Redis |

## Rules

### Minimum — always, never cut

- The stream's channels come from the session (tenant, user, permissions), never from a client-chosen channel name; a requested scope (`?ProjectId=`) is loaded through the tenant filter first, `404` if not found.
- Events carry ids and versions, not data: hidden fields can never leak through a push, and the refetch applies field permissions.
- Authenticate with the session cookie (`EventSource` cannot set headers); never a token in the query string, which lands in logs. Native apps send `Authorization`.
- Heartbeat comment every 20 s and a server idle timeout above it: Bun closes idle connections after `idleTimeout` (default 10 s), Nginx after `proxy_read_timeout` (60 s).
- Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
- Remove the connection from memory on abort; a leaked subscriber is a memory leak and a write to a dead socket.

### Standard — adds

- `Events(Id bigint identity, TenantId, Type, EntityId, Version, Audience, CreatedAt)` inserted in the same transaction as the change, then `SELECT pg_notify('app_events', <TenantId>)`; `NOTIFY` is delivered on commit, never for a rolled-back change.
- One `LISTEN` connection per instance (not per client); wakes are coalesced (at most one read per 100 ms per instance), and each read fetches new `Events` rows for all woken tenants in one batch query (`LIMIT 1000`) and dispatches to local connections of that tenant and audience.
- The batch read overlaps the last 5 seconds (a transaction with a lower id can commit after a higher one) and each connection skips ids it has already sent.
- `Last-Event-ID` resumes: replay up to 500 missed events; more than 500, or a first missed event older than 10 minutes, → one `reset` event and the client refetches its screen.
- The session and `PermissionsVersion` are re-checked every 60 s and on a revocation event; a revoked session gets its stream closed. The 60 s check is one batched query per instance over all its open session ids (`inArray`, chunks of 1,000) feeding an in-memory revoked set, never a query per connection.
- Caps: 5 streams per user per instance (more → `429 TOO_MANY_STREAMS`), and a per-instance cap (default 5,000) that returns `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`); both are reserved synchronously before the stream opens, so parallel requests cannot pass the count together.
- Serve over HTTP/2: on HTTP/1.1 a browser allows 6 connections per origin, and a few tabs with streams starve normal API calls.
- On shutdown, send `retry: 2000` and close streams first (`quality/reliability/graceful-shutdown.md`).
- `Events` rows older than 1 day are purged in batches.

### Advanced — adds

- WebSockets: check `Origin` on upgrade (cross-site WebSocket hijacking), cap message size, validate every inbound message with Zod, rate-limit messages per connection.
- A slow client whose buffered output passes 1 MB is disconnected; it resumes with `Last-Event-ID`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: `GET /events/stream?ProjectId=<another tenant's project>` | `404 PROJECT_NOT_FOUND` before the stream opens |
| Order updated with a cost field the cashier cannot see | Event has only `EntityId` and `Version`; the cashier's refetch returns the basic view |
| Client reconnects after a 3-minute network drop with `Last-Event-ID: 18234` | Missed events after 18234 for its tenant and audience replayed in order, then live |
| Reconnect after 2 hours, or 3,000 missed events | One `reset` event; the client refetches; no flood |
| User signed out on another device or role removed | Stream closed within 60 s; reconnect gets `401` |
| Sixth stream for the same user | `429 TOO_MANY_STREAMS`; existing tabs keep working |
| Instance already holds 5,000 streams | `503 OVERLOADED` with `Retry-After: 5`; the client polls and reopens the stream after it (`frontend/realtime-ui.md`), and the load balancer sends it elsewhere |
| Transaction writes an order then rolls back | No event row, no notify; nothing pushed |
| Idle connection behind Nginx and Bun | Heartbeat every 20 s keeps it open; no reconnect loop every 10 s |
| Deploy restarts the instance | Clients reconnect within seconds with `Last-Event-ID`; no event lost |
| Data at 100×: 10,000 open streams on 4 instances, 200 events/s | 4 `LISTEN` connections; wakes coalesced to at most 10 batch reads/s per instance (`LIMIT 1000`, index `("TenantId", "Id")`), not one per event; one session-validity query per instance per 60 s; memory per connection a few KB; no query per client |
| Twice / parallel: the same event reaches a connection by wake-up and by resume | Sent once: the connection tracks sent ids; clients also ignore an `Id` they have seen |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function PublishChange(Tx: TTx, E: { TenantId: string; Type: string; EntityId: string; Version: number; Audience: string }) {
  await Tx.insert(Events).values(E)
  await Tx.execute(sql`SELECT pg_notify('app_events', ${E.TenantId})`)
}

EventsRoutes.get("/stream", Auth, async (c) => {
  const User = c.get("User")
  const TenantId = CurrentTenantId()
  const Slot = Hub.Reserve(User.Id)
  if (Slot === "UserFull") throw new AppError("TOO_MANY_STREAMS", 429)
  if (Slot === "InstanceFull") throw new AppError("OVERLOADED", 503, { RetryAfter: 5 })
  const Raw = c.req.header("Last-Event-ID")
  const LastId = Raw && /^\d{1,18}$/.test(Raw) ? BigInt(Raw) : null
  c.header("X-Accel-Buffering", "no")
  return streamSSE(c, async (Stream) => {
    const Conn = Hub.Add({ TenantId, UserId: User.Id, SessionId: User.SessionId, PermissionsVersion: User.PermissionsVersion, Audiences: AudiencesFor(User), Stream, Replaying: LastId !== null })
    Stream.onAbort(() => Hub.Remove(Conn))
    try {
      if (LastId !== null) {
        const Missed = await db.select().from(Events)
          .where(and(eq(Events.TenantId, TenantId), gt(Events.Id, LastId), inArray(Events.Audience, Conn.Audiences)))
          .orderBy(asc(Events.Id)).limit(501)
        const TooOld = Missed.length > 0 && Missed[0].CreatedAt.getTime() < Date.now() - 10 * 60_000
        if (Missed.length > 500 || TooOld) await Stream.writeSSE({ event: "reset", data: "{}" })
        else for (const E of Missed) await Hub.Send(Conn, E)
        await Hub.EndReplay(Conn)
      }
      while (!Stream.aborted) {
        await Stream.sleep(20_000)
        if (Hub.IsRevoked(Conn)) break
        await Stream.write(": ping\n\n")
      }
    } finally {
      Hub.Remove(Conn)
    }
  })
})

export default { fetch: App.fetch, idleTimeout: 60 }
```

`Hub.Reserve` counts synchronously (5 per user, 5,000 per instance) and `Hub.Remove` is idempotent and releases the slot once; the `finally` releases it even when the replay query throws. While `Replaying`, live events for the connection are buffered and `Hub.EndReplay` flushes them after the replay, skipping ids already sent, so a live event never overtakes a missed one (the client's `Last-Event-ID` would otherwise skip it on the next reconnect). `Hub.Send` writes `id`, `event` and `data` with `Stream.writeSSE` and records the id. `Hub.IsRevoked` reads the in-memory set filled by revocation events and the per-instance 60 s batch check. The listener uses one `postgres` client: `Sql.listen("app_events", (TenantId) => Hub.Wake(TenantId))`, where `Wake` reads `Events` with the 5-second overlap.

Other stacks: Node `res.write` with `res.flushHeaders()`; Laravel uses Reverb or a managed service rather than long PHP requests; Socket.IO only if the project already runs it.

## Verify

- [ ] `[M]` A stream request for another tenant's project returns 404.
- [ ] `[M]` An idle stream survives 5 minutes behind Nginx without reconnecting.
- [ ] `[S]` Killing the instance and reconnecting with `Last-Event-ID` delivers every missed event exactly once.
- [ ] `[S]` Revoking a session closes its stream within 60 s.
- [ ] `[S]` A rolled-back change produces no event.
- [ ] `[A]` A WebSocket upgrade from a foreign `Origin` is refused.

## Pitfalls

- **Pushing full records** → hidden fields and other users' data leak → hints plus refetch.
- **`LISTEN` per client connection** → the database pool is gone at 100 tabs → one listener per instance.
- **`NOTIFY` with the payload** → 8,000-byte limit and lost on reconnect → durable `Events` rows, notify only wakes.
- **Bun's default `idleTimeout`** → streams drop every 10 s and reconnect forever → raise it and heartbeat.

## Related

`frontend/data-fetching.md` · `quality/reliability/graceful-shutdown.md` · `devops/nginx-tls.md` · `architecture/events-side-effects.md` · `backend/auth/sessions.md` · `backend/api/long-running-operations.md`
