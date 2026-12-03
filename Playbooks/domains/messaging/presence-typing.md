# Presence and typing indicators

- **Situation:** "online now", green dot, "last seen 5 minutes ago", "Ahmed is typing…", driver or agent availability shown live; "he shows online all night", "the typing bubble never goes away".
- **Skip when:** availability is a business status the user sets (agent "available for tickets", driver "on shift"); that is a stored state (`domains/logistics/fleet-drivers.md`), not presence.
- **Decision:** presence and typing are ephemeral and never written to Postgres per heartbeat: each connection refreshes its score in a Redis sorted set per user every 25 s, a user is online while any connection's score is newer than 60 s, and only `LastSeenAt` is persisted once at the last disconnect; typing events are relayed to conversation members, throttled and never stored, and receivers expire them after 6 s. Intervals, limits and names are defaults when the project has none; the owner's rules and existing code win. Visibility checks, tenant isolation and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One server, a few hundred users: an in-memory map with the same TTL rules |
| Standard | Several instances, Redis, last seen, privacy setting |
| Advanced | 100k+ concurrent connections, presence subscriptions per viewer, regional clusters |

## Rules

### Minimum — always, never cut

- Online is derived from heartbeats with a TTL, never from a boolean set on connect and cleared on disconnect (sleeping laptops send no close frame).
- Presence of a user is returned only to users allowed to see them (same tenant and a shared conversation, team or booking); anyone else gets the user omitted, never `403` and never "offline" that differs from "unknown".
- Typing events are relayed only to current members of that conversation (the same membership check as `domains/messaging/in-app-chat.md`); never persisted, never pushed as notifications.
- Timestamps come from the server clock; a client-sent time is ignored.
- Transport is the project's realtime channel (`backend/api/realtime-sse.md`): with SSE the client sends `POST /presence/heartbeat` every 25 s and `POST /conversations/:Id/typing`, and receives presence and typing hints on its stream; with WebSockets the same messages go over the socket with `Origin` checked and Zod validation. Presence and typing hints are never written to the `Events` table and never replayed on `Last-Event-ID`.

### Standard — adds

