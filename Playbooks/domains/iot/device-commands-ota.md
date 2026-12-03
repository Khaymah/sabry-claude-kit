# Device commands and firmware updates

- **Situation:** sending commands to connected devices (unlock a door, open a valve, change a setpoint, reboot, rotate a credential), devices that are offline when the command is sent, "I pressed unlock and nothing happened, then it unlocked an hour later", duplicate MQTT deliveries, config that must converge, over-the-air firmware updates (OTA), staged rollouts, a bad firmware bricking devices, downgrades.
- **Skip when:** app updates for phones (`mobile/ota-updates.md`); device identity and credentials (`domains/iot/device-registry-provisioning.md`); readings flowing up (`domains/iot/telemetry-ingest.md`).
- **Decision:** a command is a `DeviceCommands` row (`Queued → Sent → Acked → Succeeded | Failed`, or `Expired`, `Canceled`, `Rejected`) with an absolute `ExpiresAt` capped per kind (seconds for physical actions), published after commit by an Outbox job and executed by the device at most once per `CommandId` and only before `ExpiresAt`; every reply is a guarded status update scoped to the replying device, so duplicates and late replies cannot corrupt the state. Firmware updates are signed images (the device verifies the signature with a key baked in at the factory, refuses lower build numbers) rolled out in stages that pause on their own when the failure rate passes a threshold, and success means the device rebooted and reported the new version. Kinds, caps, stages and codes are defaults when the project has none; expiry on physical commands, device-side dedupe, signature checks, anti-rollback and the tenant filter are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few command kinds to online devices, firmware flashed by hand |
| Standard | Offline devices, expiry, supersede, desired config, signed OTA with staged rollout |
| Advanced | Fleets of 100k+, A/B partitions with health checks, delta images, per-customer rollout rings, physical-safety commands |

## Rules

### Minimum — always, never cut

- Commands are rows, never fire-and-forget publishes: `DeviceCommands (TenantId, DeviceId, Kind, Payload, Status, ExpiresAt, CreatedBy, ResultCode, LateResult)`, created only for an `Active` device of the caller's tenant (`404 DEVICE_NOT_FOUND` otherwise) and only by a user with the kind's permission (`backend/auth/rbac.md`).
- `Kind` is from a fixed list with a payload schema and a maximum time to live; `Unlock`, `OpenValve`, `PowerOff` and similar physical actions live at most 60 s, so a command never fires long after the person who pressed the button left. An unknown kind or a TTL above its cap is `400 VALIDATION_FAILED`.
- The message to the device carries `CommandId`, `Kind`, `Payload` and the absolute `ExpiresAt`; the device keeps the last 64 executed ids and ignores a repeat, and refuses a command past `ExpiresAt` by its own synced clock, replying `Expired`.
- Publishing is an Outbox job after commit (`architecture/events-side-effects.md`); the job publishes QoS 1 to `d/{DeviceId}/down/cmd`, then moves `Queued → Sent` with a guarded update. A crash between the two republishes the same `CommandId`, which the device ignores.
- Replies come only from the authenticated device on its own topic and update with `WHERE "DeviceId" = $authenticated AND "Id" = $cmd AND "Status" IN (<allowed from>)`; anything else matches no row and is dropped.
- Firmware images are signed (Ed25519 or ECDSA) with a private key kept offline; the device verifies the signature and the SHA-256 before flashing, whatever TLS said; a build number lower than the running one is refused.

### Standard — adds

