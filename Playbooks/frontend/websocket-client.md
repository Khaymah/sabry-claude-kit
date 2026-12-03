# WebSocket client in the browser

- **Situation:** the browser side of a WebSocket: collaborative editor, live cursors, whiteboard, a live auction or a device control screen; "the socket reconnects in a loop", "edits got lost when Wi-Fi dropped", "the same edit was applied twice", "after deploy all clients hammer the server", "the socket stays dead after the laptop sleeps", "do I reconnect after close code 1008?".
- **Skip when:** the server only pushes updates (order boards, notifications, dashboards): SSE with `EventSource` in `frontend/realtime-ui.md`. Chat sends with `POST` and receives over SSE (`domains/messaging/in-app-chat.md`). The server side, message types and close codes: `backend/api/websockets.md`; this file follows it.
- **Decision:** one socket per tab, owned by a small client (`CreateSocket`) behind a provider: reconnect with full-jitter exponential backoff (1 s growing to a 30 s cap, reset after 60 s connected), a reaction per close code, re-`Join` and catch up over HTTP after every open, writes that carry a `ClientMessageId` and stay in a pending map until their `Ack` (resent after reconnect, applied once by the server), and ephemeral messages (cursors) dropped when the socket is down or backed up. The project's realtime library (Socket.IO, Yjs provider, Liveblocks) wins over the hand-written client; the same rules apply to its settings. Validation of inbound messages and no token in the URL are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One collaborative screen, one server instance |
| Standard | Production: reconnect policy, pending writes, catch-up, deploys that restart instances |
| Advanced | Many open tabs per user, offline editing, CRDT documents |

## Rules

### Minimum — always, never cut

- Same-origin `wss://` with the session cookie; no token, user id or tenant id in the URL (it lands in access logs). Native or cross-origin clients use the 30-second single-use ticket from `POST /ws-tickets` (`backend/api/websockets.md`).
- Every inbound frame is parsed in `try` and validated with a Zod discriminated union on `Type`; unknown or invalid frames are ignored, never rendered as HTML, never trusted for permissions.
- The socket carries hints and acks; the document state comes from the HTTP API. After every open: re-send `Join` for each joined document, then fetch `GET /documents/:Id/changes?AfterSeq=` and apply what was missed.
- The UI shows the connection state ("Reconnecting…", "Offline, changes will be sent") and never claims a change is saved before its `Ack`.
- Outgoing messages are size-checked before `send` (the server closes with `1009` over 64 KB): a too-large edit is split or rejected with a message, never sent to kill the socket.

### Standard — adds

- Backoff: `random(0, min(30 s, 1 s × 2^Attempt))`, the attempt counter reset only after 60 s of a healthy connection, so a server that accepts then drops does not get hammered.
- Close codes: `1000` by us → stay closed; `1012` (server restart) → reconnect after a random 1–5 s; `4401` (session revoked) → one session refresh (`frontend/auth-ui.md`), reconnect if it worked, else stop and show sign-in; `1008` (rate limit or invalid messages) → wait at least 60 s and report the bug; `1006` (no close frame, network or a refused upgrade) → backoff.
- A browser cannot read the HTTP status of a refused upgrade (`401`, `403`, `429` all surface as `1006`): every third failed attempt calls `GET /api/me`; a `401` there means sign-in, not more retries.
- Writes: `ClientMessageId = crypto.randomUUID()` created once per edit; the edit sits in the pending map until its `Ack`; on reconnect the pending edits are resent after the catch-up; no `Ack` within 10 s closes the socket and reconnects (half-open connections look alive).
- Ephemeral messages (cursor, selection) are throttled below the server's per-connection limit (default 20/s), skipped while `bufferedAmount` is over 64 KB, and never queued while offline.
- Listen to `online` to retry at once and skip attempts while `navigator.onLine` is false; after `visibilitychange` to visible, check the socket and reconnect if it is closed (timers are throttled in background tabs and after sleep).
- Close the socket when the tab has been hidden for 5 minutes, and on logout or tenant switch before clearing the cache (`frontend/tenant-switcher.md`); never replay missed state over the socket.

### Advanced — adds

