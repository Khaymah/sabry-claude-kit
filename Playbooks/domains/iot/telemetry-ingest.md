# Device telemetry ingest

- **Situation:** sensors and controllers send readings (temperature, humidity, power, level, pressure, door state) over MQTT or HTTPS: the MQTT bridge into Postgres, devices that resend after reconnecting, gateways buffering hours of data offline, devices with no real-time clock sending 1970 dates, sensors reporting 85 °C or −127 when they fail, "the fridge shows 850 degrees", "the chart has the same point twice".
- **Skip when:** the generic mechanics of high-rate appends (batch size, body limits, `synchronous_commit`, `COPY`) are `quality/performance/write-heavy-ingest.md`; partitions and retention are `backend/data/partitioning-time-series.md`; charts and rollups are `backend/reporting/time-series-rollups.md`; GPS positions from phones are `mobile/background-location.md`. This file adds what devices get wrong.
- **Decision:** every device message is a batch of samples (`{ Samples: [{ At, M: { MetricKey: RawValue } }] }`, at most 100); the device and tenant come from the authenticated MQTT client or HTTPS credential (`domains/iot/device-registry-provisioning.md`), each metric is validated and scaled against the model's `MetricDefinitions` (range, scale, fault codes), and values land in the time-partitioned `Points (TenantId, SeriesId, At, Value)` of the rollups playbook with one multi-row `INSERT … ON CONFLICT DO NOTHING` on `(TenantId, SeriesId, At)`, where a series is one `(DeviceId, MetricKey)`, so a resent sample with the same device timestamp is dropped; `SeriesLatest` moves only forward. Message shape, caps and names are defaults when the project has none; identity from the credential, idempotency by device and timestamp, edge validation and the tenant on every row are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Tens of devices posting every minute over HTTPS |
| Standard | MQTT broker, hundreds to thousands of devices, partitioned points, latest values, rollups |
| Advanced | Gateways with hours of buffered data, 10,000+ points/s, coalescing bridge with `COPY`, per-model firmware quirks |

## Rules

### Minimum — always, never cut

