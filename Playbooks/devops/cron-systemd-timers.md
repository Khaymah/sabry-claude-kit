# Server scheduled scripts (systemd timers)

- **Situation:** "run the backup every night", `crontab -e` on the server, the monitor script every 5 minutes, delete old releases or temp files, a script that silently stopped running weeks ago, "the cleanup ran twice and overlapped".
- **Skip when:** the schedule is business logic (daily report at 8 am, reminders, expiring reservations, monthly invoices): that is a queue cron inside the app (`backend/workflows/scheduled-jobs.md`), never a server timer calling an HTTP endpoint.
- **Decision:** every server-level periodic script is a systemd `.timer` plus a `Type=oneshot` `.service`, run as the least-privileged user that can do the job, with `Persistent=true`, a start timeout, a `flock`, a success heartbeat to an outside monitor and an `OnFailure` alert; times are written in UTC unless the job is tied to local business hours, and then with an explicit `Africa/Cairo` zone.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any script that must run on a schedule: timer + oneshot, absolute paths, journald output |
| Standard | Production: `OnFailure` alert, success heartbeat, `flock`, timeout, least-privilege user, scripts in the repo |
| Advanced | Several servers: timers deployed by the provisioning script, one heartbeat per host and job, randomized start |

## Rules

### Minimum — always, never cut

- No user crontabs. A timer shows in `systemctl list-timers` with last and next run, logs to the journal, and its failures can trigger units.
- The service is `Type=oneshot` with `TimeoutStartSec` set (for oneshot the default is no timeout, so a hung `pg_dump` blocks every later run).
- Absolute paths everywhere; the unit has no login shell `PATH` or `.bashrc`.
- `Persistent=true` on daily and weekly timers so a run missed during a reboot happens at boot.
- The script runs as the least-privileged user that works (`postgres` for dumps, `app` for app cleanups). A script run by root lives in a root-owned directory with mode `755` or tighter; a root job that executes a file `app` or `deploy` can write is a privilege escalation.
- Secrets come from root-owned files (`LoadCredential=` or `EnvironmentFile=` with mode `600`), never from arguments on the `ExecStart` line, which `ps` shows to every user.
- Script inputs are bounded: retention days and paths come from constants in the script, and any `rm`/`find -delete` target is checked to be under the expected prefix before deleting.

### Standard — adds

- `OnFailure=notify-failure@%n.service` (`devops/process-manager-systemd.md`) alerts on a non-zero exit or a timeout.
- The last line of a successful run pings an outside heartbeat (healthchecks.io style) with a grace window of one period plus margin; silence alerts, which catches a disabled timer or a dead server.
- `flock -n /run/lock/<job>.lock` at the top: a manual run while the timer fires exits 0 with "already running" in the log. systemd itself never starts a second instance of a still-running service from the timer.
- Times in UTC (`OnCalendar=*-*-* 01:30:00 UTC`). When a job must follow Cairo business hours, write the zone (`OnCalendar=*-*-* 03:30:00 Africa/Cairo`) and pick a time outside 23:00–01:00 local, the hours Egypt's DST switch skips or repeats.
- `RandomizedDelaySec=` on jobs that hit a shared bucket or API, so many hosts do not start at the same second.
- `Nice=10` and `IOSchedulingClass=idle` on cleanup and backup jobs so they do not slow the app.
- Unit files and scripts live in the repo (`ops/systemd/`) and are installed by the provisioning script; the server is never the only copy.

### Advanced — adds

- One heartbeat check per host and job; a dashboard of the last success per job.
- Jobs that must run on exactly one of several servers move into the app's queue cron, or take a Postgres advisory lock.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server was off at 01:30 UTC | `Persistent=true` runs the job once at boot; it does not run once per missed day |
| Previous night's backup still running at the next trigger | The timer does not start a second instance; the hung run is killed by `TimeoutStartSec` and `OnFailure` alerts |
| Job scheduled at `00:30 Africa/Cairo` on the night DST starts | That local time does not exist; avoided by the rule above, or written in UTC |
| Someone disables the timer during an incident and forgets | The outside heartbeat alerts after one missed period plus grace |
| Attacker with `app` access edits a script that root's timer runs | Not possible: root jobs run root-owned files in root-owned directories; `stat -c '%U %a'` is checked in Verify |
| Cleanup variable empty (`rm -rf "$Dir/"*` with `Dir` unset) | `set -euo pipefail` aborts on the unset variable, and the prefix check refuses any path outside `/srv/app/` |
| Data at 100×: 5 million temp files to prune | A `systemd-tmpfiles` age rule (`d /srv/app/shared/tmp 0750 app app 1d`) or `find /srv/app/shared/tmp -xdev -type f -mmin +1440 -delete` run as `app` under `ionice -c3`; no shell glob (argument list overflow), no `ls` loop |
| Twice / parallel: a manual run and the timer at the same time | `flock -n` lets one run; the other logs "already running" and exits 0, so no false alert |
| A "cron" that curls `https://site/internal/run-reports` | Moved to the queue cron; an HTTP trigger is callable by anyone who finds it and runs again on every retry |
| The same timer installed on staging and production | Each host pings its own heartbeat URL; staging never pushes to the production bucket (separate credentials) |

