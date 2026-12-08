# WebSockets (client streams to the server)

- **Situation:** collaborative editing, live cursors, a whiteboard, controlling a device or kiosk, a live auction where bids stream both ways, "should we use WebSockets or Socket.IO", a socket server that falls over with many clients, messages from the browser that nobody validates.
- **Skip when:** the server only pushes updates (order boards, notifications, progress): SSE in `backend/api/realtime-sse.md`, which stays the only design for change notifications. Chat sends with `POST` and receives on the SSE stream (`domains/messaging/in-app-chat.md`); typing and presence: `domains/messaging/presence-typing.md`. Browser side: `frontend/realtime-ui.md`.
- **Decision:** WebSockets only where the client sends a steady stream of small messages that need low latency; the upgrade is authenticated by the session cookie plus an exact `Origin` allow-list (or a single-use 30-second ticket for native apps), the tenant and user are fixed at the upgrade, and every inbound message is size-capped, schema-validated, rate-limited and authorized against the resource it names, through the same services as HTTP. Server-to-client change notifications on the socket are the same `{ Type, EntityId, Version }` hints from the `Events` table, and a reconnecting client catches up over HTTP. Limits and close codes are defaults when the project has none; origin and auth checks at the upgrade, per-message validation and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One instance, one collaborative screen: checked upgrade, validated messages, caps |
| Standard | Several instances, production: shared fan-out, session re-check, backpressure limits, graceful restarts |
| Advanced | Thousands of sockets or collaborative text: CRDT documents, binary frames, a dedicated socket process |

## Rules

### Minimum — always, never cut

- The upgrade request is checked before upgrading: `Origin` must be in an exact allow-list (`403` otherwise, against cross-site WebSocket hijacking), the session must be valid (`401`), and the per-user and per-instance caps must have room.
- Native apps that cannot send cookies get a ticket from `POST /ws-tickets` (32 random bytes, stored hashed, single use, 30 s); never a long-lived token or API key in the URL, which lands in logs.
- `maxPayloadLength` is set to what the protocol needs (default 64 KB); Bun's default is 16 MB per message.
- Every message is parsed in `try`, validated by a Zod discriminated union on `Type`, and rejected with `{ Type: "Error", Code: "VALIDATION_FAILED" }`; after 10 invalid messages the socket is closed with `1008`.
- A message that names a resource (`DocumentId`) is authorized through the same service as HTTP (membership, tenant, scope) when the client joins it; not found or not allowed → `{ Type: "Error", Code: "DOCUMENT_NOT_FOUND" }`, never a hint that it exists.
- Writes carry a `ClientMessageId` and go through the same service, validation and idempotency as the HTTP write; the ack returns the stored result.
- Messages per connection are rate-limited (default 20/s burst 40); sustained excess closes with `1008`.

### Standard — adds

- Fan-out across instances uses the `Events` table and one `LISTEN` per instance from `backend/api/realtime-sse.md`; ephemeral messages (cursor positions) go through Redis pub/sub where the project runs Redis, else a `pg_notify` payload under 1 KB, and are never stored.
- `backpressureLimit` (default 1 MB) with `closeOnBackpressureLimit: true`: a slow client is disconnected rather than buffering without bound; it reconnects and catches up.
- Reconnect catches up over HTTP (`GET /documents/:Id/changes?AfterSeq=`), never by replaying a backlog over the socket.
- Sessions are re-checked every 60 s in one batched query per instance, and on revocation events; a revoked session is closed with `4401`, a removed membership leaves that document with an error message.
- Bun pings before `idleTimeout` (default 120 s); Nginx forwards `Upgrade` and `Connection` and has `proxy_read_timeout` above the idle timeout (`devops/nginx-tls.md`).
- On shutdown, close sockets with `1012` (service restart); clients reconnect after a random 1–5 s delay (`quality/reliability/graceful-shutdown.md`).

### Advanced — adds

