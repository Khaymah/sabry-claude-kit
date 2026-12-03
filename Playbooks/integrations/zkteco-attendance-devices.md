# ZKTeco and fingerprint attendance devices

- **Situation:** connecting ZKTeco (or compatible) fingerprint or face devices to our HR system, "جهاز البصمة مش بيبعت", ADMS / push to a cloud server, pulling logs over the LAN on port 4370, a branch device behind a router, employee codes on the device not matching ours, the device clock wrong after a power cut, logs lost when the device memory filled up.
- **Skip when:** the client exports a monthly sheet from the device software (ZKTime, BioTime) and uploads it (`backend/files/idempotent-imports.md`), or BioTime already collects all devices and we read from it. Shifts, lateness and the `Punches` table: `domains/hr/attendance-shifts.md`.
- **Decision:** devices reach us by push (the ZKTeco push / ADMS HTTP protocol to an isolated `iclock` listener) where the firmware supports it, otherwise a small branch agent pulls over the LAN and posts to our device API with a device key; either way the serial number is an identifier, never a credential, each device is registered to one tenant and branch, every log line is validated, converted from the device's local time with the branch zone and inserted idempotently into `Punches`, and the device is acknowledged only after the insert commits. Names are defaults when the project has none; tenant from the registered device, edge bounds and append-only punches are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One branch: a pull agent or push, registered devices, idempotent insert, PIN-to-employee map |
| Standard | Several branches and tenants: push listener isolated, unregistered devices held for claim, clock offset, health alerts |
| Advanced | Hundreds of devices: command queue (user sync, time sync), IP or VPN binding per device, anomaly detection on spoofed serials |

## Rules

### Minimum — always, never cut

- `Devices (Id, TenantId, BranchId, SerialNo, Model, Mode, Zone, Status, LastSeenAt, LastSeenIp, ClockOffsetSeconds)`, `SerialNo` unique across all tenants; a device belongs to exactly one tenant at a time.
- The push protocol identifies a device by its serial number in the query string (`SN=`) over plain HTTP on many firmwares: anyone who reads the label can send as that device. Treat push data as low-trust: registered serials only, branch IP or VPN binding where possible, and punches always pass the correction and approval flow before payroll (`domains/hr/attendance-shifts.md`).
- The device sends local wall-clock times with no zone. Convert with the device's `Zone` (default the branch's, `Africa/Cairo`) through the tz database, never a fixed `+02:00`; Egypt has DST again and most devices do not switch by themselves.
- `ExternalId` is built from what the device sends, since attendance lines carry no unique id: `SerialNo|PIN|LocalTime|Status`. A re-sent log inserts nothing (`Punches` unique `(TenantId, Source, ExternalId)`).
- PIN mapping: `DevicePins (TenantId, Pin, EmployeeId, EffectiveFrom, EffectiveTo)`; a punch maps to the employee who held that PIN at the punch time, because a PIN freed by a leaver is reused for a new hire. An unmapped PIN goes to `UnmatchedPunches` with the raw line, never dropped and never guessed.
- Acknowledge a batch only after its transaction commits; a timeout before commit lets the device resend, and the unique key absorbs it.
- Bounds per request: body ≤ 4 MB (`413` above it), at most 5,000 lines processed per transaction (larger bodies in chunks), PIN ≤ 20 digits, times inside the last 400 days and at most 5 minutes ahead of the corrected device clock; out-of-range lines go to `UnmatchedPunches` with a reason.

### Standard — adds

