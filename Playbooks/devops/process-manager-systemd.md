# Keeping processes running (systemd, PM2)

- **Situation:** "the app stops when I close SSH", it does not come back after a reboot, a crash loop at 3 am, a worker process next to the API, memory creeping up, "PM2 or systemd?", a client server that already runs PM2.
- **Skip when:** a platform (PaaS, Kubernetes, Docker Compose the client mandates) supervises the processes. The release switch itself is `devops/deploy-zero-downtime.md`; drain on stop is `quality/reliability/graceful-shutdown.md`.
- **Decision:** every long-running process (API instance, queue worker) is a systemd unit running as the unprivileged `app` user, enabled at boot, restarted on failure with a start limit that ends in an alert, capped in memory and sandboxed; PM2 is used only on a server that already runs it, and then under `pm2 startup systemd` as `app`, never as root.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production process: unit file, `User=app`, enabled, restart with a start limit, `EnvironmentFile` |
| Standard | Paying client: separate worker unit, `MemoryMax`, sandboxing, `OnFailure` alert, limited sudo for `deploy` |
| Advanced | Several instances per box, regulated data: one instance per core, `systemd-analyze security` score kept low, `CPUQuota` per unit |

## Rules

### Minimum — always, never cut

- Never `nohup`, `screen`, `tmux` or `bun run … &` for production. If it is not a unit, it does not survive a reboot and nobody sees it die.
- `User=app` (no shell, no sudo, `devops/vps-setup.md`). Never root, never `deploy`.
- Secrets come from `EnvironmentFile=/etc/app/app.env` (`root:root`, mode `600`; systemd reads it before dropping privileges). Never `Environment=SECRET=…` in the unit: `systemctl show` prints it to any local user.
- `ExecStart` uses an absolute path to a pinned Bun in a system path (`/usr/local/bin/bun`), not `~/.bun/bin/bun` of whoever installed it.
- `Restart=on-failure`, `RestartSec=2`; `StartLimitIntervalSec=60` and `StartLimitBurst=5` in `[Unit]` (in `[Service]` they are ignored with a warning, and the loop never stops).
- `systemctl enable` every unit and prove it with a real reboot once.
- `After=network-online.target postgresql.service` and `Wants=network-online.target`, so the app does not race Postgres at boot.
- The process listens on `127.0.0.1` only; config is validated at boot and a bad value exits non-zero with the variable name, never the value (`security/secrets.md`).

### Standard — adds

- The queue worker is its own unit (`app-worker.service`) with a longer `TimeoutStopSec` (job drain, default 120 s) than the API (30 s). Both stop with `SIGTERM` and drain.
- `MemoryHigh` at 80% and `MemoryMax` at 100% of the budget per unit; an OOM kill restarts the unit, and the OOM alert in `devops/monitoring-logs.md` (`journalctl -k | grep -i oom`) reports it, because `OnFailure` fires only when restarts give up. A restart for memory is a symptom (`quality/performance/memory.md`).
- `OnFailure=notify-failure@%n.service` sends one message when the start limit is hit or a oneshot fails.
- Sandboxing: `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `ReadWritePaths=/srv/app/shared`, empty `CapabilityBoundingSet`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`.
- `LimitNOFILE=65536`; the default soft limit of 1024 sockets is reached by a few hundred websockets plus the DB pool.
- `deploy` gets passwordless sudo only for `systemctl restart|stop|start` of the named units (`app@3000`, `app@3001`, `app-worker`) plus `nginx -t` and `nginx -s reload`, in the one `sudoers.d/90-deploy` file `devops/vps-setup.md` installs, checked with `visudo -cf`. Never `app@*`: a sudoers `*` also matches spaces, so `systemctl stop app@x ssh postgresql` would pass.
- PM2 (existing servers only): an `ecosystem.config.cjs` in the repo, `pm2 startup systemd -u app --hp /srv/app`, `pm2 save` after every change, `max_memory_restart`, `kill_timeout` above the drain deadline, and `pm2-logrotate` installed, because PM2 writes its own unbounded log files under `~/.pm2/logs`.

### Advanced — adds

