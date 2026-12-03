# Realtime UI (SSE and WebSockets)

- **Situation:** screens that update without refresh: new orders on a kitchen or branch screen, order status for a customer, notifications badge, live dashboard, chat, "the screen doesn't update until I refresh", "the socket disconnects", "duplicate notifications".
- **Skip when:** data changes rarely and a 30–60 s `refetchInterval` or refetch on focus is enough; that is simpler and correct.
- **Decision:** server-to-browser updates use Server-Sent Events whose events are small hints (SSE `id`, `event: <Type>`, data `{ Type, EntityId, Version }`) that invalidate TanStack Query keys; the server side (session-derived channels, `Events` table, `Last-Event-ID` replay, `reset`, caps) is `backend/api/realtime-sse.md` and this file follows it. WebSockets only when the browser must also send a high rate of messages (chat typing, collaborative editing). The connection is authenticated by the session cookie and the screen stays correct when it drops. The project's existing realtime transport (Pusher, Ably, Supabase, Socket.IO) wins over the defaults below; tenant scoping and authentication of every connection stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Polling with `refetchInterval` and refetch on focus; or one SSE screen with hints only |
| Standard | SSE invalidation events, reconnect and resume, one connection per tab, several server instances (`backend/api/realtime-sse.md`) |
| Advanced | WebSocket chat or collaboration, presence, one leader tab per browser |

## Rules

### Minimum — always, never cut

- The stream carries change hints, not the source of truth: on an event, `invalidateQueries` for the affected prefix; the refetch goes through the normal permission-checked API (`data-fetching.md`).
- The server derives the tenant and user from the session cookie at connect; a client never subscribes to a channel name it sends (`orders:<TenantId>`), and a requested scope (`?ProjectId=`) is loaded under the tenant filter first (`404` if not found).
- Never put a token in the stream URL (`?token=`): URLs land in proxy and access logs. Same-origin `EventSource` sends cookies; a cross-origin socket uses a single-use ticket valid for 30 seconds from an authenticated POST.
- WebSocket servers check the `Origin` header against an exact allow-list (cross-site WebSocket hijacking); SSE endpoints are GET and change nothing.
- Event data is parsed with a schema and never rendered as HTML; personal data never travels in an event.
- When the connection is down, the UI says so ("Live updates paused") and falls back to polling every 30 s; it never pretends to be live.

### Standard — adds

