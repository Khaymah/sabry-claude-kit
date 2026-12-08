# Scaling out to several servers

- **Situation:** "one server is not enough", "add a second server", move the database to its own machine, the box is at 100% CPU at peak, "we need no single point of failure", uploads or logins break once there are two servers, a cron ran twice after adding a server.
- **Skip when:** the box is not measured to be saturated (tune and scale up first, `quality/performance/slow-query-triage.md`); a platform runs the instances for you (keep the statelessness rules); the load balancer config itself is `devops/nginx-load-balancing.md`; database standby is `devops/postgres-replication-failover.md`.
- **Decision:** scale up (a bigger VPS) until a measured limit or a redundancy requirement; the first split moves Postgres to its own server on a private network; only then add identical app servers behind one Nginx load balancer, after the app is proven stateless (files in object storage, sessions and rate limits in the database or Redis, caches invalidated through `pg_notify`, every scheduled loop single-run); every server gets the same artifact from one sequential deploy with migrations run once. Addresses (`10.8.0.0/24`) and counts are defaults when the project has none; private-network-only database access and statelessness before the second server are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One VPS, scaled up: do not split until measured |
| Standard | Measured saturation or the client needs a second app box: DB server + 2 app servers + 1 LB on a private network |
| Advanced | SLA or heavy load: redundant LB (provider LB or floating IP), PgBouncer on the DB server, read replica, N+1 capacity planning |

## Rules

### Minimum — always, never cut

- Measure before splitting: CPU, RAM, p95 latency and Postgres load at peak (`quality/performance/slow-query-triage.md`). A slow query is not fixed by a second server.
- All server-to-server traffic uses the provider's private network (or WireGuard), never public IPs. Postgres listens on `localhost` and its private IP; `pg_hba.conf` has one `hostssl … scram-sha-256` line per app server's `/32`; ufw opens 5432 only to those IPs.
- Before a second app server, every item of the statelessness list holds: uploads in object storage (`devops/object-storage-s3.md`), sessions in the database (`backend/auth/sessions.md`), rate-limit counters shared (`backend/reliability/rate-limit.md`), in-process caches and the `SystemSettings` snapshot reloaded through `pg_notify` (`backend/data/system-settings-table.md`), realtime fan-out through `LISTEN` per instance (`backend/api/realtime-sse.md`).
- Scheduled work runs once: queue schedules deduplicated (`backend/workflows/scheduled-jobs.md`), long loops behind a leader lease (`backend/reliability/single-runner-leader.md`); server timers for backups run on the DB server only.
- Connection budget over all servers: `servers × instances × pool + workers + 10 < max_connections`, or PgBouncer on the DB server (`devops/pgbouncer-setup.md`).
- Every server's clock is UTC and synchronised (`backend/reliability/clock-skew.md`); time-based tokens and leases depend on it.

### Standard — adds

- Layout: `lb` (10.8.0.10, public 80/443), `app1`/`app2` (10.8.0.11–12, no public ports except SSH), `db` (10.8.0.1). Each app server keeps its local Nginx and blue/green slots (`devops/deploy-zero-downtime.md`) on `10.8.0.1x:8080`; the LB proxies to those.
- App servers are built by the same provisioning script from the repo; no hand edits on one of them.
- Deploy: CI uploads the same artifact to every app server, then runs the deploy on each in turn; the first one runs migrations under the advisory lock (`devops/migrations-in-deploy.md`), the next finds nothing pending. A failed server stops the loop; the others keep their release.
- Both releases serve at once for minutes during a rolling deploy, so the expand/contract rules already required by blue/green apply across servers.
- Logs and metrics leave every box (`devops/log-shipping.md`); alerts name the server.

### Advanced — adds

