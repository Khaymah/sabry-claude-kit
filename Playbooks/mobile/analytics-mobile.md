# Product analytics in the mobile app

- **Situation:** "track what users do in the app", screen views, funnel from product to checkout, Firebase Analytics or Mixpanel in React Native, events while offline, duplicate events after retries, the App Store privacy label and the Play "Data safety" form, iOS tracking permission (ATT), "analytics shows more orders than the database".
- **Skip when:** the server side of events (ingest endpoint, schemas, storage, dedupe) is `backend/reporting/event-tracking.md`; web tracking is `frontend/analytics-tracking-client.md`. Business numbers (orders, revenue) come from business tables, never from app events.
- **Decision:** the app calls one typed `Track(Name, Properties)` function whose names and properties come from a catalog in code; events get a client `EventId` (UUID) and `OccurredAt` when they happen, wait in a persisted queue per user, and are sent in batches of at most 50 to the project's ingest endpoint (`POST /events` from `backend/reporting/event-tracking.md`) with the same ids on every retry. Nothing is queued without consent where consent is required, and no property carries personal data or free text. A third-party SDK, when the owner wants one, sits behind the same `Track` and catalog.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few key events (sign-up, first order) through one `Track` wrapper; no personal data |
| Standard | Production app: typed catalog, persisted offline queue, consent, screen views, store privacy forms kept in sync |
| Advanced | Funnels and experiments drive decisions: event schema versions, per-build event health, ad attribution under ATT rules |

## Rules

### Minimum — always, never cut

- One `Track` function; screens never call an SDK directly. Event names and property types come from a typed catalog that mirrors the server's `EventSchemas`.
- Properties are ids, enums and bounded numbers only: no phone, email, name, address, national id, search text, chat text or full URLs (`security/personal-data.md`). A search is tracked as `ResultsCount` and `QueryLength`, not the query.
- Tenant and user are never sent as properties; the server takes them from the session. The app sends only the per-install `AnonymousId` (a random UUID stored on the device, never a hardware id or advertising id).
- `EventId` is generated once when the event happens and resent unchanged on every retry, so the server's dedupe makes retries harmless.
- Analytics never blocks the UI and never crashes the app: `Track` is synchronous and cheap, sending happens later, a failed send stays queued.
- Revenue, order counts and stock are never computed from app events; at most an event refers to a server id (`OrderId`) so the two can be joined.

### Standard — adds

- Queue persisted per user (`Analytics:<UserId>` key, `anon` before login), capped at 1,000 events with the oldest dropped and the drop counted; events older than 7 days are dropped before sending (the server rejects them as `EVENT_TOO_OLD`); flushed on app background, every 30 s while active, and after reconnect, one flush at a time.
- Sign-out flushes the current user's queue (5 s budget) and then deletes what is left; events are never sent under the next user's session.
- Consent: where the tenant or the law requires it, nothing is queued before "accept"; "decline" deletes the queue; the choice is stored on the server as a user preference so it follows the user to a new phone.
- Screen views come from the navigator's state change, with the route name only (never params that may hold search text or tokens).
- A batch answered `429` or `5xx`, or with no response, stays queued and is retried with backoff (honouring `Retry-After`); `400`, `413` and other `4xx` drop that batch and count it, so one bad event never jams the queue.
- The App Store privacy label and the Play Data safety form list exactly what the catalog sends; a new property type is a release-checklist item.
- iOS App Tracking Transparency is requested only when the app actually tracks across other companies' apps (ad attribution with IDFA); first-party analytics without IDFA does not ask.

### Advanced — adds

