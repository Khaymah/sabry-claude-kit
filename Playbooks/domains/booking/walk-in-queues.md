# Walk-in queues (virtual طابور)

- **Situation:** clinics, barbers, government-style service counters, car service and restaurants without reservations: the customer takes a number at the door (kiosk or QR), or joins from home by WhatsApp or a link, "قدامك 4", "ابعتلي لما دوري يقرب", the call screen, a customer who does not come when called, restaurant parties of different sizes waiting for tables, the iftar rush at maghrib.
- **Skip when:** customers always book a time (`domains/booking/availability.md`); a waitlist for a fully booked future slot (`domains/booking/waitlists.md`); restaurant walk-ins seated at once are reservations with `Source = 'WalkIn'` (`domains/restaurants/table-reservations.md`).
- **Decision:** a queue is per location and business date; joining is one atomic statement on a `QueueDays` row that both enforces the maximum waiting count and issues the next ticket number, plus an entry with a partial unique index of one active entry per phone; "call next" claims the earliest fitting `Waiting` entry with `FOR UPDATE SKIP LOCKED`, so two counters never call the same person; remote joins prove the phone (WhatsApp sender or OTP) and every channel is rate-limited. Limits, fairness rules, recall windows and codes are the owner's or the project's when stated; the atomic join, claim-once calling, the tenant and location filter and phone proof for remote joins are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Staff add walk-ins on the POS or a tablet; one counter calls in order |
| Standard | Kiosk or QR at the door, WhatsApp or link join from outside, several counters, call screen, notifications, recall and no-show |
| Advanced | Party-size matching for tables, several services with their own counters, wait estimates, opening hours for remote joining |

## Rules

### Minimum — always, never cut

- `QueueDays (TenantId, LocationId, BusinessDate, LastTicketNo, Waiting, MaxWaiting, IsOpen)` unique `(TenantId, LocationId, BusinessDate)`; `QueueEntries (TenantId, LocationId, BusinessDate, TicketNo, PhoneE164, DisplayName, PartySize, ServiceId, Channel, Status, CalledAt, CallCount)` with statuses `Waiting`, `Called`, `Serving`, `Done`, `Skipped`, `Left`.
- Join = `UPDATE "QueueDays" SET "LastTicketNo" = "LastTicketNo" + 1, "Waiting" = "Waiting" + 1 WHERE … AND "IsOpen" AND "Waiting" < "MaxWaiting" RETURNING "LastTicketNo"` then insert the entry in the same transaction; no row → `409 QUEUE_FULL` (or `409 QUEUE_CLOSED` after re-reading the day row). Never count waiting rows and then insert.
- One active entry per phone per location: unique `(TenantId, LocationId, PhoneE164) WHERE "Status" IN ('Waiting','Called')`; a second join returns the existing ticket.
- Ticket numbers are display numbers, not documents: they come from the `QueueDays` row (which also enforces `MaxWaiting` in the same statement), not from `DocumentCounters` (`backend/data/ids-and-numbers.md`).
- Every status change that leaves `Waiting`/`Called` decrements `Waiting` in the same transaction, guarded by the entry's current status.
- `BusinessDate` is the location's local date (or the open shift's date for a restaurant open past midnight), never the UTC date.
- Input bounds: name 1–40 characters plain text, party size 1–20, phone normalised by `NormalizePhone`; every staff action filters `TenantId` and the user's allowed locations (other ids → `404`).

### Standard — adds

- Remote joins prove the phone: a WhatsApp message to the business number (the sender id is the phone, `domains/messaging/whatsapp.md`) or a link with OTP (`backend/auth/otp.md`); the kiosk and staff joins need no proof. Remote joining is limited per phone and IP and can be closed separately (`RemoteJoinOpen`) when the room is full.
- Call next: claim `ORDER BY "TicketNo"` with `FOR UPDATE SKIP LOCKED LIMIT 1` among `Waiting` entries the counter can serve, set `Called`, `CalledAt`, `CallCount + 1`; notification and call-screen event go through the outbox (`backend/api/realtime-sse.md`).
- Recall: a `Called` entry not checked in within the recall window (default 5 minutes) becomes `Skipped`; by the owner's rule it may re-enter once behind the next 3 tickets, never at the head.
- Notify "you are 3rd" from the outbox when the position crosses the owner's threshold, once per entry (dedupe key per entry and threshold).
- Position = count of `Waiting` entries with a lower `TicketNo` for the same service, read on index `(LocationId, BusinessDate, Status, TicketNo)`; the estimate is a range from the location's recent service times, never a promise.
- Public screens and links show ticket numbers and masked names ("Ah***"); phones never leave the staff API.
- A daily job closes yesterday's open entries as `Left` and resets nothing else: each date has its own `QueueDays` row.

### Advanced — adds

