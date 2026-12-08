# Heartbeat checks for scheduled jobs

- **Situation:** "how do I know the backup ran", a nightly job silently stopped weeks ago, the queue worker died but the site is up, setting up healthchecks.io / Better Stack / Uptime Kuma push monitors, too many false "job missing" alerts, one dashboard for every client's jobs.
- **Skip when:** writing the timer unit itself (`devops/cron-systemd-timers.md`) or the queue schedule and its period claim (`backend/workflows/scheduled-jobs.md`); this file is the heartbeat side of both. Uptime of the site: `devops/monitoring-logs.md`.
- **Decision:** every scheduled job (server timer or queue schedule) has its own check in an external heartbeat service, keyed by schedule and host, that expects a `start` ping and a result ping carrying the exit code; the check's schedule is the job's cron expression in the job's own zone with a grace of the job's normal duration plus margin, and a success ping is sent only after the job's work is committed and verified, never per tenant and never with customer data in it.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production job: one check per job, success ping after the work, alert to the owner's phone channel |
| Standard | Paying client: `start` + exit-code pings, cron schedule with zone, worker liveness check, naming convention, quarterly review of checks |
| Advanced | Many clients and hosts: self-hosted or team plan with per-client projects, check inventory kept in the repo and synced by script |

## Rules

### Minimum — always, never cut

- The heartbeat service runs outside every server it watches (SaaS, or self-hosted on a different provider); a monitor on the watched box dies with it.
- One check per job per host (`<client>-<host>-<job>`, e.g. `acme-prod1-pg-backup`). Staging and production never share a check.
- The success ping is the last step, after the work is committed and its own check passed (backup size and `pg_restore --list`, rows written); "the script reached the end" is not success.
- Ping URLs are secrets: anyone holding one can send fake successes and hide a failure. They come from root-owned files through `LoadCredential=` or from the encrypted settings store, never from the repo, unit `ExecStart` lines, logs or `curl` arguments (`ps` shows them).
- Ping bodies carry no customer data, tokens or full command output: at most the run's counts and duration. They leave for a third party.
- A ping that fails after the work is done is logged and does not mark the job failed; the missing ping already alerts if it was truly lost.

### Standard — adds

- Pings: `/start` before the work, then `/<exit code>` (`/0` success, anything else failure) so a failure alerts immediately instead of after the grace, and a run that hangs after `start` alerts when the grace runs out.
- The check's schedule is the same cron expression and zone as the job (`30 3 * * *` with `Africa/Cairo`, or UTC for server timers), not "every 24 hours": a period-based check drifts by an hour twice a year in Cairo.
- Grace = the job's usual duration plus 50% (minimum 15 minutes); `RandomizedDelaySec` and catch-up runs are added to it.
- Queue schedules ping from the dispatcher (one ping per schedule per period, after all per-tenant jobs are enqueued) and, for jobs with an expected finish, from a check that all `JobRuns` of the period are `Done`. Never one ping per tenant.
- A `Heartbeat.Worker` queue schedule every 5 minutes pings a worker check (period 5 minutes, grace 5 minutes), so a dead or stuck queue worker alerts even when the API is healthy.
- A run that exits because another instance holds the lock sends no ping at all (neither success nor failure).
- Alerts go to the one phone channel of `devops/monitoring-logs.md`, once, with a "resolved" message.

### Advanced — adds

