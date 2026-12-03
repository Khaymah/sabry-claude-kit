# ISP subscriptions and data quota

- **Situation:** a local internet provider (WISP, FTTH or building network on MikroTik or another NAS with FreeRADIUS): speed plans with a monthly GB quota (باقة ١٤٠ جيجا), fair-usage throttle after the quota (السرعة تقل بعد الباقة), add-on GB packs, renewal by card or payment, usage shown in the customer portal, RADIUS accounting, "the usage counter jumped to 4 GB", "he finished his quota but still runs at full speed", one account shared on two routers.
- **Skip when:** billing a SaaS by usage events (`domains/saas/usage-metering.md`); a telecom's own OCS/PCRF owns charging and we only display it; the plan has no quota and no speed control (plain `domains/billing/subscriptions.md`).
- **Decision:** the subscription and its renewals follow `domains/billing/subscriptions.md`; each cycle is a `QuotaCycles` row (unique `(TenantId, SubscriberId, CycleStart)`) holding `QuotaBytes`, `UsedBytes` and `State` (`Normal`, `Throttled`, `Blocked`); RADIUS accounting packets add only the forward delta of each session's cumulative counters (`Gigawords × 2^32 + Octets`) to the cycle open at the time the packet is received, and crossing the quota flips `State` with one guarded `UPDATE … WHERE "State" = 'Normal'` that enqueues one CoA to apply the throttled speed. Plan sizes, speeds, FUP behaviour and codes are defaults when the project has none; counters that never go backwards, one state change per cycle, the tenant filter and per-NAS secrets are absolute. Operating or reselling internet service in Egypt needs NTRA licensing: confirm with the owner's lawyer.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Speed plans without quota; RADIUS authorises by plan |
| Standard | Monthly quota, FUP throttle, add-on packs, portal usage, prepaid renewal by voucher |
| Advanced | Tens of thousands of subscribers, several NAS vendors, rollover GB, night-free windows, usage reports to the regulator |

## Rules

### Minimum — always, never cut

- Bytes are `bigint` everywhere; a marketed "GB" is 10^9 bytes unless the owner states GiB, and the portal shows the same unit the plan was sold in.
- A session's usage is `(Acct-Input-Gigawords << 32) + Acct-Input-Octets` plus the same for output (RFC 2869; confirm your NAS model sends the Gigawords attributes); counters are cumulative since the session started, so usage is the delta from the last stored value, never the packet's value added again.
- `RadiusSessions (TenantId, NasId, AcctSessionId, SubscriberId, StartedAt, LastBytes, LastUpdateAt, StoppedAt)` unique `(TenantId, NasId, AcctSessionId)`; the row is locked, the delta computed, `LastBytes` only moves forward. A retransmitted or reordered packet adds zero.
- Each NAS is registered with its own RADIUS shared secret (`security/secrets.md`) and source IP; packets from an unknown NAS are dropped; the subscriber comes from the authenticated session, never from a packet field the user controls.
- Access-Accept returns the speed for the cycle's current `State` (for MikroTik the `Mikrotik-Rate-Limit` attribute); a subscriber without an open cycle or with `Blocked` gets Access-Reject.
- Every portal and admin query filters `TenantId`; a subscriber sees only his own usage; another subscriber's id is `404 SUBSCRIBER_NOT_FOUND`.

### Standard — adds

