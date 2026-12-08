# Single runner (leader election)

- **Situation:** "this loop must run on one server only", a provider allows one connection (a WhatsApp Web session, an IMAP idle, a market-data socket), polling an external API every 10 s, a `LISTEN` consumer that must not run twice, "after deploy the poller ran twice", blue/green leaving both releases running for a minute.
- **Skip when:** the work is periodic and short: a queue schedule with policy `singleton` or `stately` already gives one run at a time (`backend/workflows/scheduled-jobs.md`). One-off mutual exclusion for a task: `backend/reliability/distributed-locks.md`. A server script: `devops/cron-systemd-timers.md`.
- **Decision:** every instance runs a small elector that tries to hold the `Leases` row `Leader:<Role>` (lifetime 30 s, renewed every 10 s, database clock, increasing `Token`); only the holder starts the loop, it stops the loop the moment a renewal fails, and every write the loop makes checks the token in its own transaction. Role names and timings are defaults when the project has none; an orchestrator's own election (Kubernetes `Lease`) wins where the project runs on one. Stopping on a failed renewal and the token check on writes are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One VPS: still elect, because blue/green and restarts overlap two processes |
| Standard | Several instances or a loop that writes business data: token-checked writes, handover on shutdown |
| Advanced | Several leader roles spread across instances, leadership metrics and alerts |

## Rules

### Minimum — always, never cut

- Never rely on "we only run one instance": a deploy (`devops/deploy-zero-downtime.md`), a manual restart or a second worker service starts a second copy.
- Leadership is a row in `Leases` (`backend/reliability/distributed-locks.md`) with the platform `TenantId` and `Name = 'Leader:<Role>'`; acquire and renew compare with the database's `now()`.
- The loop starts only after `AcquireLease` returns a token and stops before the next step when `RenewLease` returns false or throws; a database outage therefore stops the leader too.
- Renewal runs on its own timer, never inside the loop's slow step, so a long provider call cannot let the lease lapse unnoticed; each loop step is shorter than the lease lifetime, or checks `IsLeader()` between items.
- The loop's work is idempotent per item (provider message id, page cursor), so a handover that repeats the last step is harmless.

### Standard — adds

- Writes made by the leader run `AssertLease(Tx, Lease)` first in the same transaction (`FOR SHARE` on the lease row): a leader that froze and lost the lease cannot write after its successor started.
- Followers retry acquisition every 10–12 s (a random period per instance); takeover after a crash is at most lifetime + one retry (≈ 40 s). If that gap is too long for the role, shorten both, never below 3× the renewal interval.
- On `SIGTERM` the leader stops the loop, waits for the current step, then releases (`"ExpiresAt" = now()`), so the new release takes over within one retry instead of a full lifetime (`quality/reliability/graceful-shutdown.md`).
- Each instance exposes `IsLeader` and the role in `/ready` details and logs every acquire and loss with the token.
- The loop's own cursor (last processed id, provider page token) is stored in a row, not memory, so the next leader resumes where the last one stopped.

### Advanced — adds

- Several roles (`Leader:WhatsAppSession`, `Leader:BankPoller`) are separate rows, so they can land on different instances.
- Metrics: leader changes per hour, seconds without a leader per role; alert when a role has no leader for 2 minutes or changes more than 6 times an hour.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Blue/green deploy: old and new releases both running for 60 s | The old release holds the lease; the new one stays follower until the old one releases on `SIGTERM`, then takes over within ~10 s; never two pollers |
| Leader process killed with `SIGKILL` | No release; the lease expires after 30 s and a follower takes over with a higher token, resuming from the stored cursor |
| Leader loses its database connection but keeps its provider socket | Renewal throws; the leader closes the socket and stops; the successor reconnects |
| Leader's event loop blocked for 45 s by a CPU-heavy step | The lease lapses and a follower takes over; the old leader's next write fails `AssertLease` with `LEASE_LOST` and it stops |
| Network split: the leader still reaches the provider but not the database | It cannot renew, so it stops within one renewal interval; the provider sees one session at a time with at most a short gap |
| Two servers with clocks 3 minutes apart | No effect: all comparisons use the database clock |
| A user or tenant action tries to trigger the leader-only loop ("Sync bank now") | It enqueues a job or sets a flag row the leader reads; the request never starts a second loop; another tenant's account id → `404` before anything is queued |
| Old rows: a lease row left from a removed role | Harmless; a cleanup migration deletes roles no code uses |
| Data at 100×: 40 instances, 5 roles | 200 acquire attempts per 10 s on 5 primary-key rows and 5 renewals: negligible; jitter stops all followers retrying in the same second |
| Twice / parallel: two followers try to take an expired lease at once | The conditional upsert lets one win; the other gets no token and stays follower |

