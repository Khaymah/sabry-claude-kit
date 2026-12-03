# Zero-downtime deploy on one VPS

- **Situation:** "deploy without users seeing errors", restart drops requests, "roll back the last deploy", a migration must run during a release, a release script for a Bun app on systemd.
- **Skip when:** an internal tool where 10 seconds of downtime at night is acceptable; or a platform (PaaS, Kubernetes) already does rolling releases.
- **Decision:** blue/green on one VPS: every release is its own directory, two instances of one systemd template unit on ports 3000 and 3001, Nginx points at the live one; the new release starts on the idle port, passes its health check, then Nginx is reloaded to switch. Rollback is the same switch back to the previous directory.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Release directories, health check, previous release kept, `systemctl restart` in a quiet moment |
| Standard | Production with users all day: blue/green ports, switch after health check, automatic rollback on failure |
| Advanced | Long-lived connections or SLA: drain websockets, socket handoff, canary percentage |

## Rules

### Minimum — always, never cut

- Each release is `/srv/app/releases/<UTC timestamp or git sha>` with its built output, `package.json`, migrations and production dependencies (unpacked from CI's `release.tgz`); `/srv/app/slots/3000` and `/srv/app/slots/3001` are symlinks, one per port, each pointing at the release that instance runs. Never build or `git pull` in place.
- Keep the last 5 releases; delete older ones only after the new release is healthy.
- Shared state lives outside releases: `.env` in `/etc/app/app.env` (mode `600`, read by systemd `EnvironmentFile`), uploads in `/srv/app/shared/uploads`, never inside a release directory.
- The service exposes `GET /health` (liveness, touches nothing) and `GET /ready` (readiness, runs `SELECT 1`) (`quality/observability/health-checks.md`). The deploy waits for `/ready` on the new instance; a deploy that cannot pass it does not switch.
- Repoint a slot atomically: `ln -sfn <dir> <slot>.tmp && mv -Tf <slot>.tmp <slot>`. A plain `ln -sfn` on the live name is not atomic.
- Migrations run before the switch, from the new release, with a lock so two deploys cannot run them together; the old release must keep working on the migrated schema (below).
- Bun handles `SIGTERM`: stop accepting, finish in-flight requests, close the pool, exit; systemd `TimeoutStopSec=30`.

### Standard — adds

- One template unit `app@.service` (`%i` is the port); only one of `app@3000` and `app@3001` is live. The idle one is started with the new release path, checked on `127.0.0.1:<port>/ready`, then Nginx's included file `/etc/nginx/app-live/live.inc` (directory owned by `deploy`) is rewritten to the new port and `nginx -s reload` runs (reload keeps old workers until their requests finish).
- Stop the old instance only after the new one has served traffic for 10 seconds with no `5xx`; keep it stopped, not removed, so rollback is a start.
- Expand/contract migrations: release N adds (nullable column, new table, new index `CONCURRENTLY`); release N+1 stops using the old shape; release N+2 drops it. A migration never renames, drops, or adds `NOT NULL` without a default in the same release that needs it (`backend/data/migrations.md`).
- Rollback = start the previous slot (it still points at the previous release), point Nginx at its port. It never runs a down-migration against production data.
- The deploy script exits non-zero on any failed step and leaves the live instance untouched. The CI job fails, the old release keeps serving.
- Background jobs (`backend/reliability/background-jobs.md`) survive two versions running together: job payloads stay readable by both, and a worker finishing mid-switch holds its advisory lock until done.

### Advanced — adds

- Websockets: before stopping the old instance, send a close with a "reconnect" code and wait up to 30 s; clients reconnect with backoff to the new instance.
- Socket handoff (systemd socket activation, `Accept=no`) when ports are inconvenient: the socket stays open across restarts, requests queue instead of failing.
- Canary: Nginx `split_clients` sends 5% of traffic to the new port for 10 minutes before the full switch.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New release crashes at boot | `systemctl` shows failed on the idle port, health check never passes, the script aborts, Nginx never moved |
| Health passes but the first real request fails (missing env var used lazily) | The script re-checks the new instance 10 s after the switch and points Nginx back at the old one if it fails; the old instance is stopped only after that check (an error-rate check over those 10 s is the Advanced version) |
| Release name with `../` or shell characters | `deploy-entry` accepts only a 40-character hex SHA (`devops/ci-cd.md`); anything else exits before the script runs |
| Migration adds `NOT NULL` column while old release still inserts | Old release's insert fails; so the column is nullable or has a default until release N+1 has fully replaced N |
| Migration locks a big table | `SET lock_timeout = '3s'`; the deploy fails fast and retries instead of freezing all queries; index with `CONCURRENTLY` |
| Data at 100×: 100× rows in the migrated table | Backfill in batches of 5,000 outside the deploy as a job; the deploy only adds the empty column |
| Twice / parallel: two deploys at once | `flock /var/lock/app-deploy.lock` makes the second one exit with a clear message |
| Rollback after a migration already ran | Old release must work on the new schema (expand step); if it does not, the migration was not safe to ship and the fix is forward |
| Disk almost full during a deploy | Check `df` for the releases volume before building; the deploy aborts below 2 GB free |
| Time of deploy | Not between 09:00 and 17:00 Africa/Cairo on a trading day for a shop, unless the flow is blue/green and verified |

## Example — Standard, systemd + bash

```ini
[Unit]
Description=App on port %i
After=network.target postgresql.service

[Service]
User=app
WorkingDirectory=/srv/app/slots/%i
EnvironmentFile=/etc/app/app.env
Environment=PORT=%i
ExecStart=/usr/local/bin/bun run dist/server.js
Restart=on-failure
TimeoutStopSec=30
KillSignal=SIGTERM
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/srv/app/shared

[Install]
WantedBy=multi-user.target
```

```bash
set -euo pipefail
Release="$1"
Root=/srv/app
exec 9>/var/lock/app-deploy.lock
flock -n 9 || { echo "deploy already running"; exit 1; }

Live=$(cat $Root/live-port)
if [ "$Live" = "3000" ]; then Idle=3001; else Idle=3000; fi
cd "$Root/releases/$Release"
bun run db:migrate
ln -sfn "$Root/releases/$Release" "$Root/slots/$Idle.tmp"
mv -Tf "$Root/slots/$Idle.tmp" "$Root/slots/$Idle"

sudo systemctl restart "app@$Idle"
for I in $(seq 1 30); do
  curl -fsS "http://127.0.0.1:$Idle/ready" >/dev/null && Healthy=1 && break
  sleep 1
done
if [ "${Healthy:-0}" != "1" ]; then
  sudo systemctl stop "app@$Idle"
  exit 1
fi

Point() {
  echo "server 127.0.0.1:$1;" > /etc/nginx/app-live/live.inc.tmp
  mv -f /etc/nginx/app-live/live.inc.tmp /etc/nginx/app-live/live.inc
  sudo nginx -t && sudo nginx -s reload
}
Point "$Idle" || { Point "$Live"; sudo systemctl stop "app@$Idle"; exit 1; }
sleep 10
if ! curl -fsS "http://127.0.0.1:$Idle/ready" >/dev/null; then
  Point "$Live"; sudo systemctl stop "app@$Idle"; exit 1
fi
echo "$Idle" > $Root/live-port
ln -sfn "$Root/releases/$Release" "$Root/current.tmp"
mv -Tf "$Root/current.tmp" "$Root/current"
sudo systemctl restart app-worker
sudo systemctl stop "app@$Live"
Keep=$(readlink -e "$Root/slots/3000"; readlink -e "$Root/slots/3001"; readlink -e "$Root/current")
ls -1dt "$Root"/releases/* | tail -n +6 | while read -r Dir; do
  grep -qxF "$Dir" <<<"$Keep" || rm -rf -- "$Dir"
done
```

`Point` is called in an `if`/`||` context, so a failed `nginx -t` does not stop the script before it points Nginx back at the live port; `live-port` is written and the old instance stopped only after the new one is still healthy 10 s after the switch. The Nginx upstream block in `nginx-tls.md` does `include /etc/nginx/app-live/live.inc;`; the directory and file are created once at provisioning, owned by `deploy`, so no `sudo tee` is needed. `/srv/app/current` is repointed and `app-worker` (which runs from `current`, `devops/process-manager-systemd.md`) restarted only after the switch holds. `deploy` has passwordless sudo only for `systemctl restart|stop|start` of the named units (`app@3000`, `app@3001`, `app-worker`) and `nginx -t` / `nginx -s reload` (a `sudoers.d` file), never `app@*`: a sudoers `*` also matches spaces, so `systemctl stop app@x ssh` would pass.

The prune skips whatever either slot or `current` points at (the same rule as `app-prune` in `devops/cron-systemd-timers.md`), so the rollback slot is never deleted. Rollback is the same script with the previous release name. Other stacks: PM2 cluster `reload` gives similar results for Node; Docker setups use the same two-port pattern with two containers.

## Verify

- [ ] `[M]` `ls -l /srv/app/slots/` points into `releases/`; `.env` and uploads are not inside any release.
- [ ] `[M]` `kill -TERM` during a 5-second request lets it finish before exit.
- [ ] `[S]` `while true; do curl -fsS -o /dev/null https://example.com/health || echo FAIL; sleep 0.2; done` during a deploy prints no `FAIL`.
- [ ] `[S]` A deliberately broken release (syntax error) leaves the live port serving and CI red.
- [ ] `[S]` Rollback to the previous release completes in under 30 seconds.
- [ ] `[A]` Websocket clients reconnect within 5 seconds of a deploy.

## Pitfalls

- **`systemctl restart` on the only instance** → 2–5 s of refused connections → blue/green.
- **Migrating in the app's startup code** → two instances race the migration → a separate migrate step under a lock.
- **Uploads inside the release directory** → files vanish on the next deploy → `/srv/app/shared`.
- **Down-migrations as a rollback plan** → data loss on columns already written → forward-only, expand/contract.
- **Deploy waiting on `/health`** → switch to a release that cannot read data (`/health` never touches Postgres) → wait on `/ready`, which runs `SELECT 1`.

## Related

`devops/ci-cd.md` · `devops/nginx-tls.md` · `backend/data/migrations.md` · `quality/observability/health-checks.md` · `practices/INDEX.md`
