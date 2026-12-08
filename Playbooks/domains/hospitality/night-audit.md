# Hotel night audit and business date

- **Situation:** night audit (الاوديت الليلي / قفل اليوم), "the hotel date did not change", posting room and tax every night, no-shows, guests who should have left, end-of-day reports (occupancy, ADR, RevPAR, revenue by department), audit crashed halfway, audit run twice, charges after midnight landing on the wrong day.
- **Skip when:** the PMS runs the audit and we only import its daily reports. Restaurant shift close without rooms: `domains/restaurants/cash-drawer-shifts.md`.
- **Decision:** the hotel's business date is `Properties.BusinessDate` and it changes only when night audit completes, never at midnight: an audit run is claimed by a unique `(TenantId, PropertyId, BusinessDate)` row with a lease, refuses to start while due-outs are unresolved, posts each in-house night's room charge and its tax lines with the `('Night', ReservationNightId)` source key in batches, resolves no-shows, snapshots the day's reports, then rolls the date with one conditional `UPDATE … WHERE "BusinessDate" = $closing`. Audit time window, no-show rules, report contents and codes the owner or project already uses win; idempotent postings, one roll per date and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One property, manager presses "close day" after midnight |
| Standard | No-show fees, tax lines, daily report snapshots, posting to the ledger |
| Advanced | Many properties on a schedule, 1,000-room resorts, automatic audit with alerts |

## Rules

### Minimum — always, never cut

- Every posting, cashier shift, POS check and report uses `Properties.BusinessDate`, read in the writing transaction under a share lock on the property row (`domains/hospitality/reservations-folio.md`). The server's calendar date is never a business date.
- `NightAudits (TenantId, PropertyId, BusinessDate, Status, Step, LeaseUntil, StartedBy, StartedAt, FinishedAt)` unique on `(TenantId, PropertyId, BusinessDate)`. Start = insert, or take over a `Running` row whose lease expired; otherwise `409 NIGHT_AUDIT_RUNNING`.
- Not before the property's audit time on the business date (default 22:00 local in the property zone, DST-aware through `Intl`, `backend/data/time-zones.md`) → `409 NIGHT_AUDIT_TOO_EARLY`. One audit closes exactly one date; a hotel two days behind runs it twice, never jumps.
- Pre-check: reservations `CheckedIn` with `Departure <= BusinessDate` (due-outs not checked out) block the audit → `409 NIGHT_AUDIT_BLOCKED { DueOuts }`; the desk extends or checks them out.
- Room posting uses the night's snapshot from `ReservationNights`, never today's rate, with `SourceType = 'Night'`, `SourceId = ReservationNights.Id` on the room line and its service/tax child lines; the unique source key makes a rerun post nothing twice.
- Roll: `UPDATE "Properties" SET "BusinessDate" = "BusinessDate" + 1 WHERE "TenantId" = $1 AND "Id" = $2 AND "BusinessDate" = $closing RETURNING` in the same transaction that marks the audit `Done`; no row → abort.
- Only users with the `NightAudit` permission start it (`backend/auth/rbac.md`); another tenant's or another property's id → `404 PROPERTY_NOT_FOUND`.

### Standard — adds

- No-shows: arrivals of the business date still `Confirmed` become `NoShow` (guaranteed: the no-show fee from `PolicySnapshot` is posted, usually the first night; non-guaranteed: no charge), and all their nights are released by relative decrement in the same transaction (`domains/booking/cancellations.md`).
- Batches of 500 nights per transaction, keyset by `ReservationNights.Id`, `Step` and the last id saved on the audit row; a crash resumes from the saved step. Complimentary nights (amount 0) post no line and are counted in the report.
- Snapshots in `NightAuditReports (AuditId, Kind, Payload)`, written once and never recomputed: rooms available (capacity − out of order), rooms sold, occupancy, ADR = room revenue ÷ rooms sold, RevPAR = room revenue ÷ rooms available (integer minor units, half-up), revenue per charge code, guest ledger, deposit ledger and city ledger balances.
- One journal entry per business date with lines per revenue account and tax account, `SourceType = 'NightAudit'`, `SourceId = AuditId` (`domains/accounting/journal-entries.md`, `domains/accounting/general-ledger.md`).
- In the roll transaction: housekeeping tasks for the new date (`domains/hospitality/housekeeping.md`) and inventory rows for the far end of the horizon.
- An alert when the audit has not finished by the property's deadline (default 06:00 local); nobody may "fix" the date by editing the column.
- Rates, restrictions and postings for a closed business date are rejected (`409 BUSINESS_DATE_CLOSED`); corrections go on the current date by reversal.

### Advanced — adds