- Cycle usage is `UPDATE "QuotaCycles" SET "UsedBytes" = "UsedBytes" + $delta WHERE … "CycleStart" <= $received AND "CycleEnd" > $received RETURNING`, in the same transaction as the session update; crossing `QuotaBytes` runs the guarded flip, which writes one Outbox job (`backend/reliability/background-jobs.md`) for the CoA.
- CoA and Disconnect-Request (RFC 5176, UDP 3799) are sent by the job after commit, retried with backoff while the session lives; confirm that your NAS model and version accept a rate change by CoA (some answer CoA-NAK), and on a NAK send Disconnect-Request so the next login gets the new speed; if the NAS never answers, the next re-authentication applies the new speed, and `Session-Timeout` (default 24 h) bounds the wait.
- Warnings at 80% and 100% use `backend/reliability/quotas-soft-limits.md` (one notice per threshold per cycle).
- Add-on packs are `QuotaAddOns (TenantId, CycleId, Bytes, PaymentId)` unique per payment; buying one adds its bytes to `QuotaBytes` with a relative update and, if usage is now below quota, flips `Throttled → Normal` with a guarded update and one CoA.
- Renewal creates the next `QuotaCycles` row (never resets `UsedBytes` in place); session baselines are not reset, so only deltas received after `CycleStart` count in the new cycle. Prepaid renewal by card goes through `domains/utilities/prepaid-recharge-vouchers.md`; postpaid through `domains/utilities/postpaid-billing-cycles.md`.
- `Acct-Interim-Interval` is set (default 600 s); a session with no update for 3 intervals is closed by a job (`StoppedAt` set), so a lost Stop never blocks a new login when `Simultaneous-Use` is 1.
- One login per account (`Simultaneous-Use := 1` or the plan's number); a second router gets Access-Reject while the first session is live.

### Advanced — adds

- Free-night windows: deltas received inside the plan's window (tenant-local time, `backend/data/time-zones.md`) go to a separate `FreeBytes` column; the interim interval limits how much traffic lands on the wrong side of the edge.
- Rollover of unused GB into the next cycle is an add-on row created at renewal with its own expiry, never a bigger `QuotaBytes`.
- Raw accounting packets kept in a time-partitioned table for disputes (`backend/data/partitioning-time-series.md`), retained per the regulator's rule.

## Edge cases

| Case | Expected behaviour |
|---|---|
| NAS retransmits the same Interim-Update | Delta 0: `LastBytes` unchanged, `UsedBytes` unchanged |
| Interim arrives after a later one (counters lower) | Delta 0; counters never move back |
| Session passes 4 GB: Gigawords 1, Octets 100 | Counted as 4,294,967,396 bytes, not 100 |
| Interim-Update for a session whose Start was lost | Session row created with baseline 0: the whole counter is this session's usage, counted once |
| Session open across midnight when the new cycle starts | Old cycle got the deltas received before `CycleStart`; the new cycle counts only later deltas; nothing double-counted |
| Twice / parallel: interims from two sessions cross the quota at the same moment | The cycle row serialises the increments; the guarded flip succeeds once: one `Throttled` state, one CoA job |
| NAS unreachable for the CoA | Job retries; the subscriber keeps full speed until the next re-auth or `Session-Timeout`; never marked as applied without an ACK |
| Customer buys a 20 GB add-on while throttled | Bytes added; state back to `Normal`; one CoA restores the speed |
| Usage arrives with no open cycle (prepaid expired) | No cycle matches: the session baseline moves, nothing is charged; the expiry job that closed the cycle already queued a Disconnect-Request, and the next login gets Access-Reject |
| Accounting packet from an unregistered IP, or with a wrong shared secret | Dropped by FreeRADIUS before our API; counted in a security metric |
| Data at 100×: 200,000 subscribers, interim every 10 min (≈330 packets/s) | Per packet: one insert-or-nothing, one locked read and two updates, all on unique keys; HOT-friendly (no index on `LastBytes`, `LastUpdateAt` or `UsedBytes`); portal reads the cycle row, never sums packets |
| Renewal job runs twice for one subscriber | Unique `(TenantId, SubscriberId, CycleStart)`: one new cycle |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Total = (P: TAcct) => (P.InGigawords << 32n) + P.InOctets + (P.OutGigawords << 32n) + P.OutOctets

export async function ApplyAccounting(Tx: TTx, P: TAcct) {
  const Bytes = Total(P)
  await Tx.insert(RadiusSessions).values({ TenantId: P.TenantId, NasId: P.NasId, AcctSessionId: P.AcctSessionId, SubscriberId: P.SubscriberId, StartedAt: P.ReceivedAt, LastBytes: 0n, LastUpdateAt: P.ReceivedAt })
    .onConflictDoNothing()
  const [S] = await Tx.select({ Id: RadiusSessions.Id, LastBytes: RadiusSessions.LastBytes }).from(RadiusSessions)
    .where(and(eq(RadiusSessions.TenantId, P.TenantId), eq(RadiusSessions.NasId, P.NasId), eq(RadiusSessions.AcctSessionId, P.AcctSessionId)))
    .for("update")
  const Delta = Bytes > S.LastBytes ? Bytes - S.LastBytes : 0n
  await Tx.update(RadiusSessions).set({ LastBytes: Delta > 0n ? Bytes : S.LastBytes, LastUpdateAt: P.ReceivedAt, StoppedAt: P.Kind === "Stop" ? P.ReceivedAt : undefined })
    .where(and(eq(RadiusSessions.TenantId, P.TenantId), eq(RadiusSessions.Id, S.Id)))
  if (Delta === 0n) return
  const [C] = await Tx.update(QuotaCycles).set({ UsedBytes: sql`${QuotaCycles.UsedBytes} + ${Delta}` })
    .where(and(eq(QuotaCycles.TenantId, P.TenantId), eq(QuotaCycles.SubscriberId, P.SubscriberId), lte(QuotaCycles.CycleStart, P.ReceivedAt), gt(QuotaCycles.CycleEnd, P.ReceivedAt)))
    .returning({ Id: QuotaCycles.Id, UsedBytes: QuotaCycles.UsedBytes, QuotaBytes: QuotaCycles.QuotaBytes })
  if (!C || C.UsedBytes < C.QuotaBytes) return
  const [Flip] = await Tx.update(QuotaCycles).set({ State: "Throttled" })
    .where(and(eq(QuotaCycles.TenantId, P.TenantId), eq(QuotaCycles.Id, C.Id), eq(QuotaCycles.State, "Normal")))
    .returning({ Id: QuotaCycles.Id })
  if (Flip) await Enqueue(Tx, P.TenantId, "SendCoaThrottle", { SubscriberId: P.SubscriberId, CycleId: C.Id })
}
```

Run against Postgres 16: a retransmit and an older packet add nothing, Gigawords 1 + Octets 100 counts 4,294,967,396 bytes, and two sessions crossing the quota in parallel produce one `Throttled` flip and one job. FreeRADIUS calls this through `rlm_rest` (or our accounting endpoint behind it) after it has verified the NAS secret; `TenantId`, `NasId` and `SubscriberId` come from the registered NAS and the authenticated user name. `ReceivedAt` is the server's clock, not the NAS's `Event-Timestamp`.

Other stacks: FreeRADIUS `rlm_sql` with the same delta logic in a stored procedure; the `daloRADIUS` schema works if the delta rule is added.

## Verify

- [ ] `[M]` Replaying an accounting packet three times leaves `UsedBytes` unchanged after the first.
- [ ] `[M]` A session above 4 GB is counted with Gigawords; the portal total equals the sum of session deltas.
- [ ] `[S]` Crossing the quota from two sessions at once produces exactly one CoA job.
- [ ] `[S]` After renewal at midnight, a session that stayed open adds only post-midnight bytes to the new cycle.
- [ ] `[A]` Bytes inside the free-night window never count toward the quota.

## Pitfalls

- **Adding `Acct-Input-Octets` from every interim** → usage multiplied by the number of updates → delta from the stored counter.
- **Ignoring Gigawords** → heavy users wrap at 4 GB and look idle → combine the two attributes.
- **Resetting `UsedBytes` and session baselines at renewal** → open sessions' whole history lands in the new cycle → new cycle row, baselines kept.
- **Throttling by a cron that scans all subscribers** → minutes of free overuse and a CoA storm → flip on the packet that crosses.

## Related

`domains/billing/subscriptions.md` · `backend/reliability/quotas-soft-limits.md` · `domains/utilities/prepaid-recharge-vouchers.md` · `domains/utilities/postpaid-billing-cycles.md` · `domains/saas/usage-metering.md` · `backend/reliability/background-jobs.md` · `security/secrets.md`