- One API instance per core on ports `3000..300N` (`app@.service`), Nginx `upstream` with `least_conn`; the DB pool per instance shrinks so the total stays under `max_connections` (`devops/postgres-ops.md`).
- `systemd-analyze security app@3000.service` exposure at or below 4.0, checked in the provisioning script.
- `CPUQuota` on workers so a heavy report cannot starve the API.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A missing env var makes the app exit at boot | 5 restarts in 60 s, the unit enters `failed`, `OnFailure` sends one alert naming the unit; no endless restart loop filling the journal |
| Server rebooted by the provider at night | Enabled units start after Postgres; `systemctl is-active app@<live port>` is `active` without anyone logging in |
| Memory leak grows 50 MB/hour | `MemoryHigh` slows it first, `MemoryMax` kills it, `Restart` brings it back; the OOM alert from `devops/monitoring-logs.md` fires (not `OnFailure`, which fires only when the start limit is hit) |
| Attacker gets code execution through an app bug | Runs as `app` under `ProtectSystem=strict`: cannot write releases, units or `/etc`, cannot `sudo`; the DB role it holds has no `DROP` or superuser |
| Another local user runs `systemctl show app@3000` | Sees the `EnvironmentFile` path only, never secret values, because none are in `Environment=` lines |
| Port already taken by a stale process (`EADDRINUSE`) | The new unit fails, the deploy health check never passes, Nginx is not switched, the alert names the port |
| Data at 100×: 100× requests on one Bun process pinned at one core | Run N instances (Advanced) behind `least_conn`; `LimitNOFILE=65536` holds 10k sockets; pool per instance × N + 10 stays under `max_connections` |
| Twice / parallel: two deploys restart the same unit | The deploy script's `flock` lets one through; systemd queues jobs on one unit, so it never runs two copies of the same instance |
| Two worker units both run the queue | Fine: queue claims use `SKIP LOCKED`; recurring schedules are registered once and deduplicated by the queue (`backend/workflows/scheduled-jobs.md`) |
| PM2 server: logs fill the disk in a bug loop | `pm2-logrotate` caps size (`max_size 50M`, `retain 7`); without it this is a disk-full outage (`devops/disk-full-runbook.md`) |

## Example — Standard, systemd

```ini
[Unit]
Description=Queue worker
After=network-online.target postgresql.service
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5
OnFailure=notify-failure@%n.service

[Service]
User=app
WorkingDirectory=/srv/app/current
EnvironmentFile=/etc/app/app.env
ExecStart=/usr/local/bin/bun run dist/worker.js
Restart=on-failure
RestartSec=2
KillSignal=SIGTERM
TimeoutStopSec=120
MemoryHigh=400M
MemoryMax=512M
LimitNOFILE=65536
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/srv/app/shared
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

[Install]
WantedBy=multi-user.target
```

```ini
[Unit]
Description=Alert for %i

[Service]
Type=oneshot
ExecStart=/usr/local/bin/notify "%H: %i failed, see journalctl -u %i -n 50"
```

```bash
cat > /etc/sudoers.d/90-deploy <<'CONF'
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart app@3000, /usr/bin/systemctl restart app@3001, /usr/bin/systemctl stop app@3000, /usr/bin/systemctl stop app@3001, /usr/bin/systemctl start app@3000, /usr/bin/systemctl start app@3001, /usr/bin/systemctl restart app-worker, /usr/sbin/nginx -t, /usr/sbin/nginx -s reload
CONF
visudo -cf /etc/sudoers.d/90-deploy && chmod 440 /etc/sudoers.d/90-deploy
```

`/srv/app/current` is a symlink the deploy script repoints (atomic `mv -Tf`) before `systemctl restart app-worker`. `/usr/local/bin/notify` is the `Notify` function from `devops/monitoring-logs.md` saved as a script that takes the message as `$1`. Other stacks: Node uses the same unit with `node`; PM2 cluster mode replaces the N-instances pattern but must still start from `pm2 startup systemd` as `app`.

## Verify

- [ ] `[M]` `sudo reboot`; after boot `systemctl is-active app@<port>` is `active` and `/health` answers.
- [ ] `[M]` `ps -o user= -C bun` shows `app`; `systemctl show app@3000 -p Environment` shows no secret.
- [ ] `[M]` Break `DATABASE_URL` on staging: the unit stops after 5 tries within a minute, not forever.
- [ ] `[S]` `systemctl kill -s KILL app-worker`: it restarts; on the 6th kill in a minute the alert arrives.
- [ ] `[S]` `sudo -l -U deploy` lists only the `systemctl` and `nginx` lines, and `deploy` is not in the `sudo` group.
- [ ] `[A]` `systemd-analyze security app@3000.service` reports 4.0 or lower.

## Pitfalls

- **`StartLimit*` placed in `[Service]`** → ignored, infinite crash loop → put them in `[Unit]`.
- **Secrets in `Environment=` lines** → readable through `systemctl show` → `EnvironmentFile` with mode `600`.
- **`pm2 startup` run as root** → the app runs as root → `-u app`.
- **`Restart=always` on a oneshot or on a deliberate exit** → masks bugs → `on-failure`.
- **A stray `kill <pid>` on an `on-failure` unit** → death by `SIGTERM` counts as clean, so the service stays down → stop and restart only through `systemctl`.
- **`ExecStart=bun …` relying on `PATH`** → works in your shell, fails at boot → absolute path.

## Related

`devops/deploy-zero-downtime.md` · `devops/vps-setup.md` · `devops/cron-systemd-timers.md` · `quality/reliability/graceful-shutdown.md` · `quality/performance/memory.md` · `security/secrets.md`