- The LB is no longer a single point: a provider load balancer, or two Nginx boxes with a floating IP.
- Capacity is N+1: the peak fits on all app servers minus one.
- Read replica for reports (`devops/postgres-replication-failover.md`, `backend/reporting/read-replicas-warehouse.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| File uploaded through `app1`, downloaded through `app2` | Object storage serves it to either; a local-disk upload directory would return `404` on half the requests, so it is copied to the bucket before `app2` takes traffic (`devops/local-disk-file-storage.md`) |
| Attacker spreads login guesses across both servers | Counters live in the shared store, so the limit is global; per-process memory counters would double the allowed attempts |
| Admin changes a setting; `app2` keeps the old value | `pg_notify` reaches both servers' listeners; the 60-second reload is the safety net |
| SSE client on `app1`, the change written by `app2` | `Events` row plus `pg_notify` wakes `app1`'s listener; the client gets the hint |
| Nightly backup timer copied to both app servers | Backups run on `db` only; app servers run only their own release prune timer |
| Attacker reaches `app1:8080` directly from the internet | ufw on app servers allows 8080 only from `10.8.0.10`; the app-server Nginx trusts `X-Forwarded-For` only from that address (`set_real_ip_from 10.8.0.10`) |
| `app2` dies at peak | The LB marks it failed after `max_fails` and sends traffic to `app1`; at Standard that means degraded capacity, which is why Advanced plans N+1 |
| Data at 100×: 4 app servers × 2 instances × pool 15 + workers | 120 pooled connections plus workers and listeners exceed `max_connections = 100`; PgBouncer on `db` in transaction mode, app pools point at `10.8.0.1:6432` |
| Twice / parallel: CI starts the deploy on all servers at once | Not allowed: the loop is sequential; if two migrate steps still meet, the advisory lock admits one and the other finds nothing to do |
| Private network spans data centres and is not encrypted | Postgres uses `hostssl`; other internal traffic (LB → app) goes over WireGuard or stays inside one data centre |

## Example — Standard, database server and deploy loop

```
listen_addresses = 'localhost,10.8.0.1'
```

```
hostssl app        app           10.8.0.11/32  scram-sha-256
hostssl app        app           10.8.0.12/32  scram-sha-256
hostssl app        app_migrator  10.8.0.11/32  scram-sha-256
hostssl app        app_migrator  10.8.0.12/32  scram-sha-256
```

```bash
set -euo pipefail
for Ip in 10.8.0.11 10.8.0.12; do ufw allow from "$Ip" to any port 5432 proto tcp comment app-db; done
```

```yaml
      - name: Upload and switch, one server at a time
        env:
          Release: ${{ github.sha }}
          Hosts: ${{ vars.APP_HOSTS }}
        run: |
          for Host in $Hosts; do
            rsync -az --delete stage/ "deploy@$Host:$Release/"
            ssh "deploy@$Host" "deploy $Release"
          done
```

The first block is `postgresql.conf` on `db`, the second `pg_hba.conf` (`ssl = on` with a certificate, so `hostssl` works); every app server's deploy may run the migrate step, so `app_migrator` is allowed from each, and the advisory lock keeps it to one at a time. `APP_HOSTS` is an environment variable of the `production` GitHub Environment (`app1.internal app2.internal` reachable through a bastion, or public SSH names), and `known_hosts` holds every server's key (`devops/ci-cd.md`). The loop stops at the first failure under `bash -e`, leaving later servers on the previous release. Other stacks: Docker Swarm or Kubernetes replace the loop with a rolling update; the statelessness list stays the same.

## Verify

- [ ] `[M]` From the internet, `nmap -p 5432,8080` on every server shows them closed; from `app1`, `psql` to `10.8.0.1` works with SSL.
- [ ] `[M]` Upload on one server and download through the other returns the file.
- [ ] `[M]` 10 failed logins split across both servers trigger the lock at the same count as on one server.
- [ ] `[S]` Changing a setting is visible on both servers within 2 seconds.
- [ ] `[S]` A deploy leaves both servers on the same release; `SELECT count(*) FROM pg_stat_activity` at peak stays under the budget.
- [ ] `[A]` Stopping one app server at peak keeps p95 latency within the SLA.

## Pitfalls

- **Second server before statelessness** → missing files, double crons, inconsistent limits → checklist first.
- **Postgres on a public IP with a firewall rule "for now"** → scanned within hours → private network and `hostssl`.
- **Parallel deploys to all servers** → racing migrations, every server on a broken release at once → sequential loop.
- **Scaling out to fix a slow query** → same query, more connections, slower database → measure and fix the query.

## Related

`devops/nginx-load-balancing.md` · `devops/pgbouncer-setup.md` · `devops/postgres-replication-failover.md` · `devops/migrations-in-deploy.md` · `backend/reliability/single-runner-leader.md` · `backend/api/realtime-sse.md` · `devops/object-storage-s3.md`
