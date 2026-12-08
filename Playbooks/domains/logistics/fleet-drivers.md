# Fleet and drivers

- **Situation:** driver profiles and documents (national ID, driving licence, vehicle licence, criminal record certificate), expiry dates, shifts, driver goes online or offline, availability for jobs, vehicles assigned to drivers, "a driver with an expired licence is still taking orders".
- **Skip when:** drivers belong to a third-party courier; we never schedule or verify them.
- **Decision:** a driver can take work only when three things hold at the moment of assignment: status `Active`, every required document `Approved` and unexpired, and an open shift; these are checked by the database at write time, and a daily job suspends drivers whose documents expire, so stale screens and old rows cannot assign an ineligible driver.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A list of drivers with documents and expiry dates, manual on/off duty |
| Standard | Document review states, expiry reminders and suspension, shifts, online/offline with heartbeat |
| Advanced | Vehicles with their own documents, shift templates and swaps, capacity by vehicle type |

## Rules

### Minimum — always, never cut

- Document files go to private storage (`backend/files/uploads.md`, PDF/JPEG/PNG ≤ 10 MB); the national ID number is encrypted at rest, shown masked (last 4) outside the review screen, and never logged.
- Every query and UPDATE on drivers, documents and shifts carries `TenantId`; a driver acts only on his own rows (id from the session), and another tenant's driver or document id → 404.
- `DriverDocuments(DriverId, Type, FileId, ExpiresOn date, Status, ReviewedBy, ReviewedAt)`; a new upload is a new row, never an overwrite; the latest approved row per type is the one that counts.
- Expiry is a `date` compared with today in `Africa/Cairo` (`backend/data/time-zones.md`): a licence expiring on 2026-12-31 is valid all of that Cairo day.
- Eligibility is checked when work is assigned, not only when the driver logs in (`domains/logistics/delivery-assignment.md`).

### Standard — adds

- Document states: `Pending → Approved | Rejected`; rejection requires a reason shown to the driver; reviewers cannot approve their own uploads; review actions are audited (`backend/data/audit-log.md`).
- Required document types are configuration per tenant and vehicle type; adding a new required type does not suspend existing drivers at once: they get a deadline (`GraceUntil`), then the daily job suspends them.
- Daily job (Cairo morning, `backend/reliability/background-jobs.md`): reminders at 30, 7 and 1 days before expiry; on expiry the driver moves to `Suspended` with reason `DocumentExpired`, his open shift ends, and open unpicked jobs return to unassigned.
- Shifts: `Shifts(DriverId, StartsAt, EndsAt, Status)` with `EXCLUDE USING gist ("TenantId" WITH =, "DriverId" WITH =, tstzrange("StartsAt", "EndsAt") WITH &&) WHERE ("Status" <> 'Cancelled')` (needs the `btree_gist` extension), so one driver's live shifts never overlap; starting a shift is a guarded update that also checks eligibility.
- Online status is a heartbeat (`LastSeenAt`); a driver silent for more than N minutes (default 5) counts as offline for new assignments, without changing his shift.
- A driver can go offline only when he holds no picked-up deliveries, or by handing them over (`domains/logistics/delivery-assignment.md`).
- Phone number is unique per tenant (E.164); changing it requires OTP on the new number (`backend/auth/otp.md`).

### Advanced — adds