- An expiry job moves `Queued`/`Sent` rows past `ExpiresAt` to `Expired` in batches with `FOR UPDATE SKIP LOCKED`; the UI shows `Expired`, never "sent" forever.
- A device result arriving after the server expired the command is recorded (`Succeeded` with `LateResult = true`) because it describes what physically happened; late physical actions raise an alert.
- Supersede: a new `SetSetpoint` or `Reboot` cancels the device's queued and sent commands of the same kind in the same transaction; `Unlock` never supersedes (each press is its own audit event).
- Settings that must converge (reporting interval, thresholds, schedules) are a desired-state document with a `Version` (`DeviceConfig.DesiredVersion` vs `ReportedVersion`); the device fetches the newest on connect and reports what it applied. Commands are for actions, not for settings.
- When a device reconnects, the bridge republishes its unexpired `Queued`/`Sent` commands in creation order.
- `FirmwareReleases (Model, BuildNumber, Version, Sha256, Signature, SizeBytes, MinFromBuild, Status)`; downloads through short-lived signed URLs with HTTP range support so a weak link resumes (`backend/files/signed-urls-storage.md`).
- `OtaCampaigns (ReleaseId, Stage, StagePercent, FailureThresholdBps, Status)` with stages (default 1% → 10% → 50% → 100%); `OtaJobs (CampaignId, ReleaseId, DeviceId, TenantId, Status)` unique `(TenantId, ReleaseId, DeviceId)` (a platform table: the vendor rolls out across tenants; `TenantId` is copied for tenant-scoped reads); a stage advances only after its devices report and its failure rate stays under the threshold (default 2%), otherwise the campaign pauses itself and alerts.
- The device installs only on mains power or battery above the model's threshold and when idle (no open valve, no active session); it reports `Downloading`, `Verifying`, `Installing`, then the new version after reboot, which alone marks the job `Succeeded`.

### Advanced — adds

