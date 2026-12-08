# Google and Outlook calendar sync

- **Situation:** appointments or bookings should appear in staff's Google or Outlook calendar; staff's personal busy times should block booking slots; "connect your calendar"; "the event was created twice", "I deleted it in Google and it came back", "sync stopped last week".
- **Skip when:** an `.ics` attachment or a read-only iCal feed URL is enough (one-way, no OAuth), or a scheduling product (Calendly, Cal.com) owns the calendars.
- **Decision:** our database is the source of truth for bookings and pushes them one way to the external calendar from background jobs: each push is an idempotent upsert keyed by a deterministic external id (Google: client-supplied event `id`; Outlook: `transactionId` on create, then the stored event id), driven by a `CalendarSyncs` row that compares `DesiredVersion` with `SyncedVersion`; external busy time is read as free/busy intervals only (no titles or attendees stored) and cached briefly; OAuth tokens are encrypted, and an `invalid_grant` marks the connection `Disconnected` instead of retrying. Lifetimes, intervals and codes are defaults when the project has none; the owner's rules and existing code win. Tenant filter, encrypted tokens, minimal scopes and no network calls inside transactions stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Push bookings to one Google calendar per staff member |
| Standard | Google and Outlook, updates and cancellations, busy times blocking slots, reconnect flow |
| Advanced | Push notifications and incremental sync, thousands of calendars, two-way edits, shared resource calendars |

## Rules

### Minimum — always, never cut

