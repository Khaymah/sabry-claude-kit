# Branch queue tickets

- **Situation:** a service hall (a government service centre, post office, bank branch, utility office, traffic unit, telecom shop) issues numbered tickets from a kiosk or an app (رقم الدور / تذكرة الانتظار), counters call the next number on a screen, priority for the elderly, people with disabilities and pregnant women, a customer misses their call, transfer to another service, "two people got number A-042", "the numbers didn't reset this morning", tickets issued after the hall can no longer serve them today.
- **Skip when:** an emergency room ordered by urgency (`domains/healthcare/patient-queue-triage.md`) or a clinic's doctor queue (`domains/healthcare/clinic-appointments.md`). Kiosk device enrolment and lock-down: `mobile/kiosk-tablets.md`.
- **Decision:** a ticket number comes from an atomic counter keyed by tenant, branch, service and Cairo service day (`NextNumber` on `DocumentCounters`), with a unique `(TenantId, BranchId, ServiceId, ServiceDay, Number)` as the backstop, so numbers never repeat and restart each day without a reset job; a counter takes the next ticket with one `UPDATE … WHERE "Id" = (SELECT … FOR UPDATE SKIP LOCKED)` in an order that interleaves priority tickets by a stated ratio; issuing stops when the expected wait passes closing time, and screens and messages show ticket numbers only. Ratios, limits and codes are defaults when the project has none; the authority's rules win; the atomic number, the atomic claim and the tenant and branch filters are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One branch, one service, kiosk tickets, counters call next |
| Standard | Several services and counters, priority rules, no-show and recall, transfers, closing cut-off, display screens, SMS |
| Advanced | Many branches, remote tickets from an app with arrival check-in, appointments mixed with walk-ins, wait-time statistics |

## Rules

### Minimum — always, never cut

- `QueueTickets(Id, TenantId, BranchId, ServiceId, ServiceDay date, Number, Display, Priority: Normal | Priority, Source: Kiosk | App | Appointment | Staff, Status: Waiting | Called | Serving | Done | NoShow | Transferred | Cancelled, IssuedAt, OriginalIssuedAt null, CalledAt, CounterId, CalledCount, ServedBy, ClientRequestId, TransferredFromId null)` with partial unique `(TenantId, BranchId, ServiceId, ServiceDay, Number) WHERE "TransferredFromId" IS NULL` and unique `(TenantId, ClientRequestId)`.
- The number is `NextNumber(Tx, TenantId, "Queue:<BranchId>:<ServiceCode>:<ServiceDay>", Year)`, taken as the last statement before the insert; `ServiceDay` is the Africa/Cairo date of `IssuedAt`, so midnight starts a new series with no job; never `MAX("Number") + 1`.
- Calling next is one atomic statement with `FOR UPDATE SKIP LOCKED` over the counter's services; nothing waiting → `409 QUEUE_EMPTY`. Status moves are guarded updates on the current status → else `409 TICKET_STATE`.
- Kiosk and counter devices act for one branch; the branch comes from the device or staff session, never from the request body; a ticket, counter or service of another branch or tenant → `404`.
- Display screens and announcements show `Display` (`A-042`) and the counter number only, through `backend/api/realtime-sse.md` events `{ Type, EntityId, Version }`; no names or national IDs on public screens.

### Standard — adds

- Priority ratio per service (default: at most 2 priority tickets in a row while normal tickets wait); the counter row keeps `ConsecutivePriority` and the claim prefers the other class once the limit is reached. Who qualifies is the authority's rule, applied by the kiosk attendant or a staff button with the reason recorded.
- Closing cut-off: a ticket is refused with `409 QUEUE_CLOSED_FOR_TODAY` when waiting tickets × average service time ÷ open counters would pass the branch's closing time, or the service's daily cap is reached.
- Recall: a called ticket can be recalled at most twice (`CalledCount`); after the grace (default 3 minutes) the counter marks `NoShow`. A no-show who returns is re-queued at the end with a new `IssuedAt` if the service allows, keeping the same number.
- Transfer to another service keeps the number and `Display`, sets `Transferred` on the old row and inserts a waiting row in the target service with `TransferredFromId` and `OriginalIssuedAt`, ordered by it so the customer does not start over; the partial unique index skips transferred rows, so `A-042` never collides with the target's own `B-042`.
- SMS "your turn is near" when 3 tickets remain ahead, once per ticket, through the Outbox (`DedupeKey = QueueNear:<TicketId>`); phones only when given, normalised with `NormalizePhone`.
- Statistics (wait = `CalledAt − IssuedAt`, service = `Done − Serving`) per service and Cairo day from stored timestamps.
- Counter cleanup: the per-day `DocumentCounters` rows (`Queue:%`, about 180k a year at 100 branches) are deleted by a daily job once their day is 2 or more days past, per tenant in batches of 5,000; the ticket rows keep their numbers and the unique index stays the guard.

