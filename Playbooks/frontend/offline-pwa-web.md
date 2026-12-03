# Offline and PWA for web apps

- **Situation:** "make it installable", "add to home screen", a web app used in shops or warehouses with weak internet, "it shows the dinosaur when the network drops", service worker, "users still see the old version after deploy", "queue the order and send it when online" from a browser.
- **Skip when:** real offline-first work with a local database, many offline edits and conflicts (a native or Capacitor app per `mobile/offline-sync.md`), or the app is only ever used online on desktop.
- **Decision:** a service worker (Serwist for Next.js) precaches the built static assets and an offline fallback page, sends navigations to the network with the offline page as fallback, and never caches authenticated API responses or per-user HTML by default; offline writes, when needed, go to an IndexedDB outbox where each item carries an idempotency key and is replayed in order when back online. A new version waits and asks the user to reload. The project's existing service worker setup and caching rules win over the defaults below; no personal or other-user data left in caches after logout and idempotent replay stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Installable manifest, offline fallback page, static assets cached |
| Standard | Read-only cached screens for the signed-in user, update prompt, small write outbox |
| Advanced | Shop or field use for hours offline, background sync, storage quotas managed |

## Rules

### Minimum — always, never cut

- `manifest.webmanifest` with `name`, `short_name` (Arabic and English per locale build or a neutral name), `start_url`, `display: "standalone"`, `dir`, `lang`, icons 192 and 512 plus a maskable icon.
- The service worker is served from the root with `Cache-Control: no-cache` so updates are found; static hashed assets are precached; navigations go to the network with a 3 s timeout and fall back to the offline page, never to cached per-user HTML.
- Never cache responses that carry personal data, tokens or `Set-Cookie`; API routes default to network-only. Logout deletes every cache and IndexedDB store holding user data (`caches.keys()` then `caches.delete`).
- Show the connection state: an offline banner from `navigator.onLine` plus failed-request detection (`onLine` lies on captive Wi-Fi).
- Money-moving actions (payments, refunds, transfers) never queue offline; the button says "needs connection" (`optimistic-ui.md`).

### Standard — adds