- Vehicles have their own documents and expiry; driver eligibility also requires an eligible vehicle assigned for the shift; one vehicle per active shift (partial unique index).
- Shift templates generate shifts weekly; swaps are a request approved by a supervisor, applied in one transaction to both shifts.
- Capacity by vehicle type (bike, car, van): max weight and volume per job and per route.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Licence expires today (Cairo date) | Valid until the end of the Cairo day; suspended by the next morning's job |
| Driver uploads a renewed licence while the old one expired yesterday | Stays `Suspended` until the new document is `Approved`; approval reactivates him if nothing else blocks |
| Admin approves a document with `ExpiresOn` in the past | `422 DOCUMENT_EXPIRED` (default code; keep the project's) |
| New required document type added for 800 existing drivers | Each gets `GraceUntil`; nobody is suspended on the day of the change; the report lists who is missing it |
| Shift 22:00–06:00 crossing midnight | Stored as `timestamptz` range; counts toward the day it starts in Cairo for reports |
| Two overlapping shifts for one driver | Exclusion constraint rejects the second: `409 SHIFT_OVERLAP` |
| App killed in the background, heartbeat stops | After 5 minutes no new jobs are offered; current jobs stay with him |
| Driver deleted while holding cash or parcels | Blocked; drivers are deactivated, never deleted, and only after cash in hand is zero (`domains/logistics/cod-settlement.md`) |
| A driver from tenant A logs in to tenant B's app | Driver identity is per tenant; no cross-tenant jobs or documents |
| Data at 100×: 20k drivers, 100k documents, 5k heartbeats/s | Daily expiry job uses a partial index `(TenantId, ExpiresOn) WHERE "Status" = 'Approved'` and suspends in set-based pages of 500; eligibility is one `NOT EXISTS` on `(TenantId, DriverId, Type, Status)`; heartbeats update `LastSeenAt` at most once per 30 s per driver (write skipped when newer) |
| Twice / parallel: driver taps "start shift" twice, or the supervisor suspends him while he starts the shift | Guarded update on shift status; suspension and start serialise on the driver row lock; a suspended driver ends with no open shift |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function StartShift(TenantId: string, DriverId: string, ShiftId: string, Today: string, Now: Date) {
  return db.transaction(async (Tx) => {
    const [Driver] = await Tx.select().from(Drivers)
      .where(and(eq(Drivers.Id, DriverId), eq(Drivers.TenantId, TenantId))).for("update")
    if (!Driver || Driver.Status !== "Active") throw new AppError("DRIVER_NOT_ACTIVE", 409)
    const Missing = await Tx.execute<{ Type: string }>(sql`
      SELECT R."Type" FROM "RequiredDocumentTypes" R
      WHERE R."TenantId" = ${TenantId} AND R."VehicleType" = ${Driver.VehicleType}
        AND NOT EXISTS (SELECT 1 FROM "DriverDocuments" D WHERE D."TenantId" = ${TenantId} AND D."DriverId" = ${DriverId} AND D."Type" = R."Type"
          AND D."Status" = 'Approved' AND D."ExpiresOn" >= ${Today}::date)
        AND (${Driver.GraceUntil}::date IS NULL OR ${Driver.GraceUntil}::date < ${Today}::date OR R."CreatedAt" < ${Driver.CreatedAt})`)
    if (Missing.length) throw new AppError("DOCUMENTS_MISSING", 409, { Types: Missing.map((M) => M.Type) })
    const [Shift] = await Tx.update(Shifts).set({ Status: "Open", StartedAt: Now })
      .where(and(eq(Shifts.Id, ShiftId), eq(Shifts.TenantId, TenantId), eq(Shifts.DriverId, DriverId), eq(Shifts.Status, "Scheduled"))).returning()
    if (!Shift) throw new AppError("SHIFT_NOT_STARTABLE", 409)
    return Shift
  })
}
```

`DriverId` comes from the driver's session, never the request body. `Today` is the Cairo calendar date computed once by the caller (`backend/data/time-zones.md`), so the check and the daily job agree on what "expired" means. Suspension takes the same driver row lock.

Other stacks: the same `NOT EXISTS` eligibility query works in any SQL client.

## Verify

- [ ] `[M]` A driver with an expired required document cannot be assigned a job, even from an open dispatcher screen.
- [ ] `[M]` Document files are not reachable without a signed URL; the ID number is masked in API responses.
- [ ] `[S]` Expiry job on 2027-01-01 Cairo suspends a driver whose licence expired 2026-12-31 and releases his unpicked jobs.
- [ ] `[S]` Overlapping shifts are rejected by the database.
- [ ] `[A]` A shift cannot open with a vehicle whose documents are expired.

## Pitfalls

- **Eligibility only at login** → drivers keep working days after expiry → check at assignment and shift start.
- **Expiry compared in UTC** → drivers suspended two hours early → Cairo date.
- **Overwriting the document row on re-upload** → no record of what was approved → new rows.

## Related

`domains/logistics/delivery-assignment.md` · `domains/logistics/cod-settlement.md` · `backend/files/uploads.md` · `backend/data/time-zones.md` · `backend/data/audit-log.md` · `backend/reliability/background-jobs.md` · `backend/auth/otp.md` · `domains/egypt/national-id.md`
