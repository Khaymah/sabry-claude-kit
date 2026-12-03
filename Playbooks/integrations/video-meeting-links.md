# Video meeting links (Zoom, Google Meet, Teams)

- **Situation:** online consultations, classes, interviews or sales calls booked in our app need a Zoom, Google Meet or Microsoft Teams link, "every booking should get its own meeting link", "two patients ended up in the same Zoom room", the link changed after rescheduling and the client has the old one, the meeting was created twice, a doctor's Zoom account can host only one meeting at a time, "who actually attended".
- **Skip when:** one fixed meeting room link per staff member is acceptable and nothing is private (store it on the staff profile), or a scheduling product (Calendly, Cal.com) creates the links. Putting the booking in the staff calendar: `domains/booking/calendar-sync.md`.
- **Decision:** each booking that needs a meeting gets one `MeetingLinks` row and its own meeting, created by a job after the booking commits through the provider adapter of the tenant's connection, with an idempotency guard per provider (Google: the calendar event's own `id` derived from the booking, read first and inserted only when absent; Zoom: no key, so an uncertain create is resolved by listing the host's meetings for our marker before retrying); a reschedule updates the same meeting, a cancellation deletes it, and join links are shown only to the booking's participants and never logged. Names and statuses are defaults when the project has none; one meeting per booking, participant-only access and no secrets in logs are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One provider, one company account: meeting per booking, idempotent create, update on reschedule, delete on cancel |
| Standard | Tenants connect their own accounts, host pool and overlap checks, waiting room and passcodes, provider webhooks |
| Advanced | Attendance from meeting events, recordings policy, several providers per tenant, telehealth privacy rules |

## Rules

### Minimum — always, never cut