- The browser reconnects with `Last-Event-ID`; the server replays up to 500 missed events, or sends one `reset` event when more were missed or the first is older than 10 minutes; `reset` invalidates every query of the current scope.
- `EventSource` reconnects on its own after a network drop (the server's `retry:` sets the delay), but a non-200 answer closes it for good: on `401` refresh the session once (`auth-ui.md`) and reconnect; on `429 TOO_MANY_STREAMS` stay on polling; on `503 OVERLOADED` (the per-instance cap, default 5,000 streams) poll and reopen the stream after `Retry-After`.
- One connection per tab shared by all components through a provider; components subscribe to event types. Close it after the tab is hidden for 5 minutes and reconnect on return.
- The server sends a `: ping` comment every 20 s so Nginx and Bun do not cut idle streams; Nginx has `proxy_buffering off` for the route (`devops/nginx-tls.md`).
- Named events: the server writes `event: <Type>`, so the client uses `addEventListener(Type, …)`; `onmessage` only receives unnamed events.
- Coalesce bursts: invalidations for the same key within 500 ms run once.
- Deduplicate by event id on the client; a replayed event is ignored if already applied.
- On logout or scope switch, close the connection before clearing the cache, then reconnect with the new scope.

### Advanced — adds

- WebSocket messages from the browser are validated with a schema, size-capped (default 16 KB), and rate-limited per connection; the server closes abusive connections.
- Presence and typing indicators are best-effort and expire on their own (TTL 30 s).
- `BroadcastChannel` leader election so only one tab per browser holds the connection when many tabs are open.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker with tenant A's session asks for `?Channel=orders:<TenantB>` or `?ProjectId=<tenant B project>` | Channel name ignored, channels come from the session; the foreign `ProjectId` gets `404 PROJECT_NOT_FOUND` before the stream opens; no tenant B event is sent |
| Cross-site page opens a WebSocket to our domain with the victim's cookie | Handshake rejected (`403`) because `Origin` is not on the allow-list |
| Session revoked or expired while the stream is open | Server re-checks every 60 s and closes the stream; reconnect gets `401`; one session refresh, then reconnect or the login redirect |
| Laptop sleeps 2 hours, wakes | Reconnect with `Last-Event-ID` older than 10 minutes: one `reset` event; the screen refetches its queries once |
| Push arriving before the change is visible to the refetch | Cannot happen: the `Events` row is written in the business transaction and `NOTIFY` fires on commit, so the refetch sees the new row |
| Two events for the same order arrive out of order | Both only invalidate; the refetch returns the latest version |
| User opens 15 tabs of the dashboard, or the instance is full | Standard: 5 streams per user per instance; the sixth gets `429 TOO_MANY_STREAMS` (a full instance, default 5,000 streams, answers `503 OVERLOADED` with `Retry-After`), shows "Live updates paused" and polls every 30 s; Advanced: one leader tab holds the stream and relays via `BroadcastChannel` |
| Data at 100×: 10,000 open screens on 4 instances, 200 events/s | Server: 4 `LISTEN` connections and one batch read per wake, no query per client; client: only its tenant's events, one invalidation per key per 500 ms, each refetch a capped page (client asks 20, server cap 100) |
| Burst of 300 order events in 2 seconds after a batch import | Coalesced to one invalidation per key per 500 ms: about 4 refetches, not 300 |
| Twice / parallel: the same event delivered twice after a reconnect replay | Client ignores the second by event id; the notification badge counts it once |
| Corporate proxy buffers or kills SSE | `onopen` never fires or `onerror` fires, so `Live` stays false: "Live updates paused" and polling every 30 s. SSE `: ping` comments never reach JavaScript, so they cannot serve as a client watchdog |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

const ChangeEventSchema = z.object({ Type: z.enum(["Order.Changed", "Notification.Created"]), EntityId: z.string().uuid(), Version: z.number().int() })
const KeysFor = { "Order.Changed": OrderKeys.All, "Notification.Created": NotificationKeys.All } as const

export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const Client = useQueryClient()
  const Scope = useScope()
  const [Live, SetLive] = useState(false)

  useEffect(() => {
    const Seen = new Set<string>()
    const Pending = new Map<string, readonly unknown[]>()
    let Timer: ReturnType<typeof setTimeout> | undefined
    const Flush = () => { Pending.forEach((Key) => Client.invalidateQueries({ queryKey: Key })); Pending.clear(); Timer = undefined }
    const Queue = (Key: readonly unknown[]) => { Pending.set(JSON.stringify(Key), Key); Timer ??= setTimeout(Flush, 500) }
    const OnChange = (Message: MessageEvent<string>) => {
      if (Seen.has(Message.lastEventId)) return
      Seen.add(Message.lastEventId)
      if (Seen.size > 1000) Seen.delete(Seen.values().next().value!)
      let Raw: unknown
      try { Raw = JSON.parse(Message.data) } catch { return }
      const Parsed = ChangeEventSchema.safeParse(Raw)
      if (Parsed.success) Queue(KeysFor[Parsed.data.Type](Scope))
    }

    const Source = new EventSource("/api/events/stream")
    Source.onopen = () => SetLive(true)
    Source.onerror = () => SetLive(false)
    for (const Type of ChangeEventSchema.shape.Type.options) Source.addEventListener(Type, OnChange)
    Source.addEventListener("reset", () => Client.invalidateQueries({ queryKey: [Scope.CompanyId] }))
    return () => { Source.close(); if (Timer) clearTimeout(Timer) }
  }, [Client, Scope])

  return <LiveContext.Provider value={Live}>{children}</LiveContext.Provider>
}
```

Components use `refetchInterval: Live ? false : 30_000` so a dead or closed stream degrades to polling. A source closed by `401` stays on polling until the session refresh (`auth-ui.md`) remounts the provider. The stream route, headers (`text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`), ping, replay and caps are in `backend/api/realtime-sse.md`. Other stacks: Socket.IO rooms named by the server from the session; Pusher or Ably private channels authorised by our endpoint per tenant.

## Verify

- [ ] `[M]` Connect with tenant A's cookie and a tenant B channel or project parameter: `404` or no tenant B event.
- [ ] `[M]` Access logs contain no token in any stream URL.
- [ ] `[S]` Kill the API for 20 s: the screen shows "paused", polls, then resumes with the missed events once.
- [ ] `[S]` Fire 300 events in a burst: one refetch per affected key per 500 ms in the network tab.
- [ ] `[S]` Nginx idle for 5 minutes: the stream stays open thanks to the 20 s ping.
- [ ] `[S]` Two API instances: an event raised on one reaches a client connected to the other.

## Pitfalls

- **Writing event payloads straight into the cache** → partial or stale entities on screen → invalidate and refetch.
- **`onmessage` for named events** → nothing ever fires → `addEventListener(Type, …)`.
- **Token in the query string** → leaked in logs → cookie or short ticket.
- **Channel name from the client** → cross-tenant eavesdropping → server-derived channel.
- **Treating `onerror` as "still live"** → screen silently stale → mark paused and poll until `onopen`.

## Related

`backend/api/realtime-sse.md` · `frontend/data-fetching.md` · `frontend/auth-ui.md` · `frontend/infinite-lists.md` · `backend/reporting/dashboards-kpis.md` · `devops/nginx-tls.md` · `backend/data/multi-tenancy.md`
