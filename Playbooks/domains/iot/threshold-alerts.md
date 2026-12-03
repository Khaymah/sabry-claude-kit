# Threshold alerts on device readings

- **Situation:** "alert me when the fridge goes above 8 °C", tank level below 20%, power above the contract limit, humidity in a warehouse, a value hovering around the limit sending 200 SMS an hour, one spike waking the manager at 3 am, a sensor that went silent and nobody noticed, acknowledging an alert, escalation when nobody responds; "التنبيه بيوصل كل دقيقة".
- **Skip when:** alerts about our own servers and app (`quality/observability/alerting.md`); business KPIs on dashboards (`quality/observability/business-metrics-monitoring.md`); the device sends its own alarms and we only relay them (still dedupe them by the device's alarm id).
- **Decision:** each `(Rule, Series)` has one state row (`Ok → Pending → Firing → Ok`) advanced by a pure function over the series' new points in device-time order: a breach must hold for `ForSeconds` before firing, and a firing alert clears only when the value crosses a separate `Clear` threshold on the safe side (hysteresis), so a value flapping around the limit produces nothing or one alert, never a stream. The state is saved only on change with a `Version` guard, at most one open `Alerts` row per `(RuleId, SeriesId)` is enforced by a partial unique index, and notifications go through the Outbox keyed by the transition. Defaults (durations, re-notify interval, caps, codes) apply when the project has none; hysteresis, the one-open-alert index, the tenant filter and validated rule values are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few devices, above/below rules with clear value and duration, one notification channel |
| Standard | Many devices, rules per device group, no-data alerts, acknowledge, re-notify, quiet hours |
| Advanced | Escalation chains, rate-of-change and multi-metric rules, maintenance windows, 100k+ series |

## Rules

### Minimum — always, never cut

- `AlertRules (TenantId, Scope, MetricKey, Op, Trigger, Clear, ForSeconds, Severity, Enabled)`: `Op` is `Above` or `Below`; for `Above` the `Clear` value must be below `Trigger` (for `Below`, above it), `ForSeconds` 0–86,400, values inside the metric's physical range; otherwise `400 VALIDATION_FAILED` with `Details` per field.
- Evaluation is pure: `Ok` + breach → `Pending` (since this point's time); `Pending` + breach held for `ForSeconds` → `Firing` (open); `Pending` + no breach → `Ok`; `Firing` → `Ok` only when the value crosses `Clear` (close). A value between `Clear` and `Trigger` keeps whatever state it is in.
- Time is the device's sample time (`At`), not arrival time, so a backlog of buffered samples evaluates the durations correctly.
- Only points newer than the series' latest before this batch are evaluated; late points are history (`domains/iot/telemetry-ingest.md` already rejects fault codes, so a sensor error never fires).
- `AlertStates (TenantId, RuleId, SeriesId, State, Since, Version)`, primary key `(TenantId, RuleId, SeriesId)`, written only when something changed, with `WHERE "Version" = $read`; a lost race returns `Conflict` and the evaluator re-reads and re-evaluates. Nothing is written for the common case of a normal value.
- `Alerts (TenantId, RuleId, SeriesId, OpenedAt, ClosedAt, OpenValue, AckedBy, AckedAt)` with a unique index on `(TenantId, RuleId, SeriesId) WHERE "ClosedAt" IS NULL`.
- Notifications are Outbox jobs with `DedupeKey = Alert<Open|Close>:<RuleId>:<SeriesId>:<At>` (`backend/reliability/background-jobs.md`), sent after commit; the text names the device, the value, the limit and the time in the tenant's zone.
- Every rule, state and alert query filters `TenantId`; another tenant's alert id is `404 ALERT_NOT_FOUND`.

### Standard — adds

- No-data rule per series: a job each minute opens a `NoData` alert when `SeriesLatest.At` is older than N × the model's sample interval (default 3×, at least 5 min), and closes it after two fresh points; a silent sensor never leaves a temperature alert "resolved".
- A firing alert does not resolve while its device is offline; it stays open with the `NoData` alert next to it.
- Re-notify while `Firing` and not acknowledged every `RenotifyMinutes` (default 30, at most 6 times); acknowledging stops re-notify, not the alert.
- Notification caps per tenant (default 20 opened alerts a minute): above the cap one digest lists them, so a power cut that trips 500 sensors sends one message.
- Quiet hours and channels per severity and per user (`backend/workflows/notification-preferences.md`); `Critical` ignores quiet hours.
- Editing a rule keeps open alerts; the next point is evaluated against the new values; disabling a rule closes its open alerts with reason `RuleDisabled`.
- Rules evaluate in the ingest path for the batch's series (rules cached per tenant, invalidated on edit), or in a job reading `SeriesLatest` when ingest must stay minimal.

### Advanced — adds

- Escalation: unacknowledged after M minutes → the next person in the rule's chain, as separate Outbox jobs keyed by step.
- Maintenance windows and snooze per device or site suppress notifications, never state changes.
- Rate-of-change rules (rise of 3 °C in 10 min) and combined rules (door open and temperature rising) use the same states and the same one-open-alert index.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Trigger 8 °C, Clear 7 °C, `ForSeconds` 300; value alternates 7.9 / 8.1 every minute | `Pending` then back to `Ok` each time; no alert, no message |
| Same rule, alert firing; value alternates 7.9 / 8.2 | Stays `Firing` (7.9 is above `Clear`); no close and reopen |
| One sample of 25 °C between normal values | `Pending` for one minute, then `Ok`; no alert |
| 8.2 °C held for 5 minutes, then 6.9 °C | Opens at the 5-minute point, closes at 6.9; one open and one resolved message |
| Gateway uploads 3 hours of buffered samples with a 20-minute breach inside | Durations from sample times: one alert opened and closed with the historical times, notified as "happened at" |
| Sensor goes silent while the alert is firing | Alert stays open; `NoData` alert opens after 3 intervals |
| Rule saved with `Op = Above`, `Trigger = 8`, `Clear = 9` | `400 VALIDATION_FAILED`, `Details: [{ Field: "Clear", Code: "invalid" }]` |
| Power cut: 500 sensors breach in one minute | 500 alert rows; notifications capped to one digest per tenant per minute |
| User of tenant B acknowledges tenant A's alert id | `404 ALERT_NOT_FOUND`; nothing changed |
| Data at 100×: 100,000 series at one point a minute (≈1,700 points/s) | Pure evaluation in memory against cached rules; writes only on transitions (a few per second); `SeriesLatest` read once per batch |
| Twice / parallel: two bridge consumers evaluate consecutive messages of one device | The second save hits the `Version` guard (`Conflict`), re-reads and re-evaluates; the partial unique index allows one open alert; Outbox dedupe sends one message |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function Evaluate(R: TRule, S: TState, P: TPoint): { Next: TState; Action: "None" | "Open" | "Close" } {
  const Breach = R.Op === "Above" ? P.Value >= R.Trigger : P.Value <= R.Trigger
  const Cleared = R.Op === "Above" ? P.Value < R.Clear : P.Value > R.Clear
  const Held = (Since: Date) => P.At.getTime() - Since.getTime() >= R.ForSeconds * 1000
  if (S.State === "Firing") return Cleared ? { Next: { State: "Ok", Since: null, Version: S.Version }, Action: "Close" } : { Next: S, Action: "None" }
  if (!Breach) return { Next: { State: "Ok", Since: null, Version: S.Version }, Action: "None" }
  const Since = S.State === "Pending" && S.Since ? S.Since : P.At
  return Held(Since) ? { Next: { State: "Firing", Since: P.At, Version: S.Version }, Action: "Open" } : { Next: { State: "Pending", Since, Version: S.Version }, Action: "None" }
}

export async function ApplyPoints(Tx: TTx, TenantId: string, SeriesId: string, R: TRule, Start: TState, Points: TPoint[]) {
  let S = Start
  const Actions: { Action: "Open" | "Close"; P: TPoint }[] = []
  for (const P of Points) {
    const { Next, Action } = Evaluate(R, S, P)
    if (Action !== "None") Actions.push({ Action, P })
    S = Next
  }
  if (Actions.length === 0 && S.State === Start.State && S.Since?.getTime() === Start.Since?.getTime()) return "Unchanged"
  const Saved = await Tx.insert(AlertStates).values({ TenantId, RuleId: R.Id, SeriesId, State: S.State, Since: S.Since, Version: 1 })
    .onConflictDoUpdate({
      target: [AlertStates.TenantId, AlertStates.RuleId, AlertStates.SeriesId],
      set: { State: S.State, Since: S.Since, Version: sql`${AlertStates.Version} + 1` },
      setWhere: sql`${AlertStates.Version} = ${Start.Version}`,
    }).returning({ Version: AlertStates.Version })
  if (Saved.length === 0) return "Conflict"
  for (const { Action, P } of Actions) {
    const Key = `Alert${Action}:${R.Id}:${SeriesId}:${P.At.toISOString()}`
    if (Action === "Open") await Tx.insert(Alerts).values({ TenantId, RuleId: R.Id, SeriesId, OpenedAt: P.At, OpenValue: P.Value }).onConflictDoNothing()
    else await Tx.update(Alerts).set({ ClosedAt: P.At }).where(and(eq(Alerts.TenantId, TenantId), eq(Alerts.RuleId, R.Id), eq(Alerts.SeriesId, SeriesId), isNull(Alerts.ClosedAt)))
    await EnqueueMany(Tx, TenantId, [{ Name: "NotifyAlert", Data: { RuleId: R.Id, SeriesId, Kind: Action }, DedupeKey: Key }])
  }
  return "Saved"
}
```

Tested: alternating 7.9 / 8.1 never fires; a single 25 spike stays `Pending`; 8.2 held five minutes opens and 6.9 closes; against Postgres 16 three parallel evaluations of one series gave one `Saved`, two `Conflict`, one open alert and one Outbox job, and a save with a stale `Version` returns `Conflict` and writes nothing. A missing state row is read as `{ State: "Ok", Since: null, Version: 0 }`; rows start at version 1, so a racing first insert also returns `Conflict`. `Points` are the batch's accepted points newer than the series' previous latest, sorted by `At`.

Other stacks: Grafana alerting has `for` and recovery thresholds for ops data, but tenant-owned rules, acknowledgements and per-tenant notification need this table design; Node-RED flows lack the one-open-alert guarantee.

## Verify

- [ ] `[M]` A test feeding 7.9 / 8.1 alternately for an hour produces zero alerts; 8.2 for five minutes produces exactly one.
- [ ] `[M]` Two parallel evaluations of one series leave one open alert and one notification.
- [ ] `[M]` A rule with `Clear` on the wrong side of `Trigger` is rejected.
- [ ] `[S]` Stopping a simulated sensor opens a `NoData` alert after 3 intervals and does not close the firing alert.
- [ ] `[S]` 500 simultaneous openings send one digest per tenant.
- [ ] `[A]` An unacknowledged critical alert escalates to the second person after M minutes, once.

## Pitfalls

- **One threshold for open and close** → alerts open and close every minute around the limit → separate `Clear` value.
- **Firing on the first breaching sample** → spikes and sensor glitches page people at night → `ForSeconds` on device time.
- **Writing the state on every point** → an UPDATE per reading on the hottest path → write only on transitions.
- **"Resolved" when data stops** → a dead sensor in a warm fridge reports all clear → no-data alerts; silence never resolves.

## Related

`domains/iot/telemetry-ingest.md` · `backend/reporting/time-series-rollups.md` · `quality/observability/alerting.md` · `domains/messaging/notifications.md` · `backend/workflows/notification-preferences.md` · `backend/reliability/background-jobs.md` · `backend/data/concurrency.md`