## Example — Standard, Bun + Drizzle

```ts
export function RunAsLeader(Role: string, Loop: (Ctx: { Lease: TLease; Signal: AbortSignal }) => Promise<void>) {
  const Owner = `${hostname()}:${process.pid}:${crypto.randomUUID()}`
  let Stopping = false
  let Busy = false
  let Current: { Lease: TLease; Abort: AbortController; Done: Promise<void> } | null = null
  let Draining: Promise<void> | null = null

  function Drop() {
    if (!Current) return
    Current.Abort.abort()
    Draining = Current.Done.finally(() => { Draining = null })
    Current = null
  }

  async function Tick() {
    if (Stopping || Busy || Draining) return
    Busy = true
    try {
      if (Current) {
        if (await RenewLease(Current.Lease)) return
        Logger.warn({ Role, Token: Current.Lease.Token }, "leadership lost")
        return Drop()
      }
      const Lease = await AcquireLease(PlatformTenantId, `Leader:${Role}`, Owner)
      if (!Lease) return
      Logger.info({ Role, Token: Lease.Token }, "leadership acquired")
      const Abort = new AbortController()
      const Done = Loop({ Lease, Signal: Abort.signal })
        .catch((Err) => Logger.error({ Role, Code: PgCode(Err) ?? (Err as Error).name }, "leader loop failed"))
        .finally(() => { if (Current?.Lease === Lease) { Current = null; void ReleaseLease(Lease) } })
      Current = { Lease, Abort, Done }
    } catch (Err) {
      Logger.error({ Role, Code: PgCode(Err) ?? (Err as Error).name }, "leader tick failed")
      Drop()
    } finally {
      Busy = false
    }
  }

  const Timer = setInterval(Tick, 10_000 + Math.floor(Math.random() * 2_000))
  void Tick()

  return async function Stop() {
    Stopping = true
    clearInterval(Timer)
    const Last = Current
    Drop()
    await Draining
    if (Last) await ReleaseLease(Last.Lease)
  }
}
```

The loop checks `Signal.aborted` between items and passes `Signal` to `fetch`; each item's write runs `AssertLease(Tx, Lease)` first. `Busy` stops a slow tick from overlapping the next; `Draining` stops this instance from taking the lease again until its aborted loop has finished, so one process never runs two loops; a loop that ends or crashes releases the lease so another instance can lead. Errors are logged by code (`PgCode`, `backend/data/advisory-locks.md`), never as the raw Drizzle error, whose message carries the SQL and its parameters. `setInterval` here is a renewal heartbeat, not scheduled business work; the business work itself belongs to the loop. `Stop` is called from the shutdown handler.

Other stacks: Kubernetes `coordination.k8s.io` `Lease` with client-go `leaderelection` (still check the token before writes); Laravel `onOneServer()` for scheduled commands only.

## Verify

- [ ] `[M]` Start two instances: logs show one `leadership acquired`; the provider sees one connection.
- [ ] `[M]` `kill -9` the leader: another instance acquires within 40 s with a higher token.
- [ ] `[S]` A deploy switch hands over within ~10 s with no overlap in the loop's logs.
- [ ] `[S]` Pause the leader (`kill -STOP`) for 60 s, then resume: its next write fails with `LEASE_LOST` and it stops.
- [ ] `[A]` Removing every instance but one raises no "no leader" alert; stopping all raises one within 2 minutes.

## Pitfalls

- **An env var `IS_LEADER=true` on one server** → two leaders during deploys, none after that server dies → elected lease.
- **Renewing inside the loop after each item** → one slow item lets the lease lapse while the loop keeps going → separate renewal timer plus the abort signal.
- **Session advisory lock as leadership on a pooled client** → the pool reconnects silently and leadership is lost without notice → lease row; the reserved direct connection of `backend/data/advisory-locks.md` elects a leader but gives no token, so use it only when the leader's writes need no fencing.

## Related

`backend/reliability/distributed-locks.md` · `backend/workflows/scheduled-jobs.md` · `devops/deploy-zero-downtime.md` · `quality/reliability/graceful-shutdown.md` · `backend/reliability/clock-skew.md`