- A/B partitions: the new image boots on probation and must pass a health check (connects, reports telemetry) within N boots, or the bootloader returns to the old slot and the job is `Failed` with `RolledBack`.
- Delta images and per-customer rings (internal devices first, then a pilot tenant) for large fleets; download start is jittered across the stage window to protect the CDN and the broker.
- Commands that move people or goods (barriers, locks) also need a fresh second factor from the user and an audit row (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| `Unlock` sent to a device that is offline for an hour | `Expired` after 60 s; when the device reconnects nothing is republished; the door stays locked |
| Broker redelivers a command (QoS 1) | Device ignores the repeated `CommandId`; a second `Acked` reply matches no row |
| Device replies `Succeeded` after the expiry job marked the command `Expired` | Status `Succeeded`, `LateResult = true`; physical kinds alert |
| Two `SetSetpoint` commands 10 s apart, or in the same second (4 °C then 3 °C) | The device row is locked `FOR UPDATE` first, so sends serialise; the earlier is `Canceled` in the later one's transaction, exactly one stays queued; the device ends at 3 °C; a reply to the canceled one is dropped |
| Admin of tenant B sends a command to tenant A's device id | `404 DEVICE_NOT_FOUND`; no row, no publish |
| Device publishes a reply for a command of another device | Scoped `WHERE "DeviceId" = $authenticated`: no row matches; dropped and counted |
| `Unlock` with `TtlS = 600`, or a kind not in the list | `400 VALIDATION_FAILED` |
| Firmware image changed on the CDN by an attacker | Signature check fails on the device: job `Failed` (`SignatureInvalid`); campaign pauses; nothing flashed |
| Power cut while flashing | A/B: the old slot boots and reports the old build; job `Failed`, retried once in the next window |
| Stage of 1,000 devices has 31 failures (3.1%) with a 2% threshold | Campaign pauses itself; no further device is targeted; alert with the failure codes |
| Someone pushes an older, vulnerable signed build to a device | Device refuses: build number lower than the running one |
| Data at 100×: campaign to 500,000 devices | `OtaJobs` created per stage with `INSERT … SELECT … ON CONFLICT DO NOTHING` in 5,000-row chunks; downloads jittered over the stage window from the CDN; progress counted by status with an index `(CampaignId, Status)` |
| Twice / parallel: the "Start campaign" button clicked twice, or two workers advance a stage | Unique `(TenantId, ReleaseId, DeviceId)` on jobs; stage advance is a guarded `UPDATE … WHERE "Stage" = $current`: one advance |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Kinds: Record<string, { MaxTtlS: number; Supersedes: boolean }> = {
  Unlock: { MaxTtlS: 60, Supersedes: false },
  SetSetpoint: { MaxTtlS: 3_600, Supersedes: true },
  Reboot: { MaxTtlS: 600, Supersedes: true },
}

export async function SendCommand(TenantId: string, UserId: string, DeviceId: string, Kind: string, Payload: Record<string, unknown>, TtlS: number) {
  const Rule = Kinds[Kind]
  if (!Rule || !Number.isInteger(TtlS) || TtlS < 5 || TtlS > Rule.MaxTtlS) throw new AppError("VALIDATION_FAILED", 400, [{ Field: Rule ? "TtlS" : "Kind", Code: "out_of_range" }])
  return db.transaction(async (Tx) => {
    const [D] = await Tx.select({ Id: Devices.Id }).from(Devices).where(and(eq(Devices.TenantId, TenantId), eq(Devices.Id, DeviceId), eq(Devices.Status, "Active"))).for("update")
    if (!D) throw new AppError("DEVICE_NOT_FOUND", 404)
    if (Rule.Supersedes) await Tx.update(DeviceCommands).set({ Status: "Canceled", UpdatedAt: sql`now()` })
      .where(and(eq(DeviceCommands.TenantId, TenantId), eq(DeviceCommands.DeviceId, DeviceId), eq(DeviceCommands.Kind, Kind), inArray(DeviceCommands.Status, ["Queued", "Sent"])))
    const [C] = await Tx.insert(DeviceCommands).values({ TenantId, DeviceId, Kind, Payload, Status: "Queued", CreatedBy: UserId, ExpiresAt: sql`now() + make_interval(secs => ${TtlS})` })
      .returning({ Id: DeviceCommands.Id, ExpiresAt: DeviceCommands.ExpiresAt })
    await Enqueue(Tx, TenantId, "PublishCommand", { CommandId: C.Id })
    return C
  })
}

const From: Record<string, string[]> = {
  Acked: ["Queued", "Sent"],
  Succeeded: ["Queued", "Sent", "Acked", "Expired"],
  Failed: ["Queued", "Sent", "Acked", "Expired"],
  Rejected: ["Queued", "Sent"],
}

export async function HandleReply(TenantId: string, DeviceId: string, CommandId: string, Result: string, Code: string | null) {
  const Allowed = From[Result]
  if (!Allowed) return null
  const [Row] = await db.update(DeviceCommands)
    .set({ Status: Result, ResultCode: Code, LateResult: sql`${DeviceCommands.Status} = 'Expired'`, UpdatedAt: sql`now()` })
    .where(and(eq(DeviceCommands.TenantId, TenantId), eq(DeviceCommands.DeviceId, DeviceId), eq(DeviceCommands.Id, CommandId), inArray(DeviceCommands.Status, Allowed)))
    .returning({ Id: DeviceCommands.Id, Status: DeviceCommands.Status, LateResult: DeviceCommands.LateResult })
  return Row ?? null
}
```

Run against Postgres 16: an `Unlock` with a 600 s TTL is refused, five parallel setpoints leave exactly one queued (without the device row lock all five stayed queued), a repeated ack and a reply from another device match nothing, and a success after expiry is stored with `LateResult = true` (the `SET` reads the old status). `TenantId` and `DeviceId` in `HandleReply` come from the authenticated MQTT client, never the reply body. The payload is validated against the kind's schema at the route before `SendCommand`.

Other stacks: AWS IoT Jobs and Azure IoT Hub direct methods with device twins implement the same states; keep expiry and dedupe on the device either way. ESP-IDF `esp_https_ota` with secure boot and anti-rollback, or Mender/SWUpdate on Linux, cover the device side of OTA.

## Verify

- [ ] `[M]` A physical command to an offline device never executes after its TTL (test by reconnecting after 2 minutes).
- [ ] `[M]` Replaying a command message to the device executes it once.
- [ ] `[M]` A tampered firmware image and an older build are both refused by a test device.
- [ ] `[S]` Expired commands show `Expired` within one job interval; a late success is recorded with `LateResult`.
- [ ] `[S]` A stage above the failure threshold pauses the campaign without manual action.
- [ ] `[A]` Pulling power during flashing leaves the device on the old version and reporting.

## Pitfalls

- **Publishing a retained MQTT message as the command** → every reconnect re-executes it → rows with ids, device-side dedupe, no retain.
- **No expiry on physical commands** → a door opens hours later → short absolute `ExpiresAt`, checked by the device.
- **OTA "success" when the download finished** → bricked devices counted as updated → success only on the new version reported after reboot.
- **Trusting TLS for firmware integrity** → a compromised CDN or bucket ships malware → signature verified on the device.

## Related

`domains/iot/device-registry-provisioning.md` · `domains/iot/telemetry-ingest.md` · `architecture/events-side-effects.md` · `backend/reliability/background-jobs.md` · `backend/files/signed-urls-storage.md` · `backend/auth/rbac.md` · `backend/data/audit-log.md`