- One socket per browser: a leader tab (Web Lock, `frontend/multi-tab-sync.md`) holds it and relays to other tabs over `BroadcastChannel`; a new leader takes over when the tab closes.
- Offline editing with a CRDT (Yjs): the local document persists in IndexedDB; sync after reconnect uses the provider's state vector, and authorization stays per document on the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Wi-Fi drops for 20 s during typing | State shows "Offline"; edits stay pending; on `online` the socket reopens, re-joins, catches up over HTTP, resends pending edits; each applied once |
| Deploy restarts the instance (`1012`) for 3,000 clients | Each waits a random 1–5 s; reconnects spread over 4 s, no spike at one instant |
| Session revoked on another device (`4401`) | One refresh attempt; it fails → socket stopped, pending edits kept in memory, sign-in dialog; after sign-in the page reloads the document and offers the unsent text |
| Server keeps refusing the upgrade (`403` origin, `429` cap) | Client sees `1006` only; backoff grows to 30 s; every third failure checks `/api/me`; the UI says "Live editing unavailable" and falls back to read-only polling |
| Edit sent, connection dies before the `Ack` | Resent after reconnect with the same `ClientMessageId`; the server's unique key returns the stored result; applied once |
| Laptop sleeps 2 hours | On wake `visibilitychange` finds the socket dead; reconnect, catch-up returns `reset` if too far behind and the document reloads from HTTP |
| Attacker frame or malformed JSON from a compromised proxy | Fails the schema; ignored; nothing rendered as HTML |
| User pastes a 2 MB block into the editor | Size check before `send`: the paste is split into edits under 60 KB, or refused with "too large to paste at once"; the socket is never closed by `1009` |
| Data at 100×: 50 collaborators, cursor moves at 60 fps each | Each client throttles cursors to 20/s and drops them under backpressure; the server relays without storing; rendering of remote cursors is batched per animation frame |
| Twice / parallel: user opens the same document in 3 tabs | Standard: 3 sockets within the per-user cap (5); Advanced: one leader socket relays to the others |

## Example — Standard, TypeScript client