- The list of checks (name, schedule, zone, grace, channel) is a file in the ops repo and synced through the service's API by a script; a job without a check fails the provisioning check.
- A quarterly review deletes checks of removed jobs and pauses those of decommissioned hosts.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Timer disabled during an incident and forgotten | No `start` or success ping arrives; the check alerts one grace period after the scheduled time |
| Job hangs after `/start` (stuck `pg_dump`) | The check goes down when the grace runs out after `start`; systemd's `TimeoutStartSec` kills the whole unit, wrapper included, so no `/<code>` ping is sent and the unit's `OnFailure=` alert fires too |
| Job exits 1 at 03:31 | `/1` ping alerts immediately, not 26 hours later |
| Daily job at 03:30 Cairo on the DST change day | The check uses the same cron and `Africa/Cairo` zone, so it expects 03:30 local on both sides of the change; no false alert, no missed one |
| Backup "succeeds" with a 0-byte dump | The script's size and `pg_restore --list` checks fail before the ping, so `/1` is sent instead of `/0` |
| Attacker who found a ping URL sends `/0` every night | URLs are only in root-owned credential files and the secret store; a leaked URL is replaced by a new check and the old one deleted the same day |
| Ping body would include the job's output with customer phone numbers | Only counts and duration are sent; the full log stays in journald on the server |
| Data at 100×: 10k tenants each with a nightly job | One ping per schedule per period from the dispatcher plus one completion check, so 2 pings a night, not 10,000 (which would hit the service's rate limits and flood alerts) |
| 40 client servers, 200 checks | Named `<client>-<host>-<job>`, grouped per client project, synced from the repo; one alert per check, never a group digest that hides a single failure |
| Twice / parallel: a manual run while the timer's run holds the lock | The second exits 0 with "already running" and sends no ping; the first run's pings alone decide the check |
| The heartbeat service itself is down | Pings fail, are logged, jobs continue; the service's own status page and a second uptime check on the site are the backstop |

## Example — Standard, systemd wrapper and Bun queue ping

```bash
#!/usr/bin/env bash
set -uo pipefail
Name="$1"; shift
[[ "$Name" =~ ^[a-z0-9-]{1,40}$ ]] || { echo "bad job name"; exit 2; }
exec 9>"/run/lock/hc-run-$Name.lock"
flock -n 9 || { echo "already running"; exit 0; }
Url=$(cat "$CREDENTIALS_DIRECTORY/heartbeat")
Ping() { printf 'url = "%s/%s"\n' "$Url" "$1" | curl -fsS -m 10 --retry 3 -o /dev/null -K - || echo "heartbeat ping $1 failed"; }
Ping start
"$@"
Code=$?
Ping "$Code"
exit "$Code"
```

```ini
[Unit]
OnFailure=notify-failure@%n.service

[Service]
Type=oneshot
User=postgres
TimeoutStartSec=2h
LoadCredential=heartbeat:/etc/app/heartbeat-pg-backup.url
ExecStart=/usr/local/sbin/hc-run pg-backup /usr/local/bin/pg-backup.sh
```

```ts
export async function PingHeartbeat(Key: "Worker" | "DailyReport", Result: "start" | number) {
  const Url = GetSetting(`Heartbeat.${Key}`)
  if (!Url) return
  try {
    await fetch(`${Url}/${Result}`, { method: "POST", signal: AbortSignal.timeout(5_000) })
  } catch {
    Log.warn({ Heartbeat: Key }, "heartbeat ping failed")
  }
}

export async function StartHeartbeatSchedules() {
  await Boss.createQueue("Heartbeat.Worker", { policy: "singleton" })
  await Boss.schedule("Heartbeat.Worker", "*/5 * * * *", {}, { tz: "UTC" })
  await Boss.work("Heartbeat.Worker", async () => PingHeartbeat("Worker", 0))
}
```

`hc-run` replaces the per-script heartbeat line of `devops/cron-systemd-timers.md` when you want `start` and exit-code pings; its lock file is `hc-run-<name>.lock`, separate from the script's own `flock` (on Ubuntu `/var/lock` is `/run/lock`, so reusing the script's lock name would make the inner script see "already running" and report a success that did nothing). Paths `/start` and `/<0-255>` are healthchecks.io's ping API; Better Stack and Uptime Kuma push monitors take a plain success URL, so send only the final ping there. `Heartbeat.Worker` and `Heartbeat.DailyReport` are registry keys with `IsSecret: true` (`Stacks/Database.md` §1), so `GetSetting` returns the decrypted URL from the in-memory snapshot and the admin API never shows it; the dispatcher of `backend/workflows/scheduled-jobs.md` calls `PingHeartbeat("DailyReport", 0)` after its last chunk is enqueued, outside any transaction.

## Verify

- [ ] `[M]` Every `systemctl list-timers` entry and every `Boss.schedule` has a check named for its host and job.
- [ ] `[M]` `grep -r hc-ping /etc/systemd /srv/app/current` finds no ping URL; `ps aux` during a run shows none.
- [ ] `[S]` Make a staging job exit 1: the alert arrives within a minute; stop the worker unit: the worker check alerts within 10 minutes.
- [ ] `[S]` Run the job twice in parallel: one run's pings only.
- [ ] `[A]` The sync script reports no check missing and no orphan check.

## Pitfalls

- **Ping as the first line of the script** → "success" while the work failed → ping last, after verification.
- **Fixed 24-hour period for a Cairo-time job** → false alert or a missed day at each DST change → cron schedule with zone.
- **Ping URL in `ExecStart` or a `curl` argument** → visible to every local user → credential file and `curl -K -`.
- **One ping per tenant job** → rate limits and noise → one per schedule per period.

## Related

`devops/cron-systemd-timers.md` · `backend/workflows/scheduled-jobs.md` · `devops/monitoring-logs.md` · `quality/observability/alerting.md` · `devops/backups-restore.md` · `security/secrets.md`
