# Booking reminders and confirmations

- **Situation:** "فكر العميل قبل الميعاد بيوم", WhatsApp "ابعت 1 للتاكيد", auto-release of unconfirmed bookings, a reminder sent after the booking was cancelled, reminders at 3 a.m., a reschedule that kept the old reminder time.
- **Skip when:** the channel mechanics (templates, retries, preferences, provider webhooks) are all that is asked: `domains/messaging/notifications.md`, `domains/messaging/whatsapp.md`, `domains/messaging/sms.md`. This file adds booking timing and the confirmation state.
- **Decision:** a reminder is claimed by a periodic job as a row keyed by `(BookingId, Kind, ForStartsAt)` when its instant arrives, and sent only if the booking is still `Confirmed` and still starts at `ForStartsAt`; a reschedule therefore re-keys reminders by itself and a cancellation needs no clean-up. Confirmation is its own column, answered by a token link (state changes only on `POST`) or by a reply matched to exactly one open request. Offsets, quiet hours, the unconfirmed rule and codes are the owner's or the project's when stated (a project that already enqueues delayed jobs per booking keeps them, with the same re-check at send time); claim-once sending, the tenant filter and token handling stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One reminder per booking, one channel |
| Standard | Several reminders, confirmation by link or reply, quiet hours, unconfirmed policy |
| Advanced | Timing tuned by no-show history, voice calls, per-branch policies |

## Rules

### Minimum — always, never cut

- `BookingReminders (TenantId, BookingId, Kind, ForStartsAt, Status, SentAt)` unique `(TenantId, BookingId, Kind, ForStartsAt)`; the job claims with `INSERT … ON CONFLICT DO NOTHING RETURNING` and sends only what it inserted.
- At claim time the job re-reads the booking in the same statement: `Status = 'Confirmed'` and `StartsAt = ForStartsAt`; otherwise nothing is claimed.
- The scan looks only forward: reminder instants between `now − 10 minutes` and `now`; a deploy or an outage never sends a burst of stale reminders, and a booking made after its reminder instant does not get that reminder.
- Message times are rendered in the tenant zone (default Africa/Cairo) from the UTC `StartsAt`, with the zone's current rules (`backend/data/time-zones.md`).
- Sending goes through the notification outbox (`domains/messaging/notifications.md`); a failed send never changes the booking.
- No phone number, name or service detail beyond what the template needs; links carry a token, never a booking id.

### Standard — adds

- Offsets per tenant or service, for example 24 hours and 2 hours before. "The day before at 18:00 local" is computed per date in the zone, never as `StartsAt − 24h`.
- Quiet hours (default 22:00–09:00 local): the regular scan skips instants inside them; the run at the last allowed minute (21:59 local) also claims every reminder whose instant falls in the coming quiet period, so it goes out early, never later than the booking.
- `ConfirmationStatus` (`Pending`, `Confirmed`, `Declined`) is separate from the booking status. A confirm link uses a 32-byte random token stored hashed, valid until `StartsAt`; `GET` shows a page with buttons, `POST` changes state, because WhatsApp and email link previews fetch `GET`.
- Inbound replies ("1", "نعم", "تمام", "اكد") match the sender's open confirmation requests in the tenant; exactly one → confirm it; several → reply with a choice list and confirm none; zero → hand to the inbox.
- Decline runs the cancellation flow with the policy evaluated at the reply time (`domains/booking/cancellations.md`).
- Unconfirmed at `ConfirmBy` (default 3 hours before start): the owner's rule, either a call task for staff or release (cancel with reason `Unconfirmed`, no fee) followed by a `SlotFreed` for the waitlist (`domains/booking/waitlists.md`).
- Message language and digit style follow the customer's preference.

### Advanced — adds

