# Analytics tracking in the browser

- **Situation:** "track page views and clicks", "added to cart" and "checkout started" events from the web app, sending events to our own `/events` endpoint or GA4 / Meta pixel, events lost when the tab closes, duplicate events, "the event carries the customer's phone", tracking before the cookie banner was answered, analytics slowing the page.
- **Skip when:** no screen or report reads client events. The consent banner that calls `SetAnalyticsConsent`: `frontend/cookie-consent-ui.md`. The ingest endpoint, event catalog on the server, dedupe and storage: `backend/reporting/event-tracking.md`; loading third-party tags: `quality/performance/third-party-scripts.md`; personal data rules: `security/personal-data.md`.
- **Decision:** one `Track(Name, Properties)` function, typed from the same event catalog the server validates, pushes events into an in-memory queue; the queue sends batches (at most 50 events, under 60 KB) to our first-party `/events` endpoint every few seconds and on page hide through `navigator.sendBeacon`, each event with a `EventId` generated when it happened so retries never double-count. Nothing is queued or sent until the visitor's analytics consent allows it, and properties hold ids and enums only. Batch sizes, intervals and names are defaults that follow the server playbook when the project has none; the project's analytics wrapper wins. Consent, no personal data and "money and orders never come from client events" stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Page views and a few key actions to our endpoint, consent gate |
| Standard | Typed catalog shared with the server, batching, flush on page hide, retry with the same ids, route-change page views in the App Router |
| Advanced | Third-party destinations fed after consent, sampling of high-volume events, experiment exposure events |

## Rules

### Minimum — always, never cut

- No event is created, queued or sent before analytics consent is granted when the tenant requires consent; declining clears the queue and the anonymous id (`security/personal-data.md`).
- Properties are ids, enums and bounded numbers only: never names, phones, emails, addresses, national ids, search text or free text. Paths are sent without the query string or hash (`/reset?token=…` becomes `/reset`).
- `Track` never awaits the network and never throws into the caller; a failing analytics call must not break a button.
- Revenue, orders and payment success are never taken from browser events; a `Purchase` event is display data at most (`backend/reporting/event-tracking.md`).
- Never send tenant ids or user ids from the client as identity; the server takes them from the session.

### Standard — adds

- The catalog is a type map in the shared contracts package (`ProductViewed: { ProductId: string; Source: "Search" | "Category" | "Home" | "Link" }`), so a wrong name or property fails the build, and the server's strict Zod schemas stay the authority.
- Each event gets `EventId = crypto.randomUUID()` and `OccurredAt = new Date().toISOString()` when it happens; the batch gets `SentAt` when sent; a retried batch keeps the same `EventId`s.
- Flush every 5 s, at 50 events or near 60 KB, and on `visibilitychange` to `hidden` and on `pagehide` via `sendBeacon` (same origin, `Blob` of `application/json`); if `sendBeacon` returns `false`, use `fetch(…, { keepalive: true })`. Both cap the body near 64 KB, so never exceed one batch.
- On a failed send keep the events (cap 500, oldest dropped and counted); `429` waits for `Retry-After`; `413` or `400` drops the batch and reports once, never retries forever.
- Page views in the App Router: one client component in the root layout tracks `usePathname()` changes, deduped by the last tracked path (React Strict Mode runs effects twice in development).
- Flush the queue before logout and before a company or branch switch, so events are not attributed to the next session.
- Impression events (a product shown in a list) are aggregated per list view (`ItemIds` capped at 50), never one event per row.
- Third-party pixels and GA4 load only through the third-party registry after their consent category, never on checkout, payment, login or account pages, and receive the same PII-free properties (a hashed email is still personal data).

### Advanced — adds