- Request the smallest scopes: Google `calendar.events` plus `calendar.freebusy`; Microsoft `Calendars.ReadWrite` delegated plus `offline_access`. Never full mailbox or contacts access.
- Refresh tokens are encrypted at rest (`security/secrets.md`), never logged, never returned by any API.
- Calls to Google or Microsoft happen in jobs, outside any database transaction; the booking commits first, then the job is enqueued from the outbox.
- The Google event id is derived from the booking id (`bk` + uuid hex: base32hex, 34 chars), so a retried create can never make a second event.
- Times are sent as an instant plus `timeZone: "Africa/Cairo"` (or the staff's zone), never a hand-built `+02:00` offset.

### Standard — adds

- `CalendarSyncs(TenantId, BookingId, ConnectionId, ExternalEventId, DesiredVersion, SyncedVersion, LastError)` unique `(TenantId, ConnectionId, BookingId)`; every booking change bumps `DesiredVersion` in its own transaction and enqueues a job with `Enqueue(Tx, TenantId, "Calendar.Push", …, SingletonKey = ConnectionId:BookingId)` on a queue created with `policy: "stately"` (`backend/reliability/background-jobs.md`), so at most one push per booking and connection runs at a time and one more waits; the job reads the current booking, upserts it and sets `SyncedVersion` with `WHERE "SyncedVersion" < $v`. Without that policy a slow job holding version 1 can overwrite the calendar after version 2 was pushed.
- Outlook create sends `transactionId` = booking id so a retried POST returns the same event; the returned id is stored before any further step.
- Cancelled booking → `DELETE` the event; `404`/`410` from the provider counts as done.
- Busy times: `freeBusy` (Google) or `getSchedule` (Graph) for the visible range, cached 5 minutes per connection, merged into `domains/booking/availability.md` as blocking intervals; the booking transaction still enforces `domains/booking/double-booking.md`.
- `invalid_grant` or `401` after a refresh → connection `Disconnected`, jobs for it stop, the staff member is notified once to reconnect; other `429`/`5xx` retry with backoff (`backend/reliability/outbound-calls.md`).
- An event deleted or moved by the staff member in Google is not recreated in a loop: the next push sees `ExternalDeleted` from incremental sync (Advanced) or a `410` on update, records it, and leaves it deleted unless the booking changes again.

### Advanced — adds

- Google push channels and Graph subscriptions expire (days, not months): renew them from a scheduled job before `Expiration`; verify `X-Goog-Channel-Token` / `clientState` on every notification, then fetch changes with the stored sync token; a `410 Gone` sync token triggers a full resync of the window.
- Two-way edits (staff moves the event in Google → booking moves) only with the owner's approval and through the same availability and double-booking checks as the app.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Google created the event but our request timed out; the job retries | The retry uses the same event id: Google answers `409` on insert, the job switches to update and succeeds; one event exists |
| Booking moved twice within a second | The `stately` queue keeps one push active and one queued per booking; the queued one reads the current booking after the first finishes; the calendar shows the final time, never an older one |
| Booking at 00:30 on the night Cairo changes clock | Sent as an instant with `timeZone: "Africa/Cairo"`; the calendar shows the correct local time |
| Staff member revokes our access in their Google account | Next call → `invalid_grant`; connection `Disconnected`; no retry storm; one reconnect notification |
| Staff deletes the synced event in Outlook | Recorded as externally deleted; the booking stays; not recreated unless the booking changes |
| Notification webhook with an unknown channel id or wrong token | `200` and ignored, logged without headers; no fetch, no data change |
| Staff A's connection id passed to a busy-times request by user B | `404`; connections are loaded by tenant and owner (or a permission) only |
| All-day "Vacation" event in the staff's Google calendar | Blocks the whole local day in the availability view; its title is not stored |
| Provider returns `429 rateLimitExceeded` | Job retries with jittered backoff; other connections keep syncing |
| Data at 100×: 5,000 staff calendars, availability page for a branch of 40 | One free/busy request for up to 50 calendars, cached 5 minutes; no per-staff call per slot |
| Data at 100×: a bulk reschedule of 2,000 bookings | 2,000 jobs throttled per connection (e.g. 5 at a time) and below the provider's per-user quota; the request returns at once |
| Twice / parallel: two workers pick jobs for the same booking | The `stately` singleton key lets only one run; a duplicate delivery upserts the same event id and the `SyncedVersion` guard records it once; one event, never an older version written last |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const GoogleEventId = (BookingId: string) => `bk${BookingId.replaceAll("-", "")}`

export async function PushBookingToGoogle(Job: { TenantId: string; BookingId: string; ConnectionId: string }) {
  const Booking = await LoadBookingForSync(Job.TenantId, Job.BookingId)
  const Conn = await LoadConnection(Job.TenantId, Job.ConnectionId)
  if (!Booking || !Conn || Conn.Status !== "Active") return
  const ThisSync = and(eq(CalendarSyncs.TenantId, Job.TenantId), eq(CalendarSyncs.ConnectionId, Conn.Id), eq(CalendarSyncs.BookingId, Booking.Id))
  const [Sync] = await db.select({ SyncedVersion: CalendarSyncs.SyncedVersion }).from(CalendarSyncs).where(ThisSync)
  if (!Sync || Sync.SyncedVersion >= Booking.Version) return
  const Token = await GetAccessToken(Conn)
  if (!Token) return MarkDisconnected(Job.TenantId, Conn.Id)
  const Base = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(Conn.CalendarId)}/events`
  const EventId = GoogleEventId(Booking.Id)
  const Headers = { Authorization: `Bearer ${Token}`, "Content-Type": "application/json" }
  if (Booking.Status === "Cancelled") {
    const Res = await fetch(`${Base}/${EventId}`, { method: "DELETE", headers: Headers, signal: AbortSignal.timeout(10_000) })
    if (!Res.ok && Res.status !== 404 && Res.status !== 410) throw new ProviderError(Res.status)
  } else {
    const Body = JSON.stringify({
      id: EventId, status: "confirmed", summary: Booking.Title,
      start: { dateTime: Booking.StartsAt.toISOString(), timeZone: Conn.TimeZone },
      end: { dateTime: Booking.EndsAt.toISOString(), timeZone: Conn.TimeZone },
    })
    let Res = await fetch(Base, { method: "POST", headers: Headers, body: Body, signal: AbortSignal.timeout(10_000) })
    if (Res.status === 409) Res = await fetch(`${Base}/${EventId}`, { method: "PUT", headers: Headers, body: Body, signal: AbortSignal.timeout(10_000) })
    if (!Res.ok) throw new ProviderError(Res.status)
  }
  await db.update(CalendarSyncs).set({ SyncedVersion: Booking.Version, ExternalEventId: EventId, LastError: null })
    .where(and(ThisSync, lt(CalendarSyncs.SyncedVersion, Booking.Version)))
}
```

`ProviderError` lets the job runner retry `429`/`5xx` with backoff and stops on `4xx` other than those handled. `GetAccessToken` refreshes and returns `null` on `invalid_grant`. The token never appears in errors; `ProviderError` carries only the status.

Other stacks: Microsoft Graph `POST /me/events` with `transactionId`, then `PATCH /me/events/{id}` for updates; Nylas or Cronofy wrap both providers behind one API with the same idempotency needs.

## Verify

- [ ] `[M]` Killing the job after the provider call and rerunning it leaves one event in the test calendar.
- [ ] `[M]` No refresh or access token appears in logs, error responses or the database in plain text.
- [ ] `[S]` Revoking access in the provider marks the connection `Disconnected` after one failed job.
- [ ] `[S]` A Google busy block removes the matching slot from availability within 5 minutes.
- [ ] `[A]` A channel close to expiry is renewed by the job; a forged notification changes nothing.

## Pitfalls

- **Random event ids or no `transactionId`** → duplicates on every timeout → deterministic ids.
- **Calling Google inside the booking transaction** → slow locks and rollbacks that leave orphan events → outbox plus job.
- **Fixed `+02:00` offsets** → every event one hour off during Cairo summer time → instant plus IANA zone.
- **Retrying `invalid_grant` forever** → quota burn and log noise → mark disconnected and ask to reconnect.

## Related

`domains/booking/availability.md` · `domains/booking/double-booking.md` · `backend/auth/oauth.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/background-jobs.md` · `backend/data/time-zones.md` · `security/secrets.md`