- `MeetingLinks (Id, TenantId, BookingId, ConnectionId, Provider, HostId, ExternalMeetingId, JoinUrlEnc, Status, Version, SyncedVersion, LastError)` unique `(TenantId, BookingId)`; status `Pending → Created → Cancelled`, plus `Uncertain` after a create whose outcome is unknown.
- The provider call runs from a job after the booking transaction commits (`architecture/events-side-effects.md`); the booking is confirmed without waiting for the link, and the confirmation message is sent when the link exists (or a fallback text says the link follows).
- One meeting per booking, never the host's personal meeting room: a reused personal room lets the next client walk into the previous session.
- Join URLs (often carrying the passcode) are encrypted at rest and returned only to the booking's participants and staff with access; another tenant's or another client's booking is `404 BOOKING_NOT_FOUND`. They never appear in logs, analytics or error messages.
- Host links that start the meeting as host (Zoom's `start_url` carries a host token) are never stored long-term or sent to attendees; staff get a fresh one from the provider when they click "start".
- Times are sent as UTC instants plus the tenant's IANA zone where the provider takes one; never a fixed `+02:00` (`backend/data/time-zones.md`).
- Credentials are the connection's (`integrations/per-tenant-connections-credentials.md`): a Zoom Server-to-Server OAuth app or a user's OAuth grant, a Google OAuth grant with Calendar scope, a Microsoft Graph app or user grant.

### Standard — adds

- Google Meet: insert the calendar event with a client-chosen `id` (the `MeetingLinks.Id` uuid without hyphens: lowercase hex fits Google's base32hex rule of `a`–`v` and `0`–`9`, 5–1024 characters), and the job first `GET`s that id and inserts only when it is not found (a duplicate insert usually answers `409`, but Google's reference says collisions are not guaranteed to be detected); add `conferenceData.createRequest` with a `requestId` and `conferenceSolutionKey.type = "hangoutsMeet"`, and pass `conferenceDataVersion=1`; conference creation is asynchronous, so a `pending` status is re-read until `success` before the link is sent.
- Zoom: create the meeting for the chosen host user with our booking reference in a field we can read back (topic or agenda); on a timeout or `5xx`, mark `Uncertain`, list that host's upcoming meetings, adopt the one carrying our reference, and create only if none exists. An orphan found later (ours, but not linked) is deleted.
- Microsoft Teams: create through Microsoft Graph (an online meeting, or a calendar event marked as an online meeting) using the call shape in Graph's current docs, with the same uncertain-create handling where no idempotency key exists.
- Reschedule updates the same meeting (time, duration) so the link already sent stays valid; every booking change bumps `Version` and the job moves `SyncedVersion` up to it with a conditional update, like `domains/booking/calendar-sync.md`, so an older update never overwrites a newer one.
- Cancellation deletes the meeting at the provider from a job; a provider "not found" counts as done.
- Host pool: a host user can run a limited number of meetings at once (Zoom licences typically one; confirm the client's plan); bookings that overlap in time get different hosts, chosen with the atomic overlap check of `domains/booking/double-booking.md`, or the booking is refused with `409 NO_HOST_AVAILABLE`.
- Privacy settings per tenant: waiting room on, passcode on, join before host off; recording off unless the tenant enables it with participant consent (healthcare: `domains/healthcare/consent-forms.md`).
- Zoom webhooks (meeting started, ended, participant joined): verify `x-zm-signature` = `v0=` + hex HMAC-SHA256 of `v0:<x-zm-request-timestamp>:<raw body>` with the app's secret token, answer the `endpoint.url_validation` challenge with `plainToken` and its HMAC as `encryptedToken`, and reply within 3 seconds (record and enqueue, `security/incoming-webhook-verification.md`).
- Meeting creation limits per host per day exist at the providers; spread creation across the host pool and throttle per connection (`integrations/provider-quotas.md`).

### Advanced — adds

- Attendance: participant join and leave events stored per booking (`MeetingAttendance`), matched to participants by the email they joined with or a per-participant registration link; used for no-show fees only under the tenant's stated rule.
- Recordings stored privately with a retention period, or left at the provider and deleted on schedule; never public links.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Booking cancelled before the create job runs | Job reads the booking, sees `Cancelled`, creates nothing |
| Zoom create times out; the meeting was in fact created | Row `Uncertain`; the retry lists the host's meetings, finds our reference, adopts it; no second meeting |
| Google returns conference status `pending` | Link not sent yet; the job re-reads after a short delay until `success`, or alerts after 5 minutes |
| Booking moved from 10:00 to 15:00 | Same meeting updated; the link already in the client's message still works |
| Two overlapping consultations assigned to one Zoom host | Atomic overlap check assigns another host or answers `409 NO_HOST_AVAILABLE` |
| Client of tenant B requests the join link of tenant A's booking id | `404 BOOKING_NOT_FOUND`; nothing about the meeting leaks |
| Forged Zoom webhook or one replayed an hour later | Signature or timestamp check fails → `401`; no attendance written |
| Tenant's Zoom authorization revoked | Create fails with an auth error → connection `NeedsAttention`, bookings show "link pending", tenant admin notified once |
| Data at 100×: 5,000 online sessions a day across 200 tenants | Creation jobs spread per connection and host, bounded concurrency, index on `MeetingLinks (Status, ConnectionId)`; join links served from our table, not fetched per page view |
| Twice / parallel: the booking-confirmed event delivered twice | Unique `(TenantId, BookingId)` and the job's conditional `WHERE "Status" = 'Pending'`: one meeting |

## Example — Standard, Bun + Drizzle

```ts
export async function EnsureMeeting(TenantId: string, BookingId: string, Port: TMeetingPort) {
  const [Row] = await db.update(MeetingLinks).set({ Status: "Creating" })
    .where(and(eq(MeetingLinks.TenantId, TenantId), eq(MeetingLinks.BookingId, BookingId), inArray(MeetingLinks.Status, ["Pending", "Uncertain"])))
    .returning()
  if (!Row) return
  const Booking = await LoadBooking(TenantId, BookingId)
  if (Booking.Status === "Cancelled") {
    await SetMeetingStatus(TenantId, Row.Id, "Cancelled")
    return
  }
  const Marker = `ref:${Row.Id}`
  try {
    const Existing = Row.ExternalMeetingId ? null : await Port.FindByMarker(Row.HostId, Marker, Booking.StartsAt)
    const Meeting = Existing ?? await Port.Create({ HostId: Row.HostId, Marker, StartsAt: Booking.StartsAt, Minutes: Booking.Minutes, Zone: Booking.Zone, RequestId: `${BookingId}:${Row.Version}` })
    const JoinUrlEnc = await EncryptField(TenantId, "MeetingLinks.JoinUrlEnc", Row.Id, Meeting.JoinUrl)
    await db.update(MeetingLinks).set({ Status: "Created", ExternalMeetingId: Meeting.Id, JoinUrlEnc, SyncedVersion: Row.Version })
      .where(and(eq(MeetingLinks.Id, Row.Id), eq(MeetingLinks.TenantId, TenantId)))
  } catch (Err) {
    await SetMeetingStatus(TenantId, Row.Id, IsUncertain(Err) ? "Uncertain" : "Pending")
    throw Err
  }
}
```

`TMeetingPort` has one adapter per provider: for Google, `FindByMarker` gets the event whose `id` is `Row.Id` without hyphens and `Create` inserts with that `id`; for Zoom, `FindByMarker` lists the host's upcoming meetings and matches the marker in the agenda. A row left in `Creating` by a crash is reset to `Uncertain` by a sweeper after 5 minutes. The job is retried by the queue with backoff; auth errors are mapped to `NeedsAttention` on the connection instead.

Other stacks: Zoom, Google and Microsoft publish SDKs for each language; the row, marker and uncertain-create handling stay ours.

## Verify

- [ ] `[M]` Two deliveries of the booking-confirmed event create one meeting.
- [ ] `[M]` Rescheduling keeps the same join link.
- [ ] `[S]` A stubbed Zoom timeout followed by a retry adopts the existing meeting instead of creating another.
- [ ] `[S]` Overlapping bookings never share a host whose plan allows one meeting at a time.
- [ ] `[A]` Attendance events for a session appear on the booking within a minute.

## Pitfalls

- **Personal meeting room for every booking** → strangers join each other's sessions → one meeting per booking.
- **Creating a new meeting on reschedule** → the client's link stops working → update in place.
- **Sending `start_url` to attendees** → anyone becomes the host → fresh host link to staff only.
- **Creating the meeting inside the booking transaction** → a slow provider blocks bookings → after commit, from a job.

## Related

`domains/booking/calendar-sync.md` · `domains/booking/double-booking.md` · `domains/booking/reminders-confirmations.md` · `domains/healthcare/clinic-appointments.md` · `integrations/google-workspace-apis.md` · `integrations/per-tenant-connections-credentials.md`