- Collaborative text uses a CRDT (Yjs) whose updates are size-checked and persisted per document; authorization stays per document.
- `perMessageDeflate` only when measured bandwidth matters more than CPU; it is off by default in Bun.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker: a page on another site opens a socket to our host with the victim's cookie | `Origin` not on the list → `403`, no upgrade |
| A 5 MB message | Bun closes the socket with `1009` (over `maxPayloadLength`); nothing parsed |
| Malformed JSON or unknown `Type` | `{ Type: "Error", Code: "VALIDATION_FAILED" }`; the eleventh one closes with `1008` |
| `Edit` hits a version conflict or a database error | `{ Type: "Error", Code, ClientMessageId }` (the same `409` code as over HTTP, else `INTERNAL_ERROR`); the socket stays open, no unhandled rejection |
| Attacker: `Join` with another tenant's `DocumentId` | `{ Type: "Error", Code: "DOCUMENT_NOT_FOUND" }`; not joined, nothing about the document sent |
| User removed from a document while connected | Membership event: the server leaves the document for that socket and sends `{ Type: "Error", Code: "DOCUMENT_NOT_FOUND", DocumentId }` |
| Session revoked on another device | Socket closed with `4401` within 60 s; reconnect gets `401` |
| A script sends 300 messages per second | Rate limit drops the excess, then closes with `1008` |
| Client on weak 3G falls behind, buffer passes 1 MB | Closed by the backpressure limit; it reconnects and catches up over HTTP |
| Deploy restarts an instance | Sockets closed with `1012`; clients spread reconnects over 1–5 s; no thundering herd |
| Data at 100×: 20,000 sockets on 4 instances, 2,000 inbound messages/s | Validation and fan-out in memory; one `LISTEN` per instance; ephemeral messages never touch Postgres; persisted edits are one indexed write each |
| Twice / parallel: an edit resent after a reconnect with the same `ClientMessageId` | Unique `("TenantId", "DocumentId", "ClientMessageId")` → the stored result is acked again; applied once |

## Example — Standard, Bun + Hono

```ts
import { upgradeWebSocket, websocket } from "hono/bun"

const InMessage = z.discriminatedUnion("Type", [
  z.object({ Type: z.literal("Join"), DocumentId: z.uuid() }),
  z.object({ Type: z.literal("Cursor"), DocumentId: z.uuid(), Position: z.number().int().min(0).max(10_000_000) }),
  z.object({ Type: z.literal("Edit"), DocumentId: z.uuid(), ClientMessageId: z.uuid(), BaseVersion: z.number().int().min(0), Ops: z.array(EditOp).min(1).max(100) }),
])

export const CheckOrigin = createMiddleware<AppEnv>(async (c, Next) => {
  if (!GetSetting("App.Origins").split(",").includes(c.req.header("Origin") ?? "")) throw new AppError("FORBIDDEN", 403)
  await Next()
})

App.get("/ws", CheckOrigin, Auth, ReserveSocketSlot, upgradeWebSocket((c) => {
  const User = c.get("User")
  const Conn = { User, Joined: new Set<string>(), Bucket: NewBucket(20, 40), Invalid: 0 }
  const Reply = (Ws: { send: (D: string) => void }, Body: object) => Ws.send(JSON.stringify(Body))
  return {
    onOpen: (_, Ws) => Hub.Add(Conn, Ws),
    onMessage: async (Evt, Ws) => {
      if (!Conn.Bucket.Take()) return Ws.close(1008, "rate limit")
      let Raw: unknown = null
      try { Raw = typeof Evt.data === "string" ? JSON.parse(Evt.data) : null } catch {}
      const M = InMessage.safeParse(Raw)
      if (!M.success) {
        if (++Conn.Invalid > 10) return Ws.close(1008, "invalid messages")
        return Reply(Ws, { Type: "Error", Code: "VALIDATION_FAILED" })
      }
      const Msg = M.data
      if (Msg.Type === "Join") {
        const Doc = await DocumentsService.GetForMember(User.TenantId, User.Id, Msg.DocumentId)
        if (!Doc) return Reply(Ws, { Type: "Error", Code: "DOCUMENT_NOT_FOUND", DocumentId: Msg.DocumentId })
        Conn.Joined.add(Doc.Id)
        return Reply(Ws, { Type: "Joined", DocumentId: Doc.Id, Version: Doc.Version })
      }
      if (!Conn.Joined.has(Msg.DocumentId)) return Reply(Ws, { Type: "Error", Code: "DOCUMENT_NOT_FOUND", DocumentId: Msg.DocumentId })
      if (Msg.Type === "Cursor") return Hub.RelayEphemeral(User.TenantId, Msg.DocumentId, { Type: "Cursor", UserId: User.Id, Position: Msg.Position })
      try {
        const Result = await DocumentsService.ApplyEdit(User, Msg)
        Reply(Ws, { Type: "Ack", ClientMessageId: Msg.ClientMessageId, ...Result })
      } catch (E) {
        const Code = E instanceof AppError ? E.Code : "INTERNAL_ERROR"
        if (Code === "INTERNAL_ERROR") Log.error({ DbCode: PgCode(E), Route: "/ws Edit" }, "ws edit failed")
        Reply(Ws, { Type: "Error", Code, ClientMessageId: Msg.ClientMessageId })
      }
    },
    onClose: () => Hub.Remove(Conn),
    onError: () => Hub.Remove(Conn),
  }
}))

export default {
  fetch: App.fetch,
  websocket: { ...websocket, maxPayloadLength: 64 * 1024, backpressureLimit: 1024 * 1024, closeOnBackpressureLimit: true, idleTimeout: 120 },
}
```

