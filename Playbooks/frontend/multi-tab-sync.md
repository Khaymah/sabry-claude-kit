# Keeping browser tabs in sync

- **Situation:** the same app open in several tabs: "I saved in one tab and the other still shows the old status", "I logged out but the other tab still works", "every tab polls the server", "ten tabs, ten live connections", "two tabs ran the same background sync", a draft typed in two tabs, "the cart count differs between tabs".
- **Skip when:** the app is single-page by nature (a kiosk, a POS register locked to one window). Logout and login across tabs: `frontend/auth-ui.md`; switching company across tabs: `frontend/tenant-switcher.md`; offline outbox replay: `frontend/offline-pwa-web.md`. This file is the shared mechanism they use.
- **Decision:** tabs exchange only small typed hints on `BroadcastChannel` (`"auth"` for session and tenant events, `"app"` for `{ V, Type: "Changed", TenantId, UserId, Keys }` after a successful save), each receiving tab ignores hints for another scope and invalidates its own queries so data is refetched through the API; work that must run once per browser (live connection, polling, timers, outbox replay) runs in the tab holding a Web Lock. Cache contents, tokens and personal data never travel between tabs. Channel names and message shapes are defaults when the project has none; scope checks on every message and the server as the only source of truth are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Refetch on focus (TanStack default) plus cross-tab logout |
| Standard | Users keep many tabs open: change hints between tabs, one leader for polling or the live stream |
| Advanced | Shared offline queue, one WebSocket per browser relayed to tabs, per-tab drafts |

## Rules

### Minimum — always, never cut

- Keep `refetchOnWindowFocus` on for server data: a tab brought to front refetches stale queries even if every hint was missed.
- Logout in one tab clears every tab (`BroadcastChannel("auth")`, `frontend/auth-ui.md`); never rely on the next API call failing.
- No access token, cookie value, personal data or cached record goes on a channel or in `localStorage` as a sync mechanism; any script on our origin can read both.
- A received message is parsed with a schema and checked against the tab's own `TenantId` and `UserId`; a hint for another scope is ignored (the other tab may be on another company or another signed-in user after a switch).

### Standard — adds

- After a mutation succeeds, the tab that saved calls `AnnounceChanged(Scope, Keys)` with the query key prefixes it invalidated locally; other tabs coalesce hints for 300 ms and invalidate those keys. Hints never carry the new values.
- Messages carry a version field `V`; a tab on an older deploy ignores shapes it does not know instead of crashing.
- One leader per browser for repeated background work (`RunAsLeader("Leader:Live", …)` with `navigator.locks`): the leader holds the SSE or WebSocket connection, unread-count polling and the idle timer; when it closes, the lock passes to the next tab automatically. Followers get the leader's hints over the channel.
- Feature-detect: no `navigator.locks` (very old browsers) → every tab does its own work; no `BroadcastChannel` → fall back to the `storage` event with a key written and removed at once.
- Drafts in `localStorage` are keyed per record and carry `SavedAt`; a tab that finds a newer draft from another tab asks before overwriting the form. Server drafts with `Version` are the durable copy (`backend/workflows/drafts-autosave.md`).
- The same form open in two tabs saves with the record's `Version`; the second save gets `409 EDIT_CONFLICT` and the conflict dialog (`frontend/forms.md`).

### Advanced — adds