- Customers with past no-shows get an extra reminder or must confirm; the rule reads stored history, not a guess.
- Voice call reminders go through the same claim row with `Kind = 'Call'`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Booking made 3 hours before start, 24-hour reminder configured | No 24-hour reminder (its instant is past); the 2-hour one is sent |
| Rescheduled from Tuesday 10:00 to Wednesday 10:00 | Tuesday's keys no longer match `StartsAt`; Wednesday's reminders are claimed at their own instants |
| Cancelled five minutes before the reminder instant | The claim re-reads the status and inserts nothing |
| Reminder instant 02:00 Cairo with quiet hours 22:00–09:00 | Moved to 21:59 the evening before |
| Booking on the night Egypt's DST starts | "24 hours before" is instant arithmetic; "the day before at 18:00" is built from that local date in the zone |
| Link preview bot opens the confirm URL | `GET` renders the page only; the booking stays `Pending` |
| Customer replies "1" with two upcoming bookings | A choice list is sent; neither is confirmed |
| Attacker guesses or alters a confirm token, or uses an expired one | Unknown hash → `404 CONFIRMATION_NOT_FOUND` (tokens are 256-bit, rate-limited per IP); past `StartsAt` → `410 CONFIRMATION_EXPIRED` |
| WhatsApp provider down | The outbox retries; the reminder row stays claimed, so recovery never sends it twice |
| Data at 100×: 200k bookings tomorrow | The scan uses index `(TenantId, Status, StartsAt)` over a 10-minute window, skips already-claimed rows by the unique key, claims 500 per statement and repeats until a batch is short; enqueues only, no sending in the transaction |
| Twice / parallel: two job instances run the same minute | The unique key lets one claim each reminder; the other inserts nothing |
| Bookings created before reminders existed | The forward-only window ignores them unless their instant is still ahead |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimDueReminders(TenantId: string, Kind: string, OffsetMs: number, Now: Date, Limit = 500) {
  const From = new Date(Now.getTime() + OffsetMs - 10 * 60_000)
  const To = new Date(Now.getTime() + OffsetMs)
  return db.transaction(async (Tx) => {
    const Claimed = await Tx.execute<{ BookingId: string; TenantId: string }>(sql`
      INSERT INTO "BookingReminders" ("TenantId", "BookingId", "Kind", "ForStartsAt", "Status")
      SELECT B."TenantId", B."Id", ${Kind}, B."StartsAt", 'Claimed'
      FROM "Bookings" B
      WHERE B."TenantId" = ${TenantId} AND B."Status" = 'Confirmed' AND B."StartsAt" > ${From.toISOString()}::timestamptz AND B."StartsAt" <= ${To.toISOString()}::timestamptz AND B."CreatedAt" <= B."StartsAt" - ${`${OffsetMs} milliseconds`}::interval
        AND NOT EXISTS (SELECT 1 FROM "BookingReminders" R WHERE R."TenantId" = B."TenantId" AND R."BookingId" = B."Id" AND R."Kind" = ${Kind} AND R."ForStartsAt" = B."StartsAt")
      ORDER BY B."StartsAt" LIMIT ${Limit}
      ON CONFLICT ("TenantId", "BookingId", "Kind", "ForStartsAt") DO NOTHING
      RETURNING "BookingId", "TenantId"`)
    await EnqueueMany(Tx, TenantId, Claimed.map((R) => ({ Name: "BookingReminder", Data: { BookingId: R.BookingId, Reminder: Kind } })))
    return Claimed.length
  })
}

export async function ConfirmByToken(Token: string, Now: Date) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(Token)) throw new AppError("CONFIRMATION_NOT_FOUND", 404)
  const Hash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  const [Row] = await db.update(Bookings).set({ ConfirmationStatus: "Confirmed", ConfirmedAt: Now })
    .where(and(eq(Bookings.ConfirmTokenHash, Hash), eq(Bookings.Status, "Confirmed"), eq(Bookings.ConfirmationStatus, "Pending"), gt(Bookings.StartsAt, Now)))
    .returning({ Id: Bookings.Id })
  if (Row) return Row
  const [Known] = await db.select({ StartsAt: Bookings.StartsAt }).from(Bookings).where(eq(Bookings.ConfirmTokenHash, Hash))
  if (!Known) throw new AppError("CONFIRMATION_NOT_FOUND", 404)
  if (Known.StartsAt <= Now) throw new AppError("CONFIRMATION_EXPIRED", 410)
  return null
}
```

The claim and the outbox rows commit together (`EnqueueMany` of `backend/reliability/background-jobs.md`); the channel job reads the booking again before rendering. The `NOT EXISTS` skips reminders already claimed, so the `LIMIT` never fills with old claims and starves later bookings; the job repeats the call while it returns `Limit`. `ConfirmByToken` is the `POST` handler; `ConfirmTokenHash` has a unique index, so the token itself identifies the tenant. The job runs once a minute per tenant and reminder kind with that tenant's offset; the quiet-hours run calls the same query with the quiet period as its window.

## Verify

- [ ] `[M]` Two parallel runs of the claim job send each reminder once.
- [ ] `[M]` A cancelled or rescheduled booking gets no reminder for its old time.
- [ ] `[M]` Restarting the job after a 2-hour outage sends no reminders older than 10 minutes.
- [ ] `[S]` A `GET` on the confirm link leaves the booking `Pending`; the `POST` confirms it once.
- [ ] `[S]` A reply "1" from a customer with two open requests confirms neither.
- [ ] `[A]` A customer with two past no-shows receives the extra reminder.

## Pitfalls

- **Scheduling a delayed job at booking time and never re-checking** → reminders for cancelled or moved bookings → re-read status and `StartsAt` at send.
- **Confirming on `GET`** → link previews confirm everyone → `POST` only.
- **Scanning everything due before now** → a backlog flood after downtime → forward-only window.

## Related

`domains/booking/cancellations.md` · `domains/booking/waitlists.md` · `domains/messaging/notifications.md` · `domains/messaging/whatsapp.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/time-zones.md`