- Sampling of high-volume events (`PageViewed`) with the `SampleRate` sent on the event so the server can scale counts.
- Experiment exposure is tracked once per session per flag (`frontend/feature-flags-client.md`), with the variant the server assigned.
- Web Vitals are reported through the same queue as their own event names (`frontend/web-performance.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor has not answered the consent banner | `Track` returns immediately; nothing is queued; GA4 and pixels are not loaded |
| Visitor declines after 10 events were queued | The queue and the anonymous id are cleared; nothing is sent |
| Tab closed 1 s after "add to cart" | `pagehide` flush sends the batch with `sendBeacon`; the event arrives once |
| Network fails, then recovers; batch resent (Twice / parallel) | Same `EventId`s: the server dedupes; counts do not double |
| The same click handler fires twice (double click) | Two events with different ids, like two clicks; product actions are counted from business tables, not from these events |
| Developer passes `{ Phone: "010…" }` | Type error at build; if forced, the server's strict schema rejects that event with `VALIDATION_FAILED` |
| URL `/orders?Customer=Ahmed%20Ali` | Sent as `/orders`; the name never leaves the browser in an event |
| Attacker posts events with another tenant's id in the body | The server ignores body identity and stores them under the session's tenant; the client never sends it |
| Data at 100×: a catalog page showing 1,000 products, user scrolling for 10 minutes | Impressions aggregated per view; queue capped at 500; one request per 5 s at most; the main thread work per event is a push into an array |
| Server answers `429` with `Retry-After: 30` | Sending pauses 30 s; events wait in the queue within the cap |
| User switches branch mid-session | Queue flushed before the switch request; later events carry the new session's context |
| Ad blocker blocks third-party tags | First-party `/events` still works for consented users; the app does not break or retry the blocked tags |

## Example — Standard, Next.js

```tsx
import type { TrackEvents } from "@acme/contracts"

type Queued = { EventId: string; Name: string; OccurredAt: string; Properties: Record<string, unknown> }

const Queue: Queued[] = []
let PausedUntil = 0
let Consented = false
let InFlight = false

export function SetAnalyticsConsent(Value: boolean) {
  Consented = Value
  if (!Value) {
    Queue.length = 0
    try { localStorage.removeItem("AnonymousId") } catch {}
  }
}

export function Track<N extends keyof TrackEvents & string>(Name: N, Properties: TrackEvents[N]) {
  if (!Consented) return
  Queue.push({ EventId: crypto.randomUUID(), Name, OccurredAt: new Date().toISOString(), Properties: Properties as Record<string, unknown> })
  if (Queue.length > 500) Queue.splice(0, Queue.length - 500)
  if (Queue.length >= 50) void Flush(false)
}

function AnonymousId() {
  try {
    const Existing = localStorage.getItem("AnonymousId")
    if (Existing) return Existing
    const Created = crypto.randomUUID()
    localStorage.setItem("AnonymousId", Created)
    return Created
  } catch {
    return crypto.randomUUID()
  }
}

export async function Flush(Unloading: boolean) {
  if (!Consented || Queue.length === 0 || Date.now() < PausedUntil || (InFlight && !Unloading)) return
  const Serialize = (Events: Queued[]) => JSON.stringify({ AnonymousId: AnonymousId(), SentAt: new Date().toISOString(), Events })
  let Batch = Queue.slice(0, 50)
  let Body = Serialize(Batch)
  while (Batch.length > 1 && new Blob([Body]).size > 60_000) Body = Serialize((Batch = Batch.slice(0, Math.ceil(Batch.length / 2))))
  const Sent = new Set(Batch.map((E) => E.EventId))
  const Remove = () => { for (let I = Queue.length - 1; I >= 0; I--) if (Sent.has(Queue[I].EventId)) Queue.splice(I, 1) }
  if (Unloading && navigator.sendBeacon("/events", new Blob([Body], { type: "application/json" }))) return Remove()
  InFlight = true
  try {
    const Response = await fetch("/events", { method: "POST", body: Body, headers: { "Content-Type": "application/json" }, keepalive: true })
    if (Response.status === 429) PausedUntil = Date.now() + Number(Response.headers.get("Retry-After") ?? 30) * 1000
    else Remove()
  } catch {
  } finally {
    InFlight = false
  }
}

export function PageViews() {
  const Pathname = usePathname()
  const Last = useRef("")
  useEffect(() => {
    if (Last.current === Pathname) return
    Last.current = Pathname
    Track("PageViewed", { Path: Pathname })
  }, [Pathname])
  useEffect(() => {
    const Timer = setInterval(() => void Flush(false), 5_000)
    const OnHide = () => { if (document.visibilityState === "hidden") void Flush(true) }
    document.addEventListener("visibilitychange", OnHide)
    window.addEventListener("pagehide", OnHide)
    return () => { clearInterval(Timer); document.removeEventListener("visibilitychange", OnHide); window.removeEventListener("pagehide", OnHide) }
  }, [])
  return null
}
```

`PageViews` sits once in the root layout; `usePathname` never contains the query string. Any status other than `429` (including `400` and `413`) removes the batch, so a bad event never blocks the queue; only one send runs at a time (except the page-hide beacon), and sent events are removed by `EventId`, so a cap trim during the request never removes the wrong ones; the server reports rejected events in `Rejected`. A batch over 60 KB is halved until it fits, so no event is dropped for size; a single event over the limit is answered `413` and removed. `SetAnalyticsConsent` is called by the consent banner and on load from the stored choice. The anonymous id lives in `localStorage` only after consent. Other stacks: a managed SDK (PostHog, Segment) gets the same consent gate, PII-free properties and `Track` wrapper; Vue calls the same module from a router `afterEach`.

## Verify

- [ ] `[M]` Before consent, the network shows no `/events` call and no third-party tag.
- [ ] `[M]` Search the payloads for phone, email and query strings: none.
- [ ] `[S]` Add to cart and close the tab immediately: the event is stored once.
- [ ] `[S]` Block `/events` for a minute, then allow it: the queued events arrive once each.
- [ ] `[S]` Navigate between three pages: three `PageViewed` events, none duplicated in development.
- [ ] `[A]` A sampled event carries `SampleRate` and the report scales by it.

## Pitfalls

- **`await Track(...)` inside a click handler** → slow or broken buttons when analytics fails → fire and forget.
- **`fetch` on `beforeunload`** → events lost on close and bfcache disabled → `sendBeacon` on `pagehide` and `visibilitychange`.
- **New `EventId` on retry** → double counts → id created when the event happens.
- **Full URL as a property** → tokens and names in analytics → path without query.
- **Tracking before consent "just to count"** → legal exposure → nothing before consent.

## Related

`backend/reporting/event-tracking.md` · `frontend/cookie-consent-ui.md` · `quality/performance/third-party-scripts.md` · `security/personal-data.md` · `frontend/web-performance.md` · `frontend/feature-flags-client.md` · `frontend/client-state.md` · `frontend/env-config-client.md`