- Restaurant tables: when a table of N covers frees, call the earliest party with `MinCovers <= PartySize <= N`; a party passed over more than 3 times is called next regardless, so large parties do not starve.
- Several services: each counter lists the services it serves; claims filter on those service ids.
- Ramadan: remote joining opens at a set time before maghrib per date (dated row), so the queue is not filled at noon.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two people join at the same moment with one place left | The guarded `QueueDays` update lets one through; the other gets `409 QUEUE_FULL` |
| Same phone joins by WhatsApp, then at the kiosk | The partial unique index returns the existing ticket; no second entry |
| Two counters press "call next" together | `SKIP LOCKED` gives each a different entry; nobody is called twice |
| Called customer arrives after 8 minutes, recall 5 | Entry is `Skipped`; staff may re-queue them behind the next 3 by the owner's rule |
| Restaurant open until 02:00, join at 00:30 | Business date from the open shift; the same `QueueDays` row as 22:00 |
| Script joins 500 times from random numbers via the web link | OTP budget per IP and global per location (`security/sms-pumping-otp-fraud.md`), `MaxWaiting` and remote closing stop it; kiosk joins unaffected |
| Name `<b>VIP</b>` on the call screen | Rendered as text, masked, never as HTML (`security/xss-user-content.md`) |
| Staff of branch A calls an entry id from branch B | `404`; claims filter the counter's location |
| Party of 7 waiting, freed tables are 2- and 4-seaters for an hour | Passed over at most 3 times, then called first for the next fitting combo |
| Data at 100×: 300 branches, 2,000 joins an evening each at iftar | One counter row per location-day takes the join (one short row lock); position reads use the covering index; screens get SSE events, never polling the table |
| Twice / parallel: customer taps "leave queue" twice | Guarded `UPDATE … WHERE "Status" IN ('Waiting','Called')`: one decrement of `Waiting`; the second returns the current state |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function JoinQueue(TenantId: string, LocationId: string, BusinessDate: string, Who: { PhoneE164: string; DisplayName: string; PartySize: number; ServiceId: string; Channel: string }) {
  return db.transaction(async (Tx) => {
    const [Existing] = await Tx.select().from(QueueEntries)
      .where(and(eq(QueueEntries.TenantId, TenantId), eq(QueueEntries.LocationId, LocationId), eq(QueueEntries.PhoneE164, Who.PhoneE164), inArray(QueueEntries.Status, ["Waiting", "Called"])))
    if (Existing) return Existing
    const [Day] = await Tx.update(QueueDays)
      .set({ LastTicketNo: sql`${QueueDays.LastTicketNo} + 1`, Waiting: sql`${QueueDays.Waiting} + 1` })
      .where(and(eq(QueueDays.TenantId, TenantId), eq(QueueDays.LocationId, LocationId), eq(QueueDays.BusinessDate, BusinessDate), eq(QueueDays.IsOpen, true), lt(QueueDays.Waiting, QueueDays.MaxWaiting)))
      .returning({ TicketNo: QueueDays.LastTicketNo })
    if (!Day) throw new AppError("QUEUE_FULL", 409)
    const [Entry] = await Tx.insert(QueueEntries).values({ TenantId, LocationId, BusinessDate, TicketNo: Day.TicketNo, Status: "Waiting", CallCount: 0, ...Who }).returning()
    await Enqueue(Tx, TenantId, "Queue.Joined", { EntryId: Entry.Id })
    return Entry
  })
}

export async function CallNext(TenantId: string, LocationId: string, BusinessDate: string, ServiceIds: string[], Now: Date) {
  const Rows = await db.execute<{ Id: string; TicketNo: number }>(sql`
    UPDATE "QueueEntries" SET "Status" = 'Called', "CalledAt" = ${Now.toISOString()}::timestamptz, "CallCount" = "CallCount" + 1
    WHERE "Id" = (
      SELECT "Id" FROM "QueueEntries"
      WHERE "TenantId" = ${TenantId} AND "LocationId" = ${LocationId} AND "BusinessDate" = ${BusinessDate}
        AND "Status" = 'Waiting' AND ${inArray(QueueEntries.ServiceId, ServiceIds)}
      ORDER BY "TicketNo" LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING "Id", "TicketNo"`)
  return Rows[0] ?? null
}
```

A concurrent first join for the same phone hits the partial unique index; the handler reads `23505` from `err.cause.code` (drizzle 0.44+ wraps driver errors), logs only that code, and returns the existing ticket (the `QueueDays` increment rolls back with it). `Called` still counts as waiting for `MaxWaiting`; moving to `Serving`, `Skipped`, `Left` or `Done` decrements `Waiting` in the same guarded transaction. The `QueueDays` row for a date is created ahead by the daily job or on first join with `ON CONFLICT DO NOTHING`.

## Verify

- [ ] `[M]` 50 parallel joins with `MaxWaiting = 20` create exactly 20 entries with tickets 1–20 and no gaps.
- [ ] `[M]` Two parallel "call next" on one counter set never return the same entry.
- [ ] `[S]` A remote join without WhatsApp or OTP proof is refused; the kiosk join is not.
- [ ] `[S]` A skipped entry re-enters behind the next 3, never at the head.
- [ ] `[A]` A party of 7 is not passed over more than 3 times.

## Pitfalls

- **`MAX(TicketNo) + 1`** → two people with ticket 17 → counter row with `RETURNING`.
- **Counting waiting entries before inserting** → the queue exceeds its limit at peak → guarded counter.
- **Calling by `ORDER BY … LIMIT 1` without `SKIP LOCKED`** → two counters call the same person → claim with skip locked.
- **Public queue page showing phones** → harvested numbers → masked names and ticket numbers only.

## Related

`domains/booking/waitlists.md` · `domains/restaurants/table-reservations.md` · `domains/messaging/whatsapp.md` · `backend/auth/otp.md` · `backend/data/queue-tables-skip-locked.md` · `backend/api/realtime-sse.md` · `security/sms-pumping-otp-fraud.md`