- Scheduled automatic audits per property at its local time, one job per property, staggered so 100 properties do not post at 03:00 together (`backend/workflows/scheduled-jobs.md`).
- Pre-check also lists open cashier shifts and unposted POS checks as warnings the manager acknowledges.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bar charge at 01:10 while the audit is posting rooms | Posted to the closing date (share lock on the property row); the roll waits for it; a charge after the roll lands on the new date |
| Audit process killed after 3 of 6 batches | `Running` row with an expired lease; the rerun takes it over, skips posted nights by the source key and continues from `Step` |
| Scheduler and a manager start the audit at the same moment | Unique row plus lease: one runs; the other → `409 NIGHT_AUDIT_RUNNING` |
| Manager presses "close day" at 20:00 | `409 NIGHT_AUDIT_TOO_EARLY` with the earliest local time |
| Room 118 was due out today and is still in-house | `409 NIGHT_AUDIT_BLOCKED { DueOuts: [...] }`; nothing posted until the desk extends or checks out |
| Guaranteed arrival never came | `NoShow`, first-night fee posted to its folio, all nights released; non-guaranteed: released with no charge |
| Rate changed during the stay | Each night posts its own snapshot amount |
| System down for a night; business date is 2 days behind | Two audits, each closing one date; postings made meanwhile carried the open business date |
| User with front-desk role or another tenant's `PropertyId` calls start audit | `403` for the missing permission; `404 PROPERTY_NOT_FOUND` for the foreign property |
| Data at 100×: 1,000-room resort, 950 in-house | Two batches; each is one select on index `ReservationNights (TenantId, StayDate, Id)` joined to reservations and window-1 folios, one multi-row insert of room lines, one of tax lines, one `UPDATE … FROM (VALUES …)` of balances: seconds, not minutes |
| Twice / parallel: the roll runs twice for one date | The second `UPDATE … WHERE "BusinessDate" = $closing` matches nothing → `409 NIGHT_AUDIT_DATE_MOVED`, its transaction rolls back; the date moved once |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const NightAudits = pgTable("NightAudits", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), PropertyId: uuid("PropertyId").notNull(),
  BusinessDate: date("BusinessDate", { mode: "string" }).notNull(), Status: text("Status").notNull(), Step: text("Step").notNull().default("Start"),
  LeaseUntil: timestamp("LeaseUntil", { withTimezone: true }).notNull(), StartedBy: uuid("StartedBy").notNull(),
}, (T) => [uniqueIndex("NightAuditsOnce").on(T.TenantId, T.PropertyId, T.BusinessDate)])

const LocalMinute = (At: Date, Zone: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: Zone, dateStyle: "short", timeStyle: "short" }).format(At)

export async function ClaimAudit(Tx: TTx, TenantId: string, PropertyId: string, UserId: string, Now: Date) {
  const [Prop] = await Tx.select({ BusinessDate: Properties.BusinessDate, Zone: Properties.Zone }).from(Properties)
    .where(and(eq(Properties.TenantId, TenantId), eq(Properties.Id, PropertyId)))
  if (!Prop) throw new AppError("PROPERTY_NOT_FOUND", 404)
  if (LocalMinute(Now, Prop.Zone) < `${Prop.BusinessDate} 22:00`) throw new AppError("NIGHT_AUDIT_TOO_EARLY", 409)
  const Lease = new Date(Now.getTime() + 10 * 60_000)
  const [Claim] = await Tx.insert(NightAudits).values({ TenantId, PropertyId, BusinessDate: Prop.BusinessDate, Status: "Running", LeaseUntil: Lease, StartedBy: UserId })
    .onConflictDoUpdate({ target: [NightAudits.TenantId, NightAudits.PropertyId, NightAudits.BusinessDate], set: { LeaseUntil: Lease, StartedBy: UserId }, setWhere: sql`${NightAudits.Status} = 'Running' AND ${NightAudits.LeaseUntil} < ${Now.toISOString()}::timestamptz` })
    .returning({ Id: NightAudits.Id, Step: NightAudits.Step })
  if (!Claim) throw new AppError("NIGHT_AUDIT_RUNNING", 409)
  return { ...Claim, BusinessDate: Prop.BusinessDate }
}