### Advanced — adds

- Remote tickets from an app: one per phone (OTP-verified) per service per day (partial unique index), status `Remote` until the customer checks in at the branch (QR at the door or geofence), then `Waiting` in the order of check-in, not of booking.
- Appointments become `Priority`-class tickets at their slot time, capped per hour so walk-ins still move.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two kiosks issue a ticket for service A in the same millisecond | Counter row upsert serialises them: `A-042` and `A-043` |
| First ticket after midnight Cairo (22:00 UTC in winter, 21:00 UTC in summer time) | New `ServiceDay`, number 1; yesterday's waiting tickets are closed by staff or the end-of-day job as `Cancelled` |
| Two counters press "next" at the same second with 5 waiting | `SKIP LOCKED` gives each a different ticket |
| One ticket waiting, two counters press "next" | One gets it, the other `409 QUEUE_EMPTY` |
| 4 priority and 10 normal tickets waiting, ratio 2 | Calls go P, P, N, P, P, N, … while both kinds wait |
| Kiosk at 15:20, 60 waiting, 6 minutes each, 4 counters, closing 16:00 | Expected wait 90 minutes > 40: `409 QUEUE_CLOSED_FOR_TODAY`; the kiosk shows the next day's hours |
| Printer jams after the ticket was created | Same `ClientRequestId` re-print returns the same number; no second ticket |
| Script grabs 300 remote tickets with one phone, or with 300 numbers | Partial unique per phone, service and day → `409 TICKET_LIMIT`; OTP and rate limits stop number rotation → `429` |
| Counter of branch A calls next for branch B's queue | `404`; the claim filters the device's branch |
| Data at 100×: 300 branches, 4,000 tickets per large branch a day, 40 counters | Claim on partial index `(TenantId, BranchId, ServiceDay, ServiceId, Priority, IssuedAt) WHERE "Status" = 'Waiting'`; history partitioned by month; counter keys are per branch and service, so branches never contend |
| Twice / parallel: customer taps the kiosk button twice | Same `ClientRequestId` from the kiosk: one ticket, the second tap returns it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function IssueTicket(Tx: TTx, Dev: { TenantId: string; BranchId: string }, In: { ServiceId: string; Priority: "Normal" | "Priority"; ClientRequestId: string }, Now: Date) {
  const [Prior] = await Tx.select().from(QueueTickets).where(and(eq(QueueTickets.TenantId, Dev.TenantId), eq(QueueTickets.ClientRequestId, In.ClientRequestId)))
  if (Prior) return Prior
  const [Svc] = await Tx.select({ Code: QueueServices.Code, AvgServiceSeconds: QueueServices.AvgServiceSeconds, DailyCap: QueueServices.DailyCap }).from(QueueServices)
    .where(and(eq(QueueServices.TenantId, Dev.TenantId), eq(QueueServices.BranchId, Dev.BranchId), eq(QueueServices.Id, In.ServiceId), eq(QueueServices.Active, true)))
  if (!Svc) throw new AppError("SERVICE_NOT_FOUND", 404)
  const ServiceDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(Now)
  const [Load] = await Tx.execute<{ Waiting: number; Issued: number; Counters: number; SecondsToClose: number }>(sql`
    SELECT (SELECT count(*) FROM "QueueTickets" WHERE "TenantId" = ${Dev.TenantId} AND "BranchId" = ${Dev.BranchId} AND "ServiceId" = ${In.ServiceId} AND "ServiceDay" = ${ServiceDay} AND "Status" = 'Waiting')::int AS "Waiting",
           (SELECT count(*) FROM "QueueTickets" WHERE "TenantId" = ${Dev.TenantId} AND "BranchId" = ${Dev.BranchId} AND "ServiceId" = ${In.ServiceId} AND "ServiceDay" = ${ServiceDay})::int AS "Issued",
           (SELECT count(*) FROM "Counters" WHERE "TenantId" = ${Dev.TenantId} AND "BranchId" = ${Dev.BranchId} AND "IsOpen" AND ${In.ServiceId}::uuid = ANY("ServiceIds"))::int AS "Counters",
           (SELECT extract(epoch FROM ((${ServiceDay}::date + B."ClosesAt") AT TIME ZONE 'Africa/Cairo') - ${Now.toISOString()}::timestamptz)::int FROM "Branches" B WHERE B."TenantId" = ${Dev.TenantId} AND B."Id" = ${Dev.BranchId}) AS "SecondsToClose"`)
  if (Load.Issued >= Svc.DailyCap || Load.Counters === 0 || (Load.Waiting * Svc.AvgServiceSeconds) / Load.Counters > Load.SecondsToClose) throw new AppError("QUEUE_CLOSED_FOR_TODAY", 409)
  const Number_ = await NextNumber(Tx, Dev.TenantId, `Queue:${Dev.BranchId}:${Svc.Code}:${ServiceDay}`, Number(ServiceDay.slice(0, 4)))
  const [Ticket] = await Tx.insert(QueueTickets).values({ TenantId: Dev.TenantId, BranchId: Dev.BranchId, ServiceId: In.ServiceId, ServiceDay, Number: Number_, Display: `${Svc.Code}-${String(Number_).padStart(3, "0")}`, Priority: In.Priority, Source: "Kiosk", Status: "Waiting", IssuedAt: Now, ClientRequestId: In.ClientRequestId })
    .returning()
  return Ticket
}