- Shared offline queue replayed by one tab at a time under `navigator.locks.request("Outbox", { ifAvailable: true })` (`frontend/offline-pwa-web.md`).
- The leader tab relays realtime hints to followers; followers do not open their own stream (`frontend/realtime-ui.md`, `frontend/websocket-client.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order marked Paid in tab A; tab B shows the order list | Tab B receives `Changed` with the orders prefix within ~300 ms, refetches once, shows Paid |
| Tab B is on company Y, tab A saved in company X | Hint ignored by tab B (scope mismatch); nothing refetched, nothing shown from X |
| User signs out and another user signs in on the same browser while an old tab is open | The old tab reloads on the `auth` message; any late `Changed` hint for the first user is ignored by `UserId` |
| Attacker script on another site posts to our channel | Impossible: `BroadcastChannel` is per origin; a script on our origin (XSS) could, which is why hints carry no data and every refetch is permission-checked by the API |
| Leader tab is closed or crashes | The Web Lock is released; the next waiting tab becomes leader and opens the live connection within a second |
| Tab frozen in the background for an hour, misses hints | On focus `refetchOnWindowFocus` refetches stale queries; correctness never depends on hints |
| A tab on yesterday's build receives `V: 2` messages | Schema fails; ignored; the tab still refetches on focus |
| Data at 100×: 20 tabs open, a bulk import fires 500 saves | Hints coalesced per key every 300 ms in each tab; one leader holds the stream; the server sees about one refetch per key per tab per 300 ms, not 500 × 20 |
| Twice / parallel: the same "Pay" form submitted from two tabs | Same record `Version` or idempotency key; the server applies one, the other gets `409` or the stored result (`backend/reliability/idempotency.md`) |
| Twice / parallel: two tabs start at once and both want to be leader | `navigator.locks` grants the lock to one; the other waits; never two live connections from the same browser |

## Example — Standard, Next.js + TanStack Query

```tsx
"use client"

const TabMessage = z.object({
  V: z.literal(1),
  Type: z.literal("Changed"),
  TenantId: z.uuid(),
  UserId: z.uuid(),
  Keys: z.array(z.array(z.union([z.string().max(100), z.number(), z.null()])).max(6)).max(20),
})
type TScope = { TenantId: string; UserId: string }

const AppChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("app") : null

export function AnnounceChanged(Scope: TScope, Keys: (string | number | null)[][]) {
  AppChannel?.postMessage({ V: 1, Type: "Changed", TenantId: Scope.TenantId, UserId: Scope.UserId, Keys })
}

export function useTabSync(Scope: TScope) {
  const Client = useQueryClient()
  useEffect(() => {
    if (!AppChannel) return
    const Pending = new Map<string, (string | number | null)[]>()
    let Timer: ReturnType<typeof setTimeout> | undefined
    const Flush = () => {
      Timer = undefined
      for (const Key of Pending.values()) Client.invalidateQueries({ queryKey: Key })
      Pending.clear()
    }
    const OnMessage = (E: MessageEvent) => {
      const M = TabMessage.safeParse(E.data).data
      if (!M || M.TenantId !== Scope.TenantId || M.UserId !== Scope.UserId) return
      for (const Key of M.Keys) Pending.set(JSON.stringify(Key), Key)
      Timer ??= setTimeout(Flush, 300)
    }
    AppChannel.addEventListener("message", OnMessage)
    return () => { AppChannel.removeEventListener("message", OnMessage); clearTimeout(Timer) }
  }, [Client, Scope.TenantId, Scope.UserId])
}

export function RunAsLeader(Name: string, Work: (Signal: AbortSignal) => void) {
  const Stop = new AbortController()
  if (!("locks" in navigator)) {
    Work(Stop.signal)
    return () => Stop.abort()
  }
  navigator.locks.request(Name, { signal: Stop.signal }, () => new Promise<void>((Release) => {
    Work(Stop.signal)
    Stop.signal.addEventListener("abort", () => Release())
  })).catch(() => {})
  return () => Stop.abort()
}
```

A mutation's `onSuccess` invalidates locally and calls `AnnounceChanged(Scope, [OrderKeys.All(Scope)])`; `BroadcastChannel` does not deliver to the sending tab, so no tab refetches twice. `RunAsLeader` returns a stop function for the effect cleanup; `Work` stops its connection when the signal aborts. Typechecked with TypeScript 5.9, React 19, TanStack Query 5 and Zod 4. Other stacks: Vue and Svelte use the same channel and lock calls; TanStack's `broadcastQueryClient` plugin copies cache data between tabs and is not used for scoped data for that reason.

## Verify

- [ ] `[M]` Sign out in one tab: every other tab shows the sign-in page within a second.
- [ ] `[S]` Save in tab A: tab B's network panel shows one refetch for the affected list, none for other keys.
- [ ] `[S]` Switch tab B to another company, save in tab A: tab B makes no request.
- [ ] `[S]` Open 5 tabs: one live connection in the server log; close the leader and another tab connects.
- [ ] `[A]` Go offline in two tabs, queue changes, reconnect: each queued item reaches the server once.

## Pitfalls

- **Syncing cache contents between tabs** → stale or foreign-scope data shown → hints plus refetch.
- **Every tab polling and streaming** → N× server load per user → one leader by Web Lock.
- **`localStorage` writes as the only sync** → no event in the writing tab and races between tabs → `BroadcastChannel` with a schema.
- **Trusting hints for correctness** → frozen tabs miss them → refetch on focus stays on.

## Related

`frontend/auth-ui.md` · `frontend/tenant-switcher.md` · `frontend/data-fetching.md` · `frontend/realtime-ui.md` · `frontend/offline-pwa-web.md` · `frontend/session-expiry-ui.md` · `frontend/forms.md`
