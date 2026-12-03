# Realtime UI (SSE and WebSockets)

- **Situation:** screens that update without refresh: new orders on a kitchen or branch screen, order status for a customer, notifications badge, live dashboard, chat, "the screen doesn't update until I refresh", "the socket disconnects", "duplicate notifications".
- **Skip when:** data changes rarely and a 30–60 s `refetchInterval` or refetch on focus is enough; that is simpler and correct.
- **Decision:** server-to-browser updates use Server-Sent Events carrying small "what changed" events (`{ Type, Id, Version }`) that invalidate TanStack Query keys; WebSockets only when the browser must also send a high rate of messages (chat typing, collaborative editing). The connection is authenticated by the session cookie, scoped to the tenant on the server, resumes with `Last-Event-ID`, and the screen stays correct if it drops. The project's existing realtime transport (Pusher, Ably, Supabase, Socket.IO) wins over the defaults below; tenant scoping and authentication of every connection stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Polling with `refetchInterval` and refetch on focus |
| Standard | SSE invalidation events, reconnect and resume, one connection per tab |
| Advanced | WebSocket chat or collaboration, presence, several server instances with a broker |

## Rules

### Minimum — always, never cut

- The stream carries change notices, not the source of truth: on an event, `invalidateQueries` for the affected prefix, or patch one entity only when the payload is the full entity with a `Version` newer than the cached one (`data-fetching.md`).
- The server derives the tenant and user from the session cookie at connect and filters every event by them; a client never subscribes to a channel name it sends (`orders:<TenantId>`).
- Never put a token in the stream URL (`?token=`): URLs land in proxy and access logs. Same-origin `EventSource` sends cookies; a cross-origin socket uses a single-use ticket valid for 30 seconds from an authenticated POST.
- WebSocket servers check the `Origin` header against an exact allow-list (cross-site WebSocket hijacking); SSE endpoints are GET and change nothing.
- Events carry ids and codes, never personal data the subscriber is not allowed to see; the UI loads details through the normal permission-checked API.
- When the connection is down, the UI says so ("Live updates paused") and falls back to polling; it never pretends to be live.

### Standard — adds

- Every event has a monotonically increasing `id`; the browser reconnects with `Last-Event-ID` and the server replays missed events from a bounded buffer (default 5 minutes) or sends `Type: "Resync"`, which invalidates everything on the screen.
- Reconnect with backoff and jitter (1 s, 2 s, 5 s, 10 s, max 30 s); `EventSource` reconnects on its own, but on a `401`/`403` response it stops: then refresh the session once (`auth-ui.md`) and reconnect.
- One connection per tab shared by all components through a provider; components subscribe to event types. Close it on `visibilitychange` hidden for over 5 minutes and reconnect with a resync on return.
- Server sends a heartbeat comment every 25 s so proxies (Nginx `proxy_read_timeout`, load balancers) do not cut idle streams; Nginx has `proxy_buffering off` for the route (`devops/nginx-tls.md`).
- Coalesce bursts: invalidations for the same key within 500 ms run once.
- Deduplicate by event id on the client; a replayed event is ignored if already applied.
- On logout or scope switch, close the connection before clearing the cache, then reconnect with the new scope.

### Advanced — adds

- Several API instances: events go through Redis pub/sub or Postgres `LISTEN/NOTIFY` (payload under 8 KB, ids only) so every instance can deliver them; the replay buffer lives in Redis or a table, not process memory.
- WebSocket messages from the browser are validated with a schema, size-capped (default 16 KB), and rate-limited per connection; the server closes abusive connections.
- Presence and typing indicators are best-effort and expire on their own (TTL 30 s).
- `BroadcastChannel` leader election so only one tab per browser holds the connection when many tabs are open.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker connects with a valid session of tenant A and asks for `?Channel=orders:<TenantB>` | Channel from the request is ignored; the server subscribes by the session's tenant; no tenant B event is ever sent |
| Cross-site page opens a WebSocket to our domain with the victim's cookie | Handshake rejected (`403`) because `Origin` is not on the allow-list |
| Session expires while the stream is open | Server closes the stream at session expiry; reconnect gets `401`; one refresh, then reconnect or the login redirect |
| Laptop sleeps 2 hours, wakes | Reconnect with `Last-Event-ID` outside the buffer: server sends `Resync`; the screen refetches its queries once |
| Event arrives before the API commit is visible (read-after-publish race) | Events are published after the transaction commits (outbox or post-commit hook); the refetch sees the new row |
| Two events for the same order arrive out of order | Entity patches apply only when `Version` is newer; invalidation refetches the latest anyway |
| User opens 15 tabs of the dashboard | Standard: 15 streams within the per-user limit (default 20, then `429`); Advanced: one leader tab holds the stream and relays via `BroadcastChannel` |
| Data at 100×: 5,000 connected screens, 200 events/s across tenants | Events fanned out per tenant channel, not filtered per connection from a global stream; Nginx and Node keep one long-lived connection each with no per-event database query |
| Burst of 300 order events in 2 seconds after a batch import | Client coalesces to one invalidation per key per 500 ms; one refetch, not 300 |
| Twice / parallel: the same event delivered twice after a reconnect replay | Client ignores the second by event id; the notification badge counts it once |
| Corporate proxy buffers or kills SSE | Heartbeats keep it alive; if no event or heartbeat for 60 s, the client switches to polling and says so |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