- Push listener on its own host name or port, exposing only the protocol paths (`/iclock/cdata`, `/iclock/getrequest` and those the firmware's protocol document lists), with its own rate limit and bulkhead (`quality/reliability/bulkheads.md`); no admin or user API on that host. Protocol details (handshake options, table names, field order, acknowledgement text) differ by firmware: build from ZKTeco's push protocol document for the models in use and keep recorded real requests as fixtures.
- A request from an unknown serial is upserted into `PendingDevices (SerialNo, FirstSeenAt, LastSeenIp)` (unique `SerialNo`, serial ≤ 64 characters, at most 20 new serials per IP per hour, rows unclaimed after 30 days deleted) with no data stored; a tenant admin claims it by serial plus a code shown on the device or entered by our installer, never by serial alone.
- Branch agent (pull mode) for devices without push: talks to the device on the LAN (TCP/UDP 4370 with the device's comm key, through ZKTeco's SDK or a maintained library), keeps its own outbox, and posts batches to `POST /devices/punches` with a per-agent key in a header, stored hashed (`backend/auth/api-keys.md`).
- Clock: store the offset between device time and server time at each handshake or pull; correct punch times by it only when the tenant enables correction, and send a time-sync command when the offset passes 2 minutes. A device reporting a year like 2000 (dead clock battery) is flagged and its lines quarantined.
- Health: `LastSeenAt` older than three sync intervals during working hours alerts the branch manager, so a dead device is not read as a branch of absentees.
- Never send the "clear attendance log" command until every line up to that point is stored; logs on the device are the only copy until then.

### Advanced — adds

- Command queue per device (`DeviceCommands (DeviceId, Seq, Command, Status, SentAt, AckAt)`): user and PIN sync, time sync, reboot; one command in flight per device, results matched by id.
- Biometric templates stay on devices; if enrolment sync needs them centrally, they are encrypted per tenant (`security/encryption-at-rest-key-rotation.md`) and deleted with the employee.
- Anomaly events: a known serial from a new IP or country, punches for an employee on leave, two devices reporting the same PIN at the same minute in different branches.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Push from a serial no tenant registered | One `PendingDevices` row per serial (upsert), no punches stored, a neutral protocol reply; nothing leaks about other tenants |
| Attacker sprays 100,000 random serials at `/iclock/cdata` | Per-IP limit of 20 new serials an hour, then `429`; `PendingDevices` stays bounded and old unclaimed rows are deleted |
| Attacker replays push requests with a known serial from the internet | IP or VPN binding rejects it where configured; otherwise anomaly event for a new IP and the punches still need approval before payroll |
| Device sold or moved from tenant A to tenant B | Admin releases it in A (`Status = Released`, end time) and B claims it; punches after the claim go to B only |
| Device offline for a month sends 60,000 lines | Processed in chunks of 5,000, each its own transaction; acknowledged once all chunks commit; recompute jobs batched |
| Local time `2026-04-24 00:30` inside the Cairo spring-forward gap | Line quarantined as `INVALID_LOCAL_TIME` for a manager to fix |
| Device clock reset to `2000-01-01` after power loss | Lines outside 400 days quarantined; device flagged; time-sync command queued |
| PIN 105 reused: Ahmed left in March, Sara got 105 in April | March punches map to Ahmed and April punches to Sara through `DevicePins` effective dates |
| Line with a garbled field or 300-character PIN | That line goes to `UnmatchedPunches` with the reason; the rest of the batch is stored |
| Data at 100×: 2,000 devices polling every 30 seconds (about 70 requests/s) and 5,000 punches/minute at shift change | Serial lookup from an in-memory map refreshed on change; pending commands read by index `(DeviceId, Status)`; punches inserted multi-row per batch |
| Twice / parallel: the device resends the same batch while the first is still committing | Unique `(TenantId, Source, ExternalId)`: one copy; both requests are acknowledged |

## Example — Standard, Bun + Hono + Drizzle

```ts
IclockRoutes.post("/iclock/cdata", bodyLimit({ maxSize: 4 * 1024 * 1024 }), async (C) => {
  const SerialNo = (C.req.query("SN") ?? "").slice(0, 64)
  const Device = await DeviceBySerial(SerialNo)
  if (!Device) {
    await RecordPendingDevice(SerialNo, ClientIp(C))
    return C.text("OK")
  }
  if (C.req.query("table") !== "ATTLOG") return C.text("OK")
  const Lines = (await C.req.text()).split("\n").filter((L) => L.trim() !== "")
  const Good: { EmployeeId: string; PunchedAt: Date; ExternalId: string }[] = []
  const Bad: { Raw: string; Reason: string }[] = []
  for (const Line of Lines) {
    const [Pin, LocalTime, Status] = Line.split("\t")
    const Parsed = ParseDeviceLine(Device, Pin, LocalTime, Status)
    if (!Parsed.Ok) { Bad.push({ Raw: Line.slice(0, 500), Reason: Parsed.Reason }); continue }
    const EmployeeId = await PinOwner(Device.TenantId, Parsed.Pin, Parsed.PunchedAt)
    if (!EmployeeId) { Bad.push({ Raw: Line.slice(0, 500), Reason: "PIN_UNMAPPED" }); continue }
    Good.push({ EmployeeId, PunchedAt: Parsed.PunchedAt, ExternalId: `${Device.SerialNo}|${Parsed.Pin}|${LocalTime}|${Status}` })
  }
  for (let I = 0; I < Good.length; I += 5_000) await IngestPunches(Device.TenantId, "Device", Good.slice(I, I + 5_000))
  await RecordUnmatched(Device, Bad)
  await TouchDevice(Device.Id, ClientIp(C))
  return C.text("OK")
})
```

`ParseDeviceLine` checks `Pin` against `^\d{1,20}$`, parses `LocalTime` as `YYYY-MM-DD HH:mm:ss` with `fromZonedTime(…, Device.Zone)`, rejects DST-gap times and the bounds above. `PinOwner` reads the `DevicePins` rows for the batch's PINs once (cached per request) rather than one query per line. `IngestPunches` is the function of `domains/hr/attendance-shifts.md`. The acknowledgement text and the handshake (`GET /iclock/cdata` returning options) follow the protocol document for the firmware in use; `"OK"` here stands for that reply.

Other stacks: community libraries (`pyzk` in Python, `node-zklib` in Node) implement the pull protocol for the branch agent; test them against the exact device model first.

## Verify

- [ ] `[M]` Posting the same ATTLOG body twice leaves one punch per line.
- [ ] `[M]` A push from an unregistered serial stores no punch.
- [ ] `[S]` A reused PIN maps March and April punches to different employees.
- [ ] `[S]` A device silent for 90 minutes on a workday alerts once.
- [ ] `[A]` A known serial from a new IP raises an anomaly event.

## Pitfalls

- **Serial number as authentication** → anyone can post punches for any device → registered serials, IP or VPN binding, approval before payroll.
- **Device time stored as UTC** → every punch two or three hours off → convert from the branch zone.
- **Acknowledging before commit** → the device marks logs sent and they are lost → commit, then reply.
- **PIN equals employee forever** → new hires inherit a leaver's history → effective-dated PIN map.

## Related

`domains/hr/attendance-shifts.md` · `domains/hr/overtime.md` · `backend/data/time-zones.md` · `backend/auth/api-keys.md` · `quality/reliability/bulkheads.md` · `security/personal-data.md`
