# Moving to another hosting provider

- **Situation:** "move the client from DigitalOcean to Hetzner", leaving a provider because of price or a suspension warning, moving a client's app onto their own new account, "how long will the site be down for the move", the database is too big to dump and restore in a night, payments stopped working after the move.
- **Skip when:** the old server is already gone (that is a rebuild: `devops/disaster-recovery-drill.md`); only the DNS provider changes (`devops/dns-management.md`); a Postgres major upgrade (never combined with a move: `devops/postgres-major-upgrade.md`).
- **Decision:** build the new server from the provisioning repo, make its Postgres a streaming replica of the old one over a private tunnel (logical replication or dump/restore only when the CPU architecture or major version differs), copy uploads ahead with repeated `rsync`, and lower DNS TTL to 300 a full old-TTL before; the cutover is a short announced read-only window: old app read-only, replica caught up to the same LSN, final `rsync`, promote, smoke test by IP, switch DNS, and the old Nginx proxies stragglers to the new server until it is fenced and wiped.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small database (under 10 GB) and an agreed hour of downtime: maintenance page, dump/restore, rsync, DNS switch, old server kept 7 days |
| Standard | Paying client with daytime users: streaming replica, pre-copied uploads, read-only window under 15 minutes, provider allowlists updated ahead, rehearsal on staging |
| Advanced | Very large data or no write downtime allowed: logical replication with a dual-write-free switch per tenant, or a staged move behind a load balancer |

## Rules

### Minimum — always, never cut

- The new server is built only from the repo and the password manager (`devops/vps-setup.md` and the provisioning script); a hand-fixed step is written into the repo before the cutover.
- Never two writable databases. Writes move in one instant: old app read-only (`backend/reliability/maintenance-mode.md` `ReadOnly`), then stopped so nothing writes, replica caught up, promote, old database stopped.
- Same Postgres major version and the same CPU architecture for physical replication or a pgBackRest restore. x86 → ARM or a version change means logical replication or `pg_dump`/`pg_restore`.
- Timers and the queue worker run on exactly one server: masked on the new one until cutover, stopped and masked on the old one at cutover.
- Outside dependencies tied to the old IP are updated before the window: payment gateway and SMS provider IP allowlists, partner firewalls, the client's office VPN, SPF records that list the server IP, reverse DNS (PTR) for any mail sent from it.
- A go/no-go list is agreed before the window; once writes reopen on the new server, the way back is forward fixes, not a return to the old database.
- After 7 quiet days the old server is fenced, the client's data is wiped (volumes and snapshots deleted, not just the VM stopped), and replication users, tunnel peers and keys pointing at it are removed.

### Standard — adds

- DNS TTL lowered to 300 s at least one old-TTL (often 24 h) before the window (`devops/dns-management.md`).
- TLS on the new server before DNS moves: DNS-01 issuance or the current certificate files copied (`devops/cert-renewal.md`); HTTP-01 fails until the name points at it.
- Uploads: full `rsync -aH` days ahead, a second pass the day before, the final pass inside the window (only the delta).
- Rehearse the whole runbook on staging and time each step; the window announced to users is the rehearsal time plus 50%.
- Old Nginx switches to `proxy_pass` to the new server's IP (over TLS, `proxy_ssl_server_name on`) at cutover, so clients with cached DNS reach the new app; the old app is stopped.
- After cutover: reconcile payments and webhooks received during the window against the providers' APIs (`domains/payments-egypt/gateway-checkout.md`, `backend/reliability/idempotency.md`).

### Advanced — adds

- Logical replication (`CREATE PUBLICATION` / `CREATE SUBSCRIPTION`) when versions or architectures differ: schema copied first, DDL frozen during the move, sequences set after the final sync.
- Tenant-by-tenant moves for multi-cell setups (`architecture/data-residency-multi-region.md`), each with its own short read-only window.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New server is ARM, old is x86 | Physical replica and pgBackRest restore refused by design; logical replication or dump/restore with a longer window; rehearsal measures it |
| Payment gateway only accepts calls from the old IP | Updated days ahead with both IPs allowed; a test refund or sandbox call from the new server before the window; otherwise checkout breaks at cutover |
| A user's resolver still returns the old IP an hour after the switch | The old Nginx proxies to the new server; the user writes to the new database; nothing is written on the old one |
| Webhook arrives during the window | Before the LSN is read the old app records it (it replicates); after that the old app is stopped, Nginx answers `503`, the provider retries and the retry reaches the new server through DNS or the old Nginx proxy; reconciliation catches a provider that gave up |
| Logical replication finished but new inserts fail with duplicate keys | Sequences are not replicated; after the final sync each sequence is set to `max(Id)` plus a margin before reopening writes |
| Replica lag at cutover is not zero | The old app is stopped first, then promotion waits until `pg_last_wal_replay_lsn()` on the new server is `>=` the old primary's `pg_current_wal_lsn()`; no promote with lag |
| Old provider keeps the disk after the VM is deleted (snapshots, backups) | Deletion checklist covers volumes, snapshots, automatic backups and the bucket; the provider's billing page shows nothing left |
| Attacker uses the old server's still-valid credentials after the move | Replication role, tunnel peer, deploy key and API tokens of the old box are revoked on day 7; database passwords used there are rotated |
| Data at 100×: 300 GB database and 800 GB of uploads | Replica built days ahead by `pg_basebackup`; uploads pre-copied over a week; the window copies only the last day's delta, staying under 15 minutes |
| Twice / parallel: timers active on both servers during the overlap | Masked on the new one until cutover; masked on the old one at cutover; daily jobs are idempotent per period anyway (`backend/workflows/scheduled-jobs.md`) |
| Smoke test fails after promotion but before DNS moved | No user and no worker wrote to the new database (its worker starts only after the smoke test), so the old primary is reopened: maintenance row cleared, app, worker and timers started again; the new server is rebuilt as a replica for a second attempt |