`ReserveSocketSlot` counts synchronously per user (5) and per instance (5,000) and answers `429 TOO_MANY_SOCKETS` or `503 OVERLOADED` with `Retry-After`, like the SSE hub; `Hub.Remove` releases it once. `DocumentsService.ApplyEdit` checks membership again inside its transaction, applies the edit with the version guard and the `ClientMessageId` unique key, and calls `PublishChange` so other instances wake through `LISTEN`. `NewBucket` is an in-memory token bucket. An error thrown in `onMessage` is an unhandled rejection (checked on Bun 1.4 with Hono 4.13), so the edit is wrapped and answered with its code; `PgCode` is from `backend/api/search-endpoints.md`, and the raw error is never logged (a Drizzle message holds the SQL and bound values). Recent Hono releases mark `hono/bun` deprecated in favour of the `@hono/bun` package with the same `upgradeWebSocket` and `websocket` exports; import from whichever the project's Hono version uses. `PgCode` is the helper of `backend/data/advisory-locks.md` (reads `cause` first); the raw error is never logged.

Other stacks: Node uses `ws` with `verifyClient` for the origin and session check and `maxPayload`; Socket.IO only where the project already runs it, with the same checks in its middleware.

## Verify

- [ ] `[M]` An upgrade with a foreign `Origin` returns 403; without a session, 401.
- [ ] `[M]` A 100 KB message closes the socket with 1009; a malformed message gets `VALIDATION_FAILED`.
- [ ] `[M]` `Join` with another tenant's document returns `DOCUMENT_NOT_FOUND` and later `Edit`s for it are refused.
- [ ] `[S]` Revoking the session closes the socket with 4401 within 60 s.
- [ ] `[S]` Resending an edit with the same `ClientMessageId` after reconnect applies it once.

## Pitfalls

- **No `Origin` check because "the cookie is SameSite"** → subdomains and old browsers still open the socket → exact allow-list on every upgrade.
- **Trusting `DocumentId` in messages after the first check** → a client switches ids mid-stream → check `Joined` on every message.
- **Bun defaults for payload and buffer (16 MB each)** → one client holds hundreds of MB → set both limits.
- **Pushing full records over the socket** → hidden fields leak → hints plus refetch, as in SSE.

## Related

`backend/api/realtime-sse.md` · `frontend/realtime-ui.md` · `domains/messaging/presence-typing.md` · `backend/reliability/idempotency.md` · `quality/reliability/backpressure.md` · `devops/nginx-tls.md`