```ts
export function CreateSocket(Url: string, Handlers: { OnMessage: (M: TInMessage) => void; OnStatus: (Live: boolean) => void; OnOpened: () => Promise<void>; OnAuthLost: () => Promise<boolean> }) {
  let Ws: WebSocket | null = null
  let Attempt = 0
  let StableTimer: ReturnType<typeof setTimeout> | undefined
  let RetryTimer: ReturnType<typeof setTimeout> | undefined
  let Closed = false
  const Joined = new Set<string>()
  const Pending = new Map<string, { Edit: TEdit; Resolve: (V: number) => void; Reject: (E: Error) => void; Timer?: ReturnType<typeof setTimeout> }>()
  const Backoff = (Min: number) => Math.max(Min, Math.random() * Math.min(30_000, 1_000 * 2 ** Attempt))
  const Schedule = (DelayMs: number) => { if (!Closed && !RetryTimer) RetryTimer = setTimeout(() => { RetryTimer = undefined; Open() }, DelayMs) }
  const SendRaw = (Body: object) => {
    const Text = JSON.stringify(Body)
    if (new TextEncoder().encode(Text).length > 60 * 1024) throw new Error("MESSAGE_TOO_LARGE")
    if (Ws?.readyState !== WebSocket.OPEN) return false
    return Ws.send(Text), true
  }
  const ArmAck = (Id: string) => {
    const Item = Pending.get(Id)
    if (Item) { clearTimeout(Item.Timer); Item.Timer = setTimeout(() => Ws?.close(4000, "ack timeout"), 10_000) }
  }

  function Open() {
    if (Closed || !navigator.onLine) return
    const Socket = (Ws = new WebSocket(Url))
    Socket.onopen = async () => {
      Handlers.OnStatus(true); StableTimer = setTimeout(() => { Attempt = 0 }, 60_000)
      for (const DocumentId of Joined) SendRaw({ Type: "Join", DocumentId })
      await Handlers.OnOpened().catch(() => undefined)
      if (Ws === Socket) for (const [Id, Item] of Pending) if (SendRaw(Item.Edit)) ArmAck(Id)
    }
    Socket.onmessage = (Evt) => {
      if (typeof Evt.data !== "string") return
      let Raw: unknown = null
      try { Raw = JSON.parse(Evt.data) } catch { return }
      const M = InMessage.safeParse(Raw).data
      if (!M) return
      if (M.Type === "Ack") {
        const Item = Pending.get(M.ClientMessageId)
        if (Item) { clearTimeout(Item.Timer); Pending.delete(M.ClientMessageId); Item.Resolve(M.Version) }
        return
      }
      if (M.Type === "Error" && M.Code === "NOT_FOUND" && M.DocumentId) Joined.delete(M.DocumentId)
      Handlers.OnMessage(M)
    }
    Socket.onclose = async (Evt) => {
      clearTimeout(StableTimer)
      for (const Item of Pending.values()) clearTimeout(Item.Timer)
      Handlers.OnStatus(false)
      Ws = null
      if (Closed) return
      Attempt++
      if (Evt.code === 4401) return (await Handlers.OnAuthLost()) ? Schedule(0) : Stop()
      if (Evt.code === 1008 || Evt.code === 1009) return Schedule(Backoff(60_000))
      if (Evt.code === 1012) return Schedule(1_000 + Math.random() * 4_000)
      if (Attempt % 3 === 0 && !(await Handlers.OnAuthLost())) return Stop()
      Schedule(Backoff(1_000))
    }
  }

  const OnOnline = () => { Attempt = 0; Schedule(0) }

  function Stop() {
    Closed = true
    clearTimeout(RetryTimer); clearTimeout(StableTimer)
    window.removeEventListener("online", OnOnline)
    Ws?.close(1000)
    for (const Item of Pending.values()) { clearTimeout(Item.Timer); Item.Reject(new Error("SOCKET_CLOSED")) }
    Pending.clear()
  }

  window.addEventListener("online", OnOnline)
  Open()
  return {
    Join: (DocumentId: string) => { Joined.add(DocumentId); SendRaw({ Type: "Join", DocumentId }) },
    SendCursor: (DocumentId: string, Position: number) => { if (Ws && Ws.bufferedAmount < 64 * 1024) SendRaw({ Type: "Cursor", DocumentId, Position }) },
    SendEdit: (Edit: Omit<TEdit, "Type" | "ClientMessageId">) => new Promise<number>((Resolve, Reject) => {
      const Full: TEdit = { Type: "Edit", ClientMessageId: crypto.randomUUID(), ...Edit }
      Pending.set(Full.ClientMessageId, { Edit: Full, Resolve, Reject })
      try { if (SendRaw(Full)) ArmAck(Full.ClientMessageId) } catch (E) { Pending.delete(Full.ClientMessageId); Reject(E as Error) }
    }),
    Stop,
  }
}
```

`InMessage` is the Zod union of the server's outbound types (`Joined`, `Ack`, `Cursor`, `Changed`, `Error`); `OnOpened` runs the HTTP catch-up and pending edits are resent only after it; `OnAuthLost` calls `GET /api/me`, refreshes once and resolves `true` when the session is valid or the check itself failed on the network (only a confirmed `401` stops the socket). The provider throttles `SendCursor` to 20/s. Typechecked with TypeScript 5.9; a Bun test with a real `Bun.serve` socket that drops the first edit and closes with `1012` showed one reconnect after the jittered delay, the edit resent and applied once. Other stacks: Socket.IO has its own reconnect (`reconnectionDelayMax: 30000`, `randomizationFactor: 0.5`) but still needs the ack ids and the HTTP catch-up.

## Verify

- [ ] `[M]` No token in the socket URL; malformed frames from a test server are ignored.
- [ ] `[S]` Offline 20 s while editing, then online: every edit applied once on the server (check the document's change log).
- [ ] `[S]` Restart the API: clients reconnect spread over 1–5 s (server connection log).
- [ ] `[S]` Revoke the session: the sign-in dialog appears and the socket stops retrying.
- [ ] `[S]` Block the upgrade with `403`: retries back off to 30 s; no tight loop in the network panel.

## Pitfalls

- **Fixed 1 s reconnect, or backoff reset on `onopen`** → thundering herd after deploys, accept-then-drop servers hammered → full jitter, cap, reset after 60 s healthy.
- **Fire-and-forget edits** → lost on a drop, or doubled on a naive resend → pending map plus `ClientMessageId`.

## Related

`backend/api/websockets.md` · `frontend/realtime-ui.md` · `domains/messaging/presence-typing.md` · `frontend/auth-ui.md` · `frontend/multi-tab-sync.md` · `quality/reliability/timeouts-retries.md`