type ChangeEvent = { Type: "Order.Changed" | "Notification.Created" | "Resync"; Id?: string; Version?: number }

export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const Client = useQueryClient()
  const Scope = useScope()
  const [Live, SetLive] = useState(true)

  useEffect(() => {
    const Seen = new Set<string>()
    const Pending = new Map<string, readonly unknown[]>()
    let Timer: ReturnType<typeof setTimeout> | undefined
    const Flush = () => { Pending.forEach((Key) => Client.invalidateQueries({ queryKey: Key })); Pending.clear(); Timer = undefined }
    const Queue = (Key: readonly unknown[]) => { Pending.set(JSON.stringify(Key), Key); Timer ??= setTimeout(Flush, 500) }

    const Source = new EventSource("/api/events")
    Source.onopen = () => SetLive(true)
    Source.onerror = () => SetLive(Source.readyState === EventSource.CONNECTING)
    Source.onmessage = (Message) => {
      if (Seen.has(Message.lastEventId)) return
      Seen.add(Message.lastEventId)
      if (Seen.size > 1000) Seen.delete(Seen.values().next().value!)
      const Event = ChangeEventSchema.parse(JSON.parse(Message.data)) as ChangeEvent
      if (Event.Type === "Resync") return Client.invalidateQueries({ queryKey: [Scope.CompanyId] })
      if (Event.Type === "Order.Changed") Queue(OrderKeys.All(Scope))
      if (Event.Type === "Notification.Created") Queue(NotificationKeys.All(Scope))
    }
    return () => { Source.close(); if (Timer) clearTimeout(Timer) }
  }, [Client, Scope])

  return <LiveContext.Provider value={Live}>{children}</LiveContext.Provider>
}
```

Components use `refetchInterval: Live ? false : 30_000` so a dead stream degrades to polling. The `/api/events` route reads the session, sets `Content-Type: text/event-stream`, `Cache-Control: no-store`, writes `id:` and `data:` lines from the tenant channel and a `: ping` comment every 25 s. Other stacks: Socket.IO rooms named by the server from the session; Pusher or Ably private channels authorised by our endpoint per tenant.

## Verify

- [ ] `[M]` Connect with tenant A's cookie and a tenant B channel parameter: no tenant B event arrives.
- [ ] `[M]` Access logs contain no token in any stream URL.
- [ ] `[S]` Kill the API for 20 s: the screen shows "paused", falls back to polling, resumes with missed events.
- [ ] `[S]` Fire 300 events in a burst: one refetch per affected key in the network tab.
- [ ] `[S]` Nginx idle for 5 minutes: the stream stays open thanks to heartbeats.
- [ ] `[A]` Two API instances: an event raised on one reaches a client connected to the other.

## Pitfalls

- **Writing event payloads straight into the cache** → partial or stale entities on screen → invalidate, or patch full entities by version.
- **Token in the query string** → leaked in logs → cookie or short ticket.
- **Channel name from the client** → cross-tenant eavesdropping → server-derived channel.
- **Events published inside the transaction** → clients refetch before commit and miss the change → publish after commit.
- **In-memory fan-out with two instances** → half the clients miss events → broker.

## Related

`frontend/data-fetching.md` · `frontend/auth-ui.md` · `frontend/infinite-lists.md` · `backend/reporting/dashboards-kpis.md` · `architecture/events-side-effects.md` · `devops/nginx-tls.md` · `backend/data/multi-tenancy.md`