- Key `presence:<TenantId>:<UserId>` is a sorted set of `ConnectionId → last heartbeat ms`; each heartbeat runs `ZADD`, `ZREMRANGEBYSCORE` of stale entries, and `EXPIRE` in one `MULTI`. `ConnectionId` is issued by the server when the stream or socket opens (over SSE the client echoes it signed with HMAC of the session id, so an invented or another user's id is refused), and a user holds at most 10 live connections; an 11th heartbeat id is refused with `429`, so a script cannot grow the set without bound.
- Going offline is announced after a 10 s grace with no live connection, so a network flap does not flicker the dot.
- `LastSeenAt` is written once when the last connection ends (`GREATEST` with the stored value), and at most every 5 minutes while online.
- A user's "hide last seen" setting removes `LastSeenAt` from every response for others, and is read at response time.
- Typing: the client sends at most one `typing` per 3 s per conversation; the server relays only when `SET typing:<TenantId>:<ConversationId>:<UserId> 1 NX PX 3000` succeeds, so faster events from any number of tabs are dropped; the membership check behind it is cached per connection for 60 s and dropped on a `chat.membership` event; a disconnect emits `typing.stop` for that user's conversations.
- Bulk presence lookup takes at most 200 user ids, filters them by visibility in one query, then one Redis pipeline.

### Advanced — adds

- Viewers subscribe to the presence of the users on their screen only; a change is pushed to those subscribers, not to the whole tenant.
- Reconnects after a deploy use jittered backoff (1–30 s) so 100k sockets do not return in the same second (`quality/reliability/graceful-shutdown.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two tabs open, one closes | The other connection's score is fresh; the user stays online |
| Laptop lid closed, no close frame | Score ages past 60 s; next read or sweep shows offline; `LastSeenAt` = last heartbeat time |
| Wi-Fi drops for 3 s and reconnects | Offline announcement waits 10 s and is cancelled; no offline/online flicker for viewers |
| Server instance crashes with 20k sockets | Their scores stop refreshing; users go offline within 60 s unless they reconnect elsewhere; no stuck "online" rows exist anywhere |
| `GET /presence?UserIds=` with an id from another tenant or a stranger | That id is absent from the response, the same as an unknown id; no `403`, no `LastSeenAt` |
| 5,000 ids in one presence request, or a non-uuid id | `400 VALIDATION_FAILED` with `Details` (`too_big` over 200 ids, `invalid_string` for the bad id); nothing queried |
| Attacker posts `typing` to a conversation id of another tenant or one they left | `404 CONVERSATION_NOT_FOUND`; nothing relayed |
| Client sends 50 `typing` events per second from 3 tabs | The Redis `NX PX 3000` key lets one through per 3 s per user and conversation; the rest are dropped silently, `204` each |
| Sender disconnects mid-typing | Server emits `typing.stop`; receivers also clear the indicator after 6 s with no refresh |
| User enables "hide last seen" while a viewer has their profile open | The next response omits `LastSeenAt`; the open socket gets a presence update without it |
| Data at 100×: 100k concurrent connections, heartbeat every 25 s | ~4,000 heartbeats/s, each one `MULTI` round trip; sets capped at 10 members; zero Postgres writes per heartbeat; `LastSeenAt` writes only on last disconnect or every 5 min |
| Twice / parallel: phone and laptop connect in the same second | Two members in the user's set; one "online" announcement because only the 0 → 1 transition announces |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ONLINE_MS = 60_000

export async function Heartbeat(TenantId: string, UserId: string, ConnectionId: string) {
  const Key = `presence:${TenantId}:${UserId}`
  const Now = Date.now()
  const Results = await Redis.multi()
    .zremrangebyscore(Key, 0, Now - ONLINE_MS)
    .zcard(Key)
    .zadd(Key, Now, ConnectionId)
    .pexpire(Key, ONLINE_MS)
    .exec()
  const LiveBefore = Number(Results?.[1]?.[1] ?? 0)
  const IsNew = Number(Results?.[2]?.[1] ?? 0) === 1
  if (IsNew && LiveBefore >= 10) {
    await Redis.zrem(Key, ConnectionId)
    throw new AppError("TOO_MANY_CONNECTIONS", 429)
  }
  if (LiveBefore === 0) await PublishPresence(TenantId, UserId, "online")
}

const LookupSchema = z.array(z.string().uuid()).min(1).max(200)

export async function GetPresence(Ctx: TCtx, Input: unknown) {
  const Ids = LookupSchema.parse(Input)
  const Visible = await Db.selectDistinct({ UserId: ConversationMembers.UserId, HideLastSeen: Users.HideLastSeen, LastSeenAt: Users.LastSeenAt })
    .from(ConversationMembers)
    .innerJoin(Users, and(eq(Users.Id, ConversationMembers.UserId), eq(Users.TenantId, ConversationMembers.TenantId)))
    .where(and(ForTenant(ConversationMembers), inArray(ConversationMembers.UserId, Ids), isNull(ConversationMembers.LeftAt),
      inArray(ConversationMembers.ConversationId, MyConversationIds(Ctx))))
  const Pipe = Redis.pipeline()
  for (const V of Visible) Pipe.zcount(`presence:${Ctx.TenantId}:${V.UserId}`, Date.now() - ONLINE_MS, "+inf")
  const Counts = (await Pipe.exec()) ?? []
  return Visible.map((V, I) => ({
    UserId: V.UserId,
    Online: Number(Counts[I]?.[1] ?? 0) > 0,
    LastSeenAt: V.HideLastSeen ? null : V.LastSeenAt,
  }))
}
```

`MyConversationIds(Ctx)` is a subquery of the caller's active memberships, so visibility is one SQL statement. The offline announcement and `LastSeenAt` write run from the socket's close handler after the 10 s grace, only when `ZCOUNT` of live scores is 0.

Other stacks: Phoenix Presence and Ably/Pusher presence channels give the same TTL semantics; keep the visibility filter in our API.

## Verify

- [ ] `[M]` Kill a client without closing the socket: it shows offline within 60–70 s.
- [ ] `[M]` Presence lookup for a user with no shared conversation returns nothing for that id.
- [ ] `[S]` No `UPDATE "Users"` per heartbeat in the query log during a 5-minute soak.
- [ ] `[S]` A 3 s reconnect produces no offline event for viewers.
- [ ] `[A]` Rolling deploy with 10k sockets: reconnects spread over 30 s, Redis CPU stays under its alert.

## Pitfalls

- **`IsOnline` boolean column toggled on connect/disconnect** → users online forever after a crash, plus write load → TTL heartbeats.
- **One Redis key per connection with `KEYS presence:*` to count** → blocks Redis at scale → one sorted set per user.
- **Typing stored as messages or notifications** → database bloat and phantom pushes → relay only.
- **Broadcasting every presence change to the whole tenant** → O(users²) messages → per-viewer subscriptions.

## Related

`domains/messaging/in-app-chat.md` · `backend/api/realtime-sse.md` · `backend/reliability/caching.md` · `backend/reliability/rate-limit.md` · `quality/reliability/graceful-shutdown.md` · `devops/nginx-tls.md`