- `TenantId` and `DeviceId` come from the credential (HTTPS) or the broker's authenticated client id and the topic it is allowed to publish on (`d/{DeviceId}/up/telemetry`); a device or tenant id inside the payload is ignored.
- Idempotency is the device's sample time: unique `(TenantId, SeriesId, At)` with `At` in milliseconds; firmware keeps sample timestamps strictly increasing, so a QoS 1 redelivery or a gateway replay inserts nothing twice.
- `At` must be within `[now − 7 days, now + 5 min]` (the rollups lateness limit); samples outside are rejected and counted, never stored with the server's time, which would break the dedupe on the next replay.
- Devices without a battery-backed clock buffer samples until NTP (or the broker's time) has synced; a device that keeps sending year-1970 or year-2000 timestamps raises a device alert.
- Each metric is checked against `MetricDefinitions (Model, MetricKey, Unit, Scale, Min, Max, FaultValues)`: unknown keys, fault codes (DS18B20 sends 85.0 °C after a power-on reset and −127 when disconnected; many humidity sensors send NaN or null on a failed read) and values outside the physical range are rejected per value, never failing the rest of the batch.
- Values are stored in one canonical unit per metric (°C, kWh, litres); devices send integers with a scale (`235` with scale 10 = 23.5 °C); conversion happens once, at ingest.
- Payload cap: a message over 64 KB is dropped by the broker (`max_packet_size`) or refused with `413` over HTTPS; more than 100 samples is `400 VALIDATION_FAILED`.

### Standard — adds

- MQTT: devices publish QoS 1; the bridge consumes a shared subscription (`$share/ingest/d/+/up/telemetry`) so several bridge processes split the load, and acknowledges a message only after its insert committed where the client library allows it; duplicates from redelivery are harmless by design.
- `Series (TenantId, DeviceId, MetricKey)` is created on first sight with `ON CONFLICT DO NOTHING` (only for keys the model defines, so a buggy device cannot create unbounded series) and cached in the bridge.
- `SeriesLatest (TenantId, SeriesId, At, Value)` is upserted once per batch with `WHERE "SeriesLatest"."At" < excluded."At"`; dashboards and alerts read it, never the raw table (`fillfactor = 85`, no index on `At` or `Value`, so updates stay HOT).
- The same transaction marks `DirtyBuckets` for the affected hours, so rollups pick up late samples (`backend/reporting/time-series-rollups.md`).
- Per-device rate: the model's sample interval plus slack; a device sending 10× its interval is throttled at the broker or `429` over HTTPS and flagged as faulty firmware.
- Retention by dropping partitions (default raw 90 days); rollups keep the history.

### Advanced — adds

- Gateways uploading a backlog send oldest first in batches of at most 100 samples; the bridge's lateness window may be raised per gateway model, never past the oldest open partition.
- A coalescing bridge buffers across devices for up to 1 s or 5,000 rows and writes with `COPY` (`backend/data/bulk-upsert-copy.md`) into a staging table, then `INSERT … SELECT … ON CONFLICT DO NOTHING`.
- Bridge lag (oldest unacknowledged message age) is a metric with an alert.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Device reconnects and republishes its last 20 QoS 1 messages | Every sample conflicts on `(TenantId, SeriesId, At)`: `Accepted: 0`, `Duplicates` counted; charts unchanged |
| DS18B20 reports raw 850 (85.0 °C) once after a brown-out | Rejected as a fault value; the alert engine never sees it |
| Device without an RTC sends `At` = 1 January 2000 before NTP sync | Rejected and counted; no partition error; device alerted after repeated rejects |
| Gateway offline for 3 days uploads its buffer | Accepted in batches of 100; lands in the right month's partition; rollups recompute the dirty hours; `SeriesLatest` not moved backwards |
| Sample 10 days old | Rejected (`older than lateness limit`), counted per device |
| Unknown metric key `bogus`, a key 200 characters long, or `"hum": null` | That value rejected (keys are looked up, never schema-limited, so one bad key never fails the batch); other values stored; no new series |
| Payload says `"DeviceId": "<another device>"` | Ignored: the topic and client id are the identity; points go to the authenticated device |
| Device publishes on `d/{OtherDeviceId}/up/telemetry` | Refused by the broker ACL; nothing ingested |
| Two samples from one device with the same millisecond | Second dropped as a duplicate; firmware bug reported by the duplicate counter |
| Data at 100×: 50,000 devices every 30 s with 5 metrics (≈8,300 values/s) | About 1,700 small multi-row inserts/s across shared-subscription consumers; one primary key per partition; HOT upserts on `SeriesLatest`; above the budget, the Advanced `COPY` bridge |
| Twice / parallel: two bridge processes receive the same redelivered message | Both insert with `ON CONFLICT DO NOTHING`: one set of points; `SeriesLatest` keeps the newest `At` whichever commits last |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Message = z.object({
  Samples: z.array(z.object({ At: z.number().int(), M: z.record(z.string(), z.unknown()) })).min(1).max(100),
})

export async function IngestTelemetry(Device: TDevice, Raw: unknown, Now: number) {
  const Parsed = Message.safeParse(Raw)
  if (!Parsed.success) return { Accepted: 0, Duplicates: 0, Rejected: 1 }
  const Rows: { Key: string; At: Date; Value: number }[] = []
  let Rejected = 0
  for (const S of Parsed.data.Samples) {
    if (S.At > Now + 5 * 60_000 || S.At < Now - 7 * 86_400_000) { Rejected += Object.keys(S.M).length; continue }
    for (const [Key, RawValue] of Object.entries(S.M)) {
      const Def = Device.Metrics.get(Key)
      if (!Def || typeof RawValue !== "number" || Def.Faults.includes(RawValue)) { Rejected++; continue }
      const Value = RawValue / Def.Scale
      if (!(Value >= Def.Min && Value <= Def.Max)) { Rejected++; continue }
      Rows.push({ Key, At: new Date(S.At), Value })
    }
  }
  if (Rows.length === 0) return { Accepted: 0, Duplicates: 0, Rejected }
  const Keys = [...new Set(Rows.map((R) => R.Key))].sort()
  return db.transaction(async (Tx) => {
    await Tx.insert(Series).values(Keys.map((MetricKey) => ({ TenantId: Device.TenantId, DeviceId: Device.DeviceId, MetricKey }))).onConflictDoNothing()
    const Ids = new Map((await Tx.select({ Id: Series.Id, Key: Series.MetricKey }).from(Series)
      .where(and(eq(Series.TenantId, Device.TenantId), eq(Series.DeviceId, Device.DeviceId), inArray(Series.MetricKey, Keys)))).map((S) => [S.Key, S.Id]))
    const Values = Rows.map((R) => ({ TenantId: Device.TenantId, SeriesId: Ids.get(R.Key)!, At: R.At, Value: R.Value }))
    const Inserted = await Tx.insert(Points).values(Values).onConflictDoNothing().returning({ SeriesId: Points.SeriesId })
    const Newest = new Map<string, (typeof Values)[number]>()
    for (const V of Values) if (!Newest.has(V.SeriesId) || Newest.get(V.SeriesId)!.At < V.At) Newest.set(V.SeriesId, V)
    await Tx.insert(SeriesLatest).values([...Newest.values()].sort((A, B) => (A.SeriesId < B.SeriesId ? -1 : 1))).onConflictDoUpdate({
      target: [SeriesLatest.TenantId, SeriesLatest.SeriesId],
      set: { At: sql`excluded."At"`, Value: sql`excluded."Value"` },
      setWhere: sql`${SeriesLatest.At} < excluded."At"`,
    })
    return { Accepted: Inserted.length, Duplicates: Values.length - Inserted.length, Rejected }
  })
}
```

Run against Postgres 16 with `Points` partitioned by month: a replayed message reports all duplicates, four parallel deliveries of overlapping batches stored each point once without deadlock (series and latest rows written in sorted order), a raw 850 temperature and a year-2000 sample are rejected while the rest is stored, and a 3-day-old sample lands in last month's partition without moving `SeriesLatest` back. `Device` (tenant, device id and the model's metric definitions) is resolved by the bridge from the authenticated client id and cached. The `DirtyBuckets` insert of the rollups playbook goes in the same transaction. `Points` has primary key `("TenantId", "SeriesId", "At")`, which includes the partition column.

Other stacks: Node-RED or Telegraf can bridge MQTT, but the validation, dedupe key and tenant from identity must still hold; TimescaleDB hypertables replace manual partitions with the same unique key.

## Verify

- [ ] `[M]` Publishing the same message twice stores each value once.
- [ ] `[M]` A payload carrying another device's id stores points only under the authenticated device.
- [ ] `[M]` Fault values and out-of-range values from the model definitions are rejected per value; the rest of the batch is stored.
- [ ] `[S]` A late batch does not move `SeriesLatest` backwards and appears in the hourly rollup within the freshness target.
- [ ] `[A]` A gateway backlog of 3 days at full rate is absorbed without raising bridge lag past its alert.

## Pitfalls

- **Server receive time when the device time looks wrong** → every replay becomes new points → reject and fix the clock.
- **Trusting the sensor's number** → 85 °C and −127 spikes fire alerts and ruin averages → fault values and physical ranges per model.
- **One row per message with a JSON blob of metrics** → no per-metric rollups or alerts without parsing → one series per device metric.
- **Series created for any key a device sends** → buggy firmware creates millions of series → only keys the model defines.

## Related

`quality/performance/write-heavy-ingest.md` · `backend/reporting/time-series-rollups.md` · `backend/data/partitioning-time-series.md` · `domains/iot/device-registry-provisioning.md` · `domains/iot/threshold-alerts.md` · `backend/data/bulk-upsert-copy.md`
