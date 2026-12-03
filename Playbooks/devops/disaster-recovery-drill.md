# Disaster recovery and the rebuild drill

- **Situation:** "what if the VPS dies", the provider suspends the account, ransomware or a leaked root key, the client asks for RTO and RPO, "how long to come back on a new server", nobody has rebuilt the server since it was set up.
- **Skip when:** the database-only restore test is the question (`devops/backups-restore.md` owns it); a managed platform whose provider guarantees and has tested the whole-environment recovery.
- **Decision:** the production server is rebuildable from three things kept off it: the repo (provisioning script, Nginx, systemd units and timers), encrypted backups in another provider's account, and a written runbook plus a secrets list in the owner's password manager; twice a year a drill rebuilds a fresh VPS from only those, measures the time against the agreed RTO, and turns every gap into a fix.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production server: RTO and RPO written down, runbook off the server, provisioning in the repo, DNS and backups outside the VPS provider |
| Standard | Paying client: drill every 6 months on a fresh VPS, measured RTO, owner-held access to every account, outbound effects blocked during drills |
| Advanced | SLA or money at volume: warm standby in another provider, scripted failover, object-lock backups, a drill each quarter |

## Rules

### Minimum — always, never cut

- RTO and RPO are agreed with the client in writing. Defaults when none: RPO 24 hours with nightly dumps, 15 minutes with WAL archiving; RTO 4 hours.
- Nothing needed to rebuild lives only on the server: provisioning script, configs and units in the repo; secrets values in the owner's password manager; the backup decryption key also stored offline.
- DNS is hosted outside the VPS provider, with a TTL of 300 seconds on the app records, so a new IP takes effect in minutes.
- Backups sit in another provider's account than the VPS (`devops/backups-restore.md`); a suspended VPS account must not take the backups with it.
- Registrar, DNS, VPS, backup bucket and email accounts are owned by the client or the owner with 2FA, and their recovery codes are in the password manager; a freelancer's personal account is not the only way in.
- The runbook says, in order: provision, restore database (with PITR target), restore uploads from the same point in time, deploy the last release, smoke test, switch DNS, announce.

### Standard — adds

- Drill every 6 months, on a fresh VPS with a temporary hostname, using only the runbook and the password manager. Record start, each step's end, and every step that needed knowledge not written down.
- During a drill the rebuilt server must not act on the world: queue workers and timers start paused, outbound SMTP, SMS, WhatsApp and payment hosts are blocked by `ufw deny out` rules or provider sandbox keys, and webhooks are not registered.
- TLS on the drill host uses a different hostname or Let's Encrypt staging, so drills never hit the production certificate's duplicate-certificate rate limit.
- After a real failover, fence the old server before switching DNS (stop the app, close 80/443) so two servers never take writes at once.
- After recovery, reconcile with providers: payments and webhooks that arrived during the outage are fetched from the provider's API and matched (`backend/reliability/idempotency.md`).

### Advanced — adds

- Warm standby in another provider: streaming replica plus a provisioned app server; failover is a script with a measured time.
- Object-lock bucket so a stolen key cannot delete history; drill restores from the locked copy.

## Edge cases

| Case | Expected behaviour |
|---|---|
| VPS provider suspends the account at 22:00 Cairo on a Thursday | Backups and DNS are elsewhere: new VPS at another provider, runbook followed, service back within RTO |
| Attacker with the root key wipes the server and tries to delete backups | Backup credentials on the server are write-only with no delete; object lock (Advanced) keeps history; all keys and secrets are rotated before the new server goes live |
| The backup decryption key was only on the dead server | Never: the private key is in the password manager and offline; the server only ever had the public key |
| Bug deleted rows yesterday at 15:00 Cairo, noticed today | PITR into a new instance at the instant before, converted from Africa/Cairo to UTC for that date (DST aware), rows exported and re-inserted under the tenant filter; production is not overwritten |
| Data at 100×: a 200 GB database takes 6 hours to restore against a 4-hour RTO | The drill measures it; fix with parallel restore (`pgbackrest --process-max`, `pg_restore -j`), more frequent base backups, or a warm standby |
| Twice / parallel: the old server comes back while the new one serves | It was fenced before DNS moved: app stopped and 80/443 closed, so it cannot accept writes; it is wiped after evidence is kept |
| Drill server starts workers with restored jobs pending | Workers start paused; with them running, customers would get duplicate SMS and charges; outbound rules block it as a second line |
| Clients still hit the old IP after the switch | DNS TTL was 300 s; Nginx on the old IP is down, so they retry and resolve again within minutes |
| Restored database belongs to many tenants; only one asked for a rollback | Never restore the whole database for one tenant: restore to a side instance and copy that tenant's rows with `WHERE "TenantId" = $1` |
| The runbook references a script path that no longer exists | The drill fails that step; the fix goes into the repo the same week and the drill notes record it |

