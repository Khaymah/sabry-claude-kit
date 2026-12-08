# Failure drills (game days)

- **Situation:** "we have retries and breakers, but do they work?", the first time the payment fallback ran was during a real outage and it failed, alerts nobody has seen fire, "what happens if the worker dies mid-job?", a client asking how we test resilience, planning a game day, chaos testing on a small team.
- **Skip when:** rebuilding the whole server from backups: `devops/disaster-recovery-drill.md`; the database restore test: `devops/backups-restore.md`; load capacity: `quality/testability/load-tests.md`. A prototype without these mechanisms yet (build them first).
- **Decision:** keep a short catalogue of failure scenarios, each with the injection method, the expected behaviour taken from the playbook that promises it, and pass criteria (no `500`s on other paths, alert within N minutes, no lost or doubled work); run one scenario a month on staging under realistic load with outbound effects blocked, write down detection and recovery times, and turn every surprise into a ticket with an owner. Production drills are Advanced only, announced, owner-approved, on the synthetic tenant and never on real money flows. The catalogue, cadence and thresholds are defaults when the project has none; blocked outbound effects in drills, an abort step ready before starting, and no security control turned off to stage a drill are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Production with real users: the alert path and one restart drill (app and database) per quarter |
| Standard | Retries, breakers, kill switches or fallbacks exist: monthly staging drill from the catalogue, results recorded |
| Advanced | SLA or several services: production drills on the synthetic tenant, drills during load tests, automated drill runs in CI for the cheap ones |

## Rules

### Minimum — always, never cut

- Drills run on staging (`devops/staging-environment.md`) with provider sandbox keys, outbound SMTP/SMS/payment hosts blocked, and queue consumers for messaging paused unless the drill is about them.
- Before starting: the hypothesis, the blast radius, the abort condition and the exact command that undoes the injection are written in the drill record.
- A real incident cancels any drill at once; the injection is removed first.
- Drills never disable authentication, signature checks, tenant filters or rate limits to make a scenario easier.

### Standard — adds

- The catalogue (below) covers at least: provider slow, provider down, worker killed mid-job, database restart, deploy under load, disk nearly full, kill switch with queued work, alert channel test.
- Each scenario names the playbook that defines the expected behaviour; a failed expectation is a bug against that code, not against the drill.
- Load during the drill comes from a k6 script at the normal production rate, so pools, bulkheads and breakers see real pressure.
- The record keeps: start and end time (UTC and Cairo), time to detect (first alert), time to recover, user-visible errors, surprises, tickets.
- Tools for injection: toxiproxy in front of Postgres or Redis (latency, cut), a stub HTTP server for providers selected through the provider's base URL in staging `SystemSettings`, `kill -9` for workers, `fallocate` for disk.

### Advanced — adds

- Production drills, announced to the client: only read paths and the synthetic tenant (`quality/observability/synthetic-uptime-checks.md`), off-peak, with the on-call owner watching.
- Cheap drills (provider timeout, worker crash) run as CI integration tests against a real database on every release (`quality/testability/integration-db.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Provider stub sleeps 10 s during checkout load | Calls fail at the 5 s timeout, breaker opens, the other payment methods stay available, no `500`; the alert fires within 5 minutes (`quality/reliability/timeouts-retries.md`) |
| Worker killed with `kill -9` while sending 500 emails | Jobs it held return after expiry and finish once; provider sandbox shows each email once (idempotency key) |
| Postgres restarted during traffic | `/ready` goes `503` for seconds, requests get `503` not hangs, the pool reconnects; no process crash loop |
| Drill reveals the alert went to a channel nobody reads | Recorded as the main finding; channel fixed; the drill is repeated next month |
| Drill on staging accidentally points at the live SMS provider | Impossible by design: outbound hosts blocked and sandbox keys only; the boot guard refuses live keys outside production |
| Attacker finds toxiproxy's API on a staging host | It listens on `127.0.0.1:8474` only and staging sits behind basic auth; an exposed injection API would let anyone break the system |
| Production drill would touch real tenants' orders | Refused: production drills run only on synthetic tenants and read paths |
| Data at 100×: staging has 1% of production data, drill passes | Results noted as "small data"; drills for database scenarios run on a staging copy with production-sized seeded data (`backend/data/seeding.md`), or the finding stays provisional |
| Twice / parallel: two drills planned the same day | One drill at a time from a shared calendar; overlapping injections make the result unreadable |
| A drill's injection is left on after the session | The record's last step is the undo command and a check (`toxiproxy-cli list` shows no toxics); the next deploy's smoke test would catch it |

## Example — Standard, a drill record and injection commands

```md
| Field | Value |
|---|---|
| Scenario | Postgres latency 2 s for 10 minutes under normal load |
| Hypothesis | API sheds with 503 OVERLOADED, checkout p95 < 6 s, no 500, pool alert within 5 min |
| Expected by | quality/performance/connection-pooling.md, quality/reliability/backpressure.md |
| Abort if | Any 500 on webhooks, or staging DB CPU > 95% for 2 min |
| Undo | toxiproxy-cli toxic remove -n slow postgres |
| Detect / recover | 03 min / 01 min after undo |
| Findings | Report export ignored statement_timeout → ticket #412 (owner, date) |
```

```bash
set -euo pipefail
toxiproxy-cli create -l 127.0.0.1:25432 -u 127.0.0.1:5432 postgres
toxiproxy-cli toxic add -t latency -a latency=2000 -n slow postgres
k6 run --duration 10m Load/NormalDay.js
toxiproxy-cli toxic remove -n slow postgres
toxiproxy-cli toggle postgres
sleep 60
toxiproxy-cli toggle postgres
systemctl kill -s KILL app-worker.service
```

Staging's `DATABASE_URL` points at `127.0.0.1:25432` for drill weeks, so the proxy sits between the app and Postgres; `toggle` cuts the connection entirely (database down) and restores it. `systemctl kill -s KILL` kills the worker mid-job; systemd restarts it (`devops/process-manager-systemd.md`). Each command maps to one catalogue row; run one scenario per session, not the whole script at once.

Other stacks: Docker setups use toxiproxy as a container or `tc netem` for latency; managed platforms offer fault injection (AWS FIS) for the same catalogue.

## Verify

- [ ] `[M]` The alert path was tested this quarter (a test alert reached the owner's phone).
- [ ] `[M]` An app restart and a Postgres restart on staging produced no crash loop and no lost jobs.
- [ ] `[S]` The catalogue lists each scenario with its playbook and pass criteria; this month's drill has a record.
- [ ] `[S]` Every surprise from the last drill has a ticket with an owner and a date.
- [ ] `[A]` Provider-timeout and worker-crash drills run in CI on each release.

## Pitfalls

- **Drills without load** → a breaker that only works for one request → run under the normal rate.
- **Drills that can reach real providers** → real SMS or charges from staging → sandbox keys and blocked hosts.
- **Findings kept in someone's head** → the same surprise next quarter → record and tickets.
- **Big-bang chaos day once a year** → nothing learned between → one scenario a month.

## Related

`devops/disaster-recovery-drill.md` · `devops/staging-environment.md` · `quality/reliability/timeouts-retries.md` · `quality/reliability/dependency-outage.md` · `quality/testability/load-tests.md` · `practices/incident-postmortem.md`