- Breaking property changes ship as a new event name or version; the server accepts every version still inside the app's compatibility window (`mobile/force-update.md`).
- A per-build event health view: events per session by build, rejected counts by code, so a release that stopped sending `CheckoutStarted` is noticed within a day.
- Ad-network SDKs (Meta, TikTok) only behind consent and ATT, and conversion events for ads are sent server-side from business tables (`integrations/meta-conversions-api.md`, `integrations/tiktok-ads-events.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone offline for 3 days, 400 events queued | Sent as 8 batches of 50 on reconnect; each `EventId` stored once; the server corrects time by `SentAt` skew. After 10 days offline, events older than 7 days are dropped on the device, matching the server's `EVENT_TOO_OLD` rule |
| App killed after the batch was sent but before the queue was saved | Same batch resent with the same `EventId`s; server dedupes; no double count |
| User A signs out with 30 queued events, user B signs in | A's queue flushed under A's session or deleted; B starts with an empty queue; nothing of A's reaches B's session |
| Tenant requires consent and the user declines | No event queued or sent; existing queue deleted; the server drops anything marked `Consent=false` |
| A developer tracks `SearchSubmitted { Query: "01012345678" }` | Type error in the catalog (no such property); the server schema rejects it with `VALIDATION_FAILED` if a modified build sends it |
| Attacker: a modified app posts events with another tenant's `TenantId` or a forged `UserId` | Ignored: the server takes tenant and user from the session; the events stay analytics-only and never change business data |
| Server answers `400 VALIDATION_FAILED` for a whole batch | Batch dropped and counted; later batches still sent |
| Ingest returns `429` with `Retry-After: 60` | Queue kept; next flush after 60 s; UI unaffected |
| Device clock set to 2030 | Server stores the client time as sent and analyses by the corrected `EventTime` (capped at receive time) |
| Data at 100×: 200,000 daily users, 40 events each | One request per 50 events (about 160,000 requests a day, under 10/s average); queue capped at 1,000 per device, so storage stays under ~300 KB; no per-event request |
| Twice / parallel: the background flush and a 30 s timer flush start together | Single-flight: the second call returns the running promise; no batch sent twice by the app, and server dedupe covers a crash between send and save |

## Example — Standard, Expo + TypeScript

```ts
import AsyncStorage from "@react-native-async-storage/async-storage"
import * as Crypto from "expo-crypto"

type TEventProps = {
  ProductViewed: { ProductId: string; Source: "Search" | "Category" | "Home" | "Link" }
  CartItemAdded: { ProductId: string; Quantity: number }
  CheckoutStarted: { CartId: string; ItemsCount: number }
  ScreenViewed: { Screen: string }
}
type TQueued = { EventId: string; Name: keyof TEventProps; OccurredAt: string; Properties: object }

const MAX_QUEUE = 1000
const BATCH = 50
let Queue: TQueued[] = []
let QueueKey = "Analytics:anon"
let Consent = false
let Flushing: Promise<void> | null = null

export async function UseAnalyticsScope(UserId: string | null, HasConsent: boolean) {
  QueueKey = `Analytics:${UserId ?? "anon"}`
  Consent = HasConsent
  Queue = Consent ? JSON.parse((await AsyncStorage.getItem(QueueKey)) ?? "[]") : []
  if (!Consent) await AsyncStorage.removeItem(QueueKey)
}

export function Track<N extends keyof TEventProps>(Name: N, Properties: TEventProps[N]) {
  if (!Consent) return
  Queue.push({ EventId: Crypto.randomUUID(), Name, OccurredAt: new Date().toISOString(), Properties })
  if (Queue.length > MAX_QUEUE) Queue.splice(0, Queue.length - MAX_QUEUE)
  void AsyncStorage.setItem(QueueKey, JSON.stringify(Queue))
}

export function Flush(AnonymousId: string) {
  Flushing ??= SendAll(AnonymousId).finally(() => { Flushing = null })
  return Flushing
}

async function SendAll(AnonymousId: string) {
  const MinTime = Date.now() - 7 * 86_400_000
  Queue = Queue.filter((E) => Date.parse(E.OccurredAt) > MinTime)
  while (Consent && Queue.length > 0) {
    const Batch = Queue.slice(0, BATCH)
    const Res = await Api.Post("/events", { AnonymousId, SentAt: new Date().toISOString(), Events: Batch }, { TimeoutMs: 10_000 }).catch(() => null)
    if (!Res || Res.Status === 429 || Res.Status >= 500) return
    const Sent = new Set(Batch.map((E) => E.EventId))
    Queue = Queue.filter((E) => !Sent.has(E.EventId))
    await AsyncStorage.setItem(QueueKey, JSON.stringify(Queue))
  }
}
```

Typechecked with Expo SDK 54, `expo-crypto` 15 and AsyncStorage 2.2 (`Api` is the project's HTTP client, which adds the session token). The body matches `IngestBody` in `backend/reporting/event-tracking.md`. Sign-out awaits `Flush` with a 5 s timeout, then calls `UseAnalyticsScope(null, ...)` after removing the old key. Backoff after `429` / `5xx` lives in the caller's timer.

Other stacks: Firebase Analytics (`@react-native-firebase/analytics`) called inside `Track` with the same catalog, `setAnalyticsCollectionEnabled(false)` until consent; Flutter: the same queue in `shared_preferences` or SQLite behind one `track()` function.

## Verify

- [ ] `[M]` `grep -rn "analytics()\.\|mixpanel\.\|logEvent(" src/` finds calls only inside the `Track` module.
- [ ] `[M]` No catalog property is a free-text, phone, email or URL field.
- [ ] `[S]` Airplane mode, 60 events, reconnect: the server stores exactly 60, even when the app is killed during the flush.
- [ ] `[S]` Sign out with queued events and sign in as another user: none are attributed to the second user.
- [ ] `[S]` Declining consent sends zero requests to `/events` (proxy capture).
- [ ] `[A]` A build that stops sending a catalog event shows up in the per-build event health view within a day.

## Pitfalls

- **New `EventId` on each retry** → double-counted funnels → generate at the moment of the event.
- **Route params in screen views** → search text and tokens in analytics → route name only.
- **Using events for revenue** → numbers that never match the books → business tables.
- **ATT prompt "just in case"** → a scary prompt and App Review questions for no benefit → ask only when IDFA is used.

## Related

`backend/reporting/event-tracking.md` · `backend/reporting/funnels.md` · `security/personal-data.md` · `mobile/offline-sync.md` · `mobile/force-update.md` · `mobile/crash-reporting.md`