## Example — Standard, nightly cleanup

```ini
[Unit]
Description=Prune old releases and temp files
OnFailure=notify-failure@%n.service

[Service]
Type=oneshot
User=deploy
TimeoutStartSec=30min
LoadCredential=heartbeat:/etc/app/heartbeat-prune.url
Nice=10
IOSchedulingClass=idle
ExecStart=/usr/local/sbin/app-prune
```

```ini
[Unit]
Description=Nightly prune

[Timer]
OnCalendar=*-*-* 01:30:00 UTC
Persistent=true
RandomizedDelaySec=10min

[Install]
WantedBy=timers.target
```

```bash
#!/usr/bin/env bash
set -euo pipefail
exec 9>/run/lock/app-prune.lock
flock -n 9 || { echo "already running"; exit 0; }
Root=/srv/app
Live=$(readlink -e "$Root/slots/3000"; readlink -e "$Root/slots/3001"; readlink -e "$Root/current")
ls -1dt "$Root"/releases/* | tail -n +6 | while read -r Dir; do
  case "$Dir" in "$Root"/releases/*) ;; *) exit 1 ;; esac
  grep -qxF "$Dir" <<<"$Live" || rm -rf -- "$Dir"
done
printf 'url = "%s"\n' "$(cat "$CREDENTIALS_DIRECTORY/heartbeat")" | curl -fsS -m 10 --retry 3 -o /dev/null -K -
```

`/run/lock` must be writable by the job's user (it is on Ubuntu, mode `1777`). The prune skips whatever either slot or the worker's `current` link points at, so it never deletes a live, rollback or worker release; `readlink -e` fails on a missing link, so the script aborts instead of pruning with an empty skip list. The heartbeat URL is a secret: `LoadCredential` hands the root-owned file to `deploy` without making it readable on disk, and `curl -K -` reads it from stdin, because a URL passed as an argument shows in `ps` to every local user (`devops/cron-heartbeat-monitoring.md`). App temp files are owned by `app`, so `deploy` does not delete them: `/etc/tmpfiles.d/app.conf` with `d /srv/app/shared/tmp 0750 app app 1d` lets the built-in `systemd-tmpfiles-clean.timer` age them out. Enable with `systemctl enable --now app-prune.timer`.

## Verify

- [ ] `[M]` `systemctl list-timers` shows every server job with a next run; `crontab -l` for root, `deploy` and `app` is empty.
- [ ] `[M]` `systemctl start app-prune.service` succeeds and `journalctl -u app-prune` shows its output.
- [ ] `[S]` Make the script exit 1 on staging: one alert arrives; disable the timer for a day: the heartbeat alert arrives.
- [ ] `[S]` Run it twice in parallel: one logs "already running", both exit 0.
- [ ] `[S]` `stat -c '%U %a' /usr/local/sbin/*` shows `root` and no group or world write for every root-run script.
- [ ] `[A]` Each host has its own heartbeat check per job.

## Pitfalls

- **Oneshot with no `TimeoutStartSec`** → a hung run blocks the job forever, silently → set a timeout.
- **Schedules in local time near midnight** → skipped or doubled on DST nights → UTC or a safe local hour.
- **Business schedules in server cron calling the API** → no retries, no idempotency, callable from outside → queue cron.
- **Only alerting on failure** → a timer that never runs never fails → success heartbeat.

## Related

`backend/workflows/scheduled-jobs.md` · `devops/process-manager-systemd.md` · `devops/backups-restore.md` · `devops/monitoring-logs.md` · `backend/data/time-zones.md`