export async function PostRoomBatch(Tx: TTx, A: { TenantId: string; PropertyId: string; BusinessDate: string; UserId: string; AfterNightId: string }, Rules: TTaxRule[]) {
  const Due = await Tx.select({ NightId: ReservationNights.Id, AmountMinor: ReservationNights.AmountMinor, FolioId: Folios.Id }).from(ReservationNights)
    .innerJoin(Reservations, and(eq(Reservations.TenantId, ReservationNights.TenantId), eq(Reservations.Id, ReservationNights.ReservationId)))
    .innerJoin(Folios, and(eq(Folios.TenantId, Reservations.TenantId), eq(Folios.ReservationId, Reservations.Id), eq(Folios.Window, 1), eq(Folios.Status, "Open")))
    .where(and(eq(ReservationNights.TenantId, A.TenantId), eq(Reservations.PropertyId, A.PropertyId), eq(Reservations.Status, "CheckedIn"),
      eq(ReservationNights.StayDate, A.BusinessDate), gt(ReservationNights.AmountMinor, 0n), gt(ReservationNights.Id, A.AfterNightId)))
    .orderBy(ReservationNights.Id).limit(500)
  if (Due.length === 0) return null
  const Base = { TenantId: A.TenantId, BusinessDate: A.BusinessDate, PostedBy: A.UserId, SourceType: "Night" }
  const RoomLines = await Tx.insert(FolioLines).values(Due.map((D) => ({ ...Base, FolioId: D.FolioId, ChargeCode: "Room", DebitMinor: D.AmountMinor, SourceId: D.NightId })))
    .onConflictDoNothing().returning({ Id: FolioLines.Id, FolioId: FolioLines.FolioId, DebitMinor: FolioLines.DebitMinor, SourceId: FolioLines.SourceId })
  const Children = RoomLines.flatMap((R) => TaxLinesFor(R.DebitMinor, Rules).map((T) => ({ ...Base, FolioId: R.FolioId, ChargeCode: T.ChargeCode, DebitMinor: T.AmountMinor, ParentLineId: R.Id, SourceId: R.SourceId })))
  if (Children.length) await Tx.insert(FolioLines).values(Children)
  const Delta = new Map<string, bigint>()
  for (const L of [...RoomLines, ...Children]) Delta.set(L.FolioId, (Delta.get(L.FolioId) ?? 0n) + L.DebitMinor)
  if (Delta.size) await Tx.execute(sql`UPDATE "Folios" F SET "BalanceMinor" = F."BalanceMinor" + V."D"
    FROM (VALUES ${sql.join([...Delta].sort(([X], [Y]) => X.localeCompare(Y)).map(([Id, D]) => sql`(${Id}::uuid, ${String(D)}::bigint)`), sql`, `)}) AS V("Id", "D")
    WHERE F."TenantId" = ${A.TenantId} AND F."Id" = V."Id"`)
  return Due[Due.length - 1].NightId
}

export async function RollBusinessDate(Tx: TTx, TenantId: string, PropertyId: string, Closing: string, AuditId: string) {
  const [Row] = await Tx.update(Properties).set({ BusinessDate: sql`${Properties.BusinessDate} + 1` })
    .where(and(eq(Properties.TenantId, TenantId), eq(Properties.Id, PropertyId), eq(Properties.BusinessDate, Closing))).returning({ BusinessDate: Properties.BusinessDate })
  if (!Row) throw new AppError("NIGHT_AUDIT_DATE_MOVED", 409)
  await Tx.update(NightAudits).set({ Status: "Done", Step: "Done" }).where(and(eq(NightAudits.TenantId, TenantId), eq(NightAudits.Id, AuditId)))
  return Row.BusinessDate
}
```

`TaxLinesFor` and `TTaxRule` come from `domains/hospitality/taxes-service-charge.md`. The window-1 join is a simplification: real routing picks the window per charge group. The `UPDATE` on `Properties` waits for postings holding the share lock, so no line is dated after its business day closed. A batch start passes the nil uuid as `AfterNightId`; each batch also extends `LeaseUntil` and saves the last night id on the audit row. A JS `Date` inside a raw `sql` template makes the postgres driver throw, hence `toISOString()` with `::timestamptz`.

## Verify

- [ ] `[M]` Running the audit twice for one date posts each in-house night once and moves the date by one day.
- [ ] `[M]` A charge posted at 01:00 before audit carries the closing date; one posted after carries the next.
- [ ] `[M]` Audit with an unresolved due-out returns 409 and posts nothing.
- [ ] `[S]` Killing the process mid-audit and rerunning yields the same folio totals as an uninterrupted run.
- [ ] `[S]` The stored daily report does not change when a reversal is posted the next day.
- [ ] `[A]` 100 properties audited by the scheduler finish without overlapping runs per property.

## Pitfalls

- **Changing the business date at midnight with a cron** → after-midnight bar and minibar charges land on the wrong day, room nights missed → date moves only at audit.
- **Posting room charges without a source key** → a rerun bills every guest twice → `('Night', ReservationNightId)` unique.
- **Report numbers computed live from current rows** → yesterday's flash changes after a correction → snapshot at audit.

## Related

`domains/hospitality/reservations-folio.md` · `domains/hospitality/taxes-service-charge.md` · `domains/hospitality/housekeeping.md` · `domains/booking/cancellations.md` · `domains/accounting/journal-entries.md` · `backend/workflows/scheduled-jobs.md` · `backend/data/time-zones.md`