## Example — Standard, rebuild runbook script

```bash
set -euo pipefail
Ip="$1"
Sha="$2"
TargetTime="$3"
ResticRepo="$4"
Snapshot="$5"
Mode="$6"
[[ "$Ip" =~ ^[0-9a-fA-F.:]+$ && "$Sha" =~ ^[0-9a-f]{40}$ && "$Snapshot" =~ ^[0-9a-f]{8,64}$ ]] || { echo "bad ip, release or snapshot id"; exit 1; }
[[ "$TargetTime" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9]{2}:[0-9]{2}:[0-9]{2}\+00$ && "$ResticRepo" =~ ^[A-Za-z0-9:/._-]+$ && "$Mode" =~ ^(drill|real)$ ]] || { echo "bad time, repo or mode"; exit 1; }
rsync -a --chown=root:root ops/ "root@$Ip:/opt/ops/"
ssh "root@$Ip" '/opt/ops/provision.sh --keep-root-login && /opt/ops/install-configs.sh && systemctl daemon-reload && systemctl stop postgresql'
[[ "$Mode" == real ]] || ssh "root@$Ip" '/opt/ops/drill-isolate.sh'
ssh "root@$Ip" "sudo -u postgres pgbackrest --stanza=app --delta --type=time --target='$TargetTime' --target-action=promote restore && systemctl start postgresql"
ssh -t "root@$Ip" "read -rs -p 'restic password: ' RESTIC_PASSWORD && export RESTIC_PASSWORD && restic -r '$ResticRepo' restore '$Snapshot' --target / --include /srv/app/shared/uploads"
rsync -az --delete --chown=deploy:deploy "stage/" "root@$Ip:/srv/app/releases/$Sha/"
ssh "root@$Ip" "sudo -u deploy /usr/local/bin/deploy $Sha"
ssh "root@$Ip" '/opt/ops/lock-root-login.sh'
curl -fsS --resolve "example.com:443:$Ip" https://example.com/health
```

`TargetTime` is a UTC timestamp (`2026-12-02 12:59:00+00`); convert the Cairo time with `date -u -d 'TZ="Africa/Cairo" 2026-12-02 14:59'`, which applies that date's offset. `Snapshot` is the last restic snapshot taken at or before `TargetTime` (`restic snapshots --path /srv/app/shared/uploads`), so files and rows come from the same point; `latest` would give files newer than the database. Root SSH stays open only for the rebuild: `provision.sh --keep-root-login` is the repo's provisioning script with the final `PermitRootLogin no` step held back, and `lock-root-login.sh` applies it last. Configs are installed from root-owned `/opt/ops`, never run as root from a `/tmp` copy that `deploy` can write. Every argument is checked against a strict pattern before it reaches a remote root shell. `drill-isolate.sh` (repo, Drill mode only) masks `app-worker` and the app timers and adds `ufw deny out` rules for SMTP ports and the SMS, WhatsApp and payment providers' addresses, so the restored jobs never run against the world. The release lands where CI's `rrsync` puts it (`/srv/app/releases/<sha>`, owned by `deploy`) and runs through the same `deploy <sha>` script as CI (`devops/ci-cd.md`); the owner does not need CI's restricted deploy key. `stage/` is the unpacked `release.tgz` of that SHA. The restic and bucket credentials are typed from the password manager at drill time (the password is read on the server, never passed as an argument), not stored in the repo. Record each step's duration in the drill notes. Other stacks: Docker clients rebuild with `docker compose up` from the repo's compose file; the data steps are the same.

## Verify

- [ ] `[M]` RTO and RPO are written in the project memory and the client contract or email.
- [ ] `[M]` A teammate can list where every secret value lives without logging in to the server.
- [ ] `[M]` `dig example.com` shows a TTL at or below 300 and a DNS provider other than the VPS provider.
- [ ] `[S]` The last drill note is under 6 months old, shows a measured time under RTO, and lists its gaps as closed.
- [ ] `[S]` On a drill server, a test SMS and a test payment call are blocked or sandboxed.
- [ ] `[A]` A scripted failover to the standby completes in the recorded time.

## Pitfalls

- **Backups at the same provider as the VPS** → one suspension takes both → another provider's account.
- **Hand-tuned server nobody can reproduce** → rebuild takes days → provisioning in the repo.
- **Drill server sending real messages** → customers get duplicates → paused workers, blocked outbound.
- **No fencing on failover** → split brain, two databases diverge → stop the old one first.

## Related

`devops/backups-restore.md` · `devops/vps-setup.md` · `devops/deploy-zero-downtime.md` · `practices/incident-postmortem.md` · `security/secrets.md` · `backend/data/time-zones.md`