## Example — Standard, cutover steps

```bash
set -euo pipefail
NewIp="$1"
[[ "$NewIp" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "bad ip"; exit 1; }
sudo -u postgres psql -d app -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
UPDATE "SystemSettings" SET "Value" = '{"Mode":"ReadOnly","Message":"Moving to a new server"}', "UpdatedAt" = now() WHERE "Key" = 'Maintenance.Mode';
SELECT pg_notify('system_settings', 'Maintenance.Mode');
COMMIT;
SQL
systemctl stop app-worker
systemctl mask --now app-prune.timer pg-backup.timer
sleep 15
systemctl stop app@3000 app@3001
Primary=$(sudo -u postgres psql -Atc "select pg_current_wal_lsn()")
until [ "$(ssh "admin@$NewIp" "sudo -u postgres psql -Atc \"select pg_last_wal_replay_lsn() >= '$Primary'\"")" = "t" ]; do sleep 2; done
rsync -aH --delete-after /srv/app/shared/uploads/ "admin@$NewIp:/srv/app/shared/uploads/"
ssh "admin@$NewIp" "sudo pg_ctlcluster 17 main promote"
curl -fsS --resolve "example.com:443:$NewIp" https://example.com/ready
ssh "admin@$NewIp" "sudo systemctl unmask app-prune.timer pg-backup.timer && sudo systemctl start app-prune.timer pg-backup.timer app-worker"
```

The old app is stopped before the LSN is read, so nothing (not even an allow-listed webhook) writes to the old database after it; Nginx serves its `503` maintenance page meanwhile and providers retry. `>=` because checkpoints can still add WAL after the read. Then: set `Maintenance.Mode` back to `Off` on the new database, pass a real-write smoke test by IP, switch the `A`/`AAAA` records, replace the old site's `location /` with `proxy_pass https://<new ip>;` plus `proxy_ssl_server_name on;` and `proxy_set_header Host $host;`, and stop Postgres on the old box. The `SystemSettings` update shown is the shortest form (it skips the history row); use the admin action of `backend/reliability/maintenance-mode.md` when it exists, which writes history. `--delete-after` is safe here because the target is a copy of the source taken minutes ago and both sides are frozen; the nightly backup of the old uploads still exists. `admin` on the new server needs a passwordless sudo rule for these commands during the window only. Other stacks: managed databases move by the new provider's import or logical replication; Docker hosts move images by registry, data the same way.

## Verify

- [ ] `[S]` Staging rehearsal recorded with each step's time; announced window covers it with margin.
- [ ] `[S]` From the new server, a sandbox call to the payment gateway and SMS provider succeeds before the window.
- [ ] `[S]` After cutover, `pg_is_in_recovery()` is `f` on the new server and the old Postgres is stopped.
- [ ] `[S]` A request forced to the old IP (`curl --resolve`) is answered by the new app (check its release header).
- [ ] `[M]` Day 7: old VM, volumes and snapshots deleted; the provider bill line is gone.

## Pitfalls

- **Combining the move with a Postgres or OS upgrade** → two unknowns in one window → move first, upgrade later.
- **Switching DNS with a 24-hour TTL** → a day of split traffic → lower TTL a day ahead.
- **Forgetting IP allowlists at gateways** → payments fail right after the move → update and test ahead.
- **Stopping the old VM but keeping its disk** → client data left at the old provider, still billed → delete volumes and snapshots.

## Related

`devops/disaster-recovery-drill.md` · `devops/postgres-replication-failover.md` · `devops/dns-management.md` · `devops/cert-renewal.md` · `backend/reliability/maintenance-mode.md` · `devops/go-live-cutover.md`