- Update flow: the new worker installs and waits; the app shows "New version available, reload" and calls `skipWaiting` only when the user accepts (or at the next cold start). Never `skipWaiting` + `clientsClaim` silently mid-form.
- On `activate`, the worker deletes every cache whose name is not in its current allow-list, so a cache added by a buggy release does not outlive it.
- Cached reads for the signed-in user (for example today's price list or route sheet) live in a cache or IndexedDB store named with the `UserId` and `TenantId`, have a max age (default 24 h) and show their age on screen.
- Outbox: each queued write is `{ Id, IdempotencyKey, Url, Body, CreatedAt, Attempts }` in IndexedDB; replay is sequential in creation order; `5xx`, `408`, `429` and a `409` with `Retry-After` (the same key still processing) wait for the next trigger; any other `4xx` stops the queue and shows that item for the user to fix. A fixed item gets a new `IdempotencyKey`, because the server replays the stored `4xx` for the old key and rejects a changed body under it with `422`.
- The server treats replayed writes like any request: session check, tenant filter, validation and the idempotency key; a replay of an already applied item returns the stored result (`backend/reliability/idempotency.md`).
- Replay triggers: the `online` event, app focus and a timer (every 30 s while items are pending); Background Sync is a bonus on Chromium only, never the only trigger (Safari and Firefox lack it).
- Ask for `navigator.storage.persist()` for shop devices; handle `QuotaExceededError` by dropping cached reads before outbox items, and never drop the outbox silently.
- Sessions expire offline too: on replay `401`, the outbox waits, the user logs in again, and replay resumes under the same user only.

### Advanced — adds

- Precache the screens a field worker needs (route list, catalog) on login with a progress indicator and a size cap (default 50 MB).
- iOS: installed PWAs get push only from 16.4 and storage can be evicted after weeks unused; plan for a full re-sync on open.
- Conflict rules per data kind follow `mobile/offline-sync.md` when edits to shared records are allowed offline.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User A logs out on a shared shop tablet, user B logs in | All user caches and IndexedDB stores of A are deleted at logout; B's outbox and caches are separate by `UserId`; B never sees A's cached screens |
| Attacker on the same device edits an outbox item to another tenant's `CustomerId` | Server validates on replay: the customer is looked up under the session's tenant and returns `404`; the item is shown as failed |
| Service worker caches `/api/orders` by mistake in an old release | New release's worker deletes caches not in its allow-list on `activate`; API routes are network-only from then on |
| Deploy while a user is in the middle of a form | Update banner waits; the form keeps working on the old version until the user reloads |
| 20 orders queued offline, connection returns | Replayed one by one in order with their keys; each server result replaces the pending marker; a `400 VALIDATION_FAILED` stops the queue at that item with a fix prompt, and the fixed item is resent under a new key |
| The same item replayed twice (tab crash after send, before delete) | Server returns the first result by idempotency key (or `409` with `Retry-After` while the first is still running, retried on the next trigger); one order exists |
| Captive portal Wi-Fi: `navigator.onLine` is true but requests fail | Failed fetches mark the app offline; replay waits for a successful health check |
| Storage quota hit on a 16 GB phone | Cached reads evicted first; outbox kept; the user is told when the outbox itself cannot be written |
| Data at 100×: shop tablet offline for a full day with 600 queued sales | Outbox holds 600 small records (well under 5 MB); replay is sequential at about 10 per second with the server deduping; the UI shows "312 of 600 sent" |
| Twice / parallel: two tabs both start replaying the outbox | A Web Lock (`navigator.locks.request("Outbox")`) lets only one tab replay; the other skips this round (`ifAvailable`) and runs on its next trigger; each item is still sent once |

## Example — Standard, Next.js + Serwist + idb

```ts
const Sw = self as unknown as ServiceWorkerGlobalScope & { __SW_MANIFEST: PrecacheEntry[] }

const Serwist = new SerwistApp({
  precacheEntries: Sw.__SW_MANIFEST,
  skipWaiting: false,
  clientsClaim: false,
  navigationPreload: true,
  runtimeCaching: [
    { matcher: ({ url }) => url.pathname.startsWith("/api/"), handler: new NetworkOnly() },
    { matcher: ({ request }) => request.mode === "navigate", handler: new NetworkOnly({ networkTimeoutSeconds: 3 }) },
    { matcher: ({ sameOrigin, url, request }) => sameOrigin && url.pathname.startsWith("/_next/static/") && ["style", "script", "font", "image"].includes(request.destination), handler: new StaleWhileRevalidate({ cacheName: "Static", plugins: [new ExpirationPlugin({ maxEntries: 200 })] }) },
  ],
  fallbacks: { entries: [{ url: "/offline", matcher: ({ request }) => request.mode === "navigate" }] },
})
Sw.addEventListener("message", (Event) => { if (Event.data === "SkipWaiting") Sw.skipWaiting() })
Serwist.addEventListeners()
```

```ts
export async function Enqueue(Db: IDBPDatabase<OutboxDb>, Url: string, Body: unknown) {
  await Db.add("Outbox", { Id: crypto.randomUUID(), IdempotencyKey: crypto.randomUUID(), Url, Body, CreatedAt: Date.now(), Attempts: 0, State: "Pending" })
}

export function ReplayOutbox(Db: IDBPDatabase<OutboxDb>) {
  return navigator.locks.request("Outbox", { ifAvailable: true }, async (Lock) => {
    if (!Lock) return
    const Items = (await Db.getAllFromIndex("Outbox", "ByCreatedAt")).filter((I) => I.State === "Pending")
    for (const Item of Items) {
      const Response = await fetch(Item.Url, { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": Item.IdempotencyKey }, body: JSON.stringify(Item.Body) }).catch(() => null)
      if (!Response || Response.status >= 500 || [408, 429].includes(Response.status) || (Response.status === 409 && Response.headers.has("Retry-After"))) {
        await Db.put("Outbox", { ...Item, Attempts: Item.Attempts + 1 })
        return
      }
      if (Response.status === 401) return
      if (!Response.ok) {
        await Db.put("Outbox", { ...Item, State: "NeedsFix", Error: (await Response.json().catch(() => ({}))).Code ?? String(Response.status) })
        return
      }
      await Db.delete("Outbox", Item.Id)
    }
  })
}
```

`SerwistApp` is the `Serwist` class from `serwist` imported under that name; the plugin and handler classes come from the same package (check your Serwist version's option names); `/offline` must be in the precache list so the fallback works on first offline load. Cross-origin images (signed storage URLs, avatars) are never runtime-cached. Cached reads for the signed-in user (Standard) are an explicit per-user IndexedDB store, not a navigation cache. The outbox database name includes the `UserId`, and logout deletes it with the caches. Other stacks: Workbox directly in Vite or CRA apps; Capacitor apps with SQLite follow `mobile/offline-sync.md`.

## Verify

- [ ] `[M]` DevTools Application: manifest valid, installable; offline navigation shows the offline page.
- [ ] `[M]` Log out, then inspect Cache Storage and IndexedDB: no user data remains.
- [ ] `[M]` Grep the service worker config: no `/api/` route with a caching handler.
- [ ] `[S]` Deploy with a tab open: the update banner appears; nothing reloads until accepted.
- [ ] `[S]` Go offline, queue 5 writes, come back: 5 records on the server, in order, no duplicates after a forced second replay.
- [ ] `[A]` Fill the quota in a test profile: cached reads are evicted, the outbox survives.

## Pitfalls

- **Caching API responses "for speed"** → one user's data served to another on a shared device, stale balances → network-only API.
- **Silent `skipWaiting`** → old page talks to new chunks, forms lost → user-approved reload.
- **Background Sync as the only replay** → nothing sends on Safari → `online`, focus and timer triggers.
- **Outbox without idempotency keys** → duplicate orders after a crash → key per item.
- **Queuing payments offline** → charges nobody can confirm → online only.

## Related

`mobile/offline-sync.md` · `frontend/optimistic-ui.md` · `frontend/data-fetching.md` · `frontend/web-performance.md` · `frontend/auth-ui.md` · `backend/reliability/idempotency.md` · `domains/restaurants/offline-pos.md`