export async function CallNext(Tx: TTx, Ctx: { TenantId: string; BranchId: string; CounterId: string; ServiceIds: string[]; ServiceDay: string; PreferNormal: boolean }) {
  const Rows = await Tx.execute<{ Id: string; Display: string; Priority: string }>(sql`
    UPDATE "QueueTickets" SET "Status" = 'Called', "CounterId" = ${Ctx.CounterId}, "CalledAt" = now(), "CalledCount" = "CalledCount" + 1
    WHERE "TenantId" = ${Ctx.TenantId} AND "Status" = 'Waiting' AND "Id" = (
      SELECT "Id" FROM "QueueTickets"
      WHERE "TenantId" = ${Ctx.TenantId} AND "BranchId" = ${Ctx.BranchId} AND "ServiceDay" = ${Ctx.ServiceDay} AND "Status" = 'Waiting' AND ${inArray(QueueTickets.ServiceId, Ctx.ServiceIds)}
      ORDER BY ("Priority" = 'Priority') = ${!Ctx.PreferNormal} DESC, COALESCE("OriginalIssuedAt", "IssuedAt"), "Id"
      LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING "Id", "Display", "Priority"`)
  if (!Rows[0]) throw new AppError("QUEUE_EMPTY", 409)
  await Tx.update(Counters).set({ ConsecutivePriority: Rows[0].Priority === "Priority" ? sql`${Counters.ConsecutivePriority} + 1` : 0 })
    .where(and(eq(Counters.TenantId, Ctx.TenantId), eq(Counters.Id, Ctx.CounterId)))
  return Rows[0]
}
```

The caller locks the counter row, sets `PreferNormal` when `ConsecutivePriority` reached the ratio, and publishes the SSE event after commit. `ServiceIds` comes from the counter row, never the request. `Now` goes into raw SQL as `toISOString()` with `::timestamptz` (the postgres driver throws on a JS `Date` there). The cut-off reads are estimates (two kiosks may both pass at the limit), which is acceptable; the number itself is exact. A concurrent duplicate `ClientRequestId` fails the insert on its unique key and the kiosk's retry returns the first ticket.

Other stacks: a per-day Postgres sequence is not safe here (sequences do not reset per key); keep the counter row.

## Verify

- [ ] `[M]` 100 parallel issues for one service produce numbers 1–100 with no gap or duplicate in the committed rows.
- [ ] `[M]` 20 parallel "next" calls over 10 waiting tickets: 10 distinct tickets, 10 `QUEUE_EMPTY`.
- [ ] `[M]` The first ticket after 00:00 Cairo is number 1 on both sides of a DST change.
- [ ] `[S]` With ratio 2, calls interleave P, P, N while both kinds wait.
- [ ] `[S]` The cut-off refuses tickets once the expected wait passes closing time.
- [ ] `[A]` One phone cannot hold two remote tickets for the same service and day.

## Pitfalls

- **`MAX("Number") + 1` per day** → duplicate numbers on two kiosks → counter row plus unique index.
- **Day boundary from the server's UTC date** → numbers reset at 02:00 or 03:00 Cairo → Cairo `ServiceDay`.
- **Priority always first** → normal tickets starve on busy days → a stated interleave ratio.
- **Names on the hall screen** → personal data shown in public → ticket numbers only.

## Related

`backend/data/ids-and-numbers.md` · `domains/healthcare/patient-queue-triage.md` · `domains/healthcare/clinic-appointments.md` · `backend/data/queue-tables-skip-locked.md` · `backend/api/realtime-sse.md` · `mobile/kiosk-tablets.md`
