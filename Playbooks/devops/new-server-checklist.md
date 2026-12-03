# New production server checklist

- **Situation:** "the server is ready, what's left before launch?", setting up a new client's production box end to end, a server inherited from someone else, "did we forget anything", an acceptance check before handing the server to the client, rebuilding the same box for a second client.
- **Skip when:** one step in depth: hardening (`devops/vps-setup.md`), Nginx and TLS (`devops/nginx-tls.md`), deploys (`devops/deploy-zero-downtime.md`), backups (`devops/backups-restore.md`); this file is the order, the gates between steps, and the acceptance script.
- **Decision:** a production server is built in a fixed order from the provisioning script in the repo (harden → runtime and Postgres → backups proven → app and deploy → TLS and DNS → monitoring and heartbeats → acceptance), each phase has a gate that must pass before the next, no real data or users arrive before backups are restored once and alerts have fired once, and the server is accepted only when a read-only acceptance script passes and its output is saved in the project memory.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any internet-facing server with real data: phases 1–6 and the acceptance script's Minimum checks |
| Standard | Paying client: every gate, staging built from the same script first, acceptance output stored, handover document for the client |
| Advanced | Several servers or regulated data: acceptance script run weekly by a timer and alerting on drift, CIS benchmark scan, second person reviews the acceptance |

## Rules

### Minimum — always, never cut

- Order: 1) harden (`devops/vps-setup.md`), 2) Bun and Postgres (`devops/bun-production.md`, `devops/postgres-ops.md`), 3) backups and one restore (`devops/backups-restore.md`), 4) app units and the deploy path (`devops/process-manager-systemd.md`, `devops/deploy-zero-downtime.md`, `devops/ci-cd.md`), 5) Nginx, TLS and DNS (`devops/nginx-tls.md`, `devops/dns-management.md`), 6) monitoring, heartbeats and log caps (`devops/monitoring-logs.md`, `devops/cron-heartbeat-monitoring.md`), 7) acceptance.
- Gate after 1: root and password SSH refused, only 22/80/443 reachable. Nothing else is installed on a box that fails this gate.
- Gate after 3: a backup left the server, and a restore of it into a scratch database showed rows. No real data is loaded before this gate.
- Gate after 6: the uptime alert and the backup heartbeat alert each fired once on purpose and reached the phone. No users are invited before this gate.
- Every step is in the provisioning script or the ops repo; a command typed by hand is added to the repo the same day, or the next rebuild misses it (`devops/disaster-recovery-drill.md`).
- The env file is created from the password manager (`devops/env-config-management.md`); no secret is pasted into the shell history (`HISTCONTROL=ignorespace` plus a leading space, or `sudoedit`).

### Standard — adds

- Staging is built first from the same script (`devops/staging-environment.md`); production repeats it with only the env file and hostnames different.
- Provider extras: snapshot before each phase, provider firewall mirroring ufw, reverse DNS set when the server sends mail (`devops/email-deliverability-dns.md`), monitoring of the provider's status page.
- Patching and intrusion basics enabled before launch (`devops/os-patching.md`, `devops/fail2ban-intrusion.md`).
- Emergency access set up and tested with the client (`devops/break-glass-access.md`); the cost inventory row added (`devops/hosting-cost-control.md`).
- Acceptance output (date, host, script version, every line) saved in the project memory; the handover note lists accounts, where secrets live, RTO and RPO.

### Advanced — adds

- The acceptance script runs weekly from a timer with a heartbeat; any failing line alerts as drift.
- A CIS-style benchmark (`lynis audit system`) recorded at handover and after each OS upgrade.

## Edge cases

| Case | Expected behaviour |
|---|---|
| DNS pointed at the server before TLS works | Users and crawlers hit plain HTTP or a certificate error; DNS moves only after the certificate exists (DNS-01 or a temporary hostname) |
| Client starts entering real orders on day 2, backups not yet set | Gate 3 was skipped; data entry stops until a backup has left the server and been restored once |
| Inherited server: root login on, unknown users, Postgres on `0.0.0.0` | Treated as untrusted: acceptance script run first, then rebuilt from the provisioning script on a new box and data moved (`devops/provider-migration.md`), never patched in place |
| Acceptance shows port 3000 open from outside | Fails the gate: the app binds `127.0.0.1` and ufw denies; the server is not handed over |
| A step was done by hand and not committed | The next rebuild (or the drill) fails at that step; the acceptance script's "config in repo" check compares installed unit files with the repo copies |
| Attacker scans the new IP within minutes of creation | Phase 1 runs first and alone; until it passes, the only listener is SSH with keys (provider images with password SSH are hardened in the first minutes) |
| Data at 100×: provisioning the 30th client server | The same script and the same acceptance script; differences live only in the env file and a hosts inventory, so the 30th box takes as long as the 2nd |
| Twice / parallel: the provisioning script is rerun on a live server | Idempotent steps (`devops/vps-setup.md`); the deploy and timers are untouched; the acceptance script is read-only and safe any time |
| Clock or zone wrong on the new box | Acceptance fails `timedatectl` (UTC, synchronised); schedules and logs would drift otherwise (`backend/data/time-zones.md`) |

## Example — Standard, read-only acceptance script

```bash
#!/usr/bin/env bash
set -uo pipefail
Host="$1"
[[ "$Host" =~ ^[a-z0-9.-]{1,253}$ ]] || { echo "bad host"; exit 2; }
Fail=0
Check() { if eval "$2" >/dev/null 2>&1; then echo "PASS $1"; else echo "FAIL $1"; Fail=1; fi; }

Check "ssh password auth off" "sshd -T | grep -qx 'passwordauthentication no'"
Check "ssh root login off" "sshd -T | grep -qx 'permitrootlogin no'"
Check "ufw active" "ufw status | grep -q 'Status: active'"
Check "only 22/80/443 public" "! ss -Htln | awk '{print \$4}' | grep -vE '^(127\.[0-9.]+(%[a-z0-9]+)?|\[::1\]|10\.8\.0\.[0-9]+):' | grep -vE ':(22|80|443)\$'"
Check "clock in UTC" "timedatectl show -p Timezone --value | grep -qx UTC"
Check "clock synchronised" "timedatectl show -p NTPSynchronized --value | grep -qx yes"
Check "app runs as app" "[ \"\$(ps -o user= -C bun | sort -u)\" = app ]"
Check "env file root 600" "[ \"\$(stat -c '%U %a' /etc/app/app.env)\" = 'root 600' ]"
Check "health answers" "curl -fsS -m 5 https://$Host/health"
Check "cert valid 14+ days" "echo | openssl s_client -connect $Host:443 -servername $Host 2>/dev/null | openssl x509 -noout -checkend 1209600"
Check "backup timer active" "systemctl is-active --quiet pg-backup.timer"
Check "journald capped" "grep -rqs '^SystemMaxUse=' /etc/systemd/journald.conf.d/"
Check "no user crontabs" "! ls /var/spool/cron/crontabs/* 2>/dev/null | grep -q ."
Check "units match repo" "diff -q /etc/systemd/system/app@.service /opt/ops/systemd/app@.service"
exit "$Fail"
```

Run as root on the server (`sudo /opt/ops/acceptance.sh app.example.com | tee acceptance-$(date -u +%F).txt`) and store the output. It changes nothing, so it can run on an inherited box before anything else. `Host` is validated before it reaches `eval`, and every check string is a constant in the script. Checks that need the outside view (nmap of ports, a real alert arriving) stay manual in the Verify list. The journald check confirms a cap is configured; `devops/monitoring-logs.md` sets its value. Loopback addresses (including systemd-resolved, which `ss` prints as `127.0.0.53%lo:53`) and the private network `10.8.0.0/24` are not public listeners. Other stacks: Ansible or a cloud-init file can carry the same phases; the gates and the acceptance script stay.

## Verify

- [ ] `[M]` `nmap -p- <ip>` from outside shows 22, 80, 443 only.
- [ ] `[M]` The acceptance script prints no `FAIL`; its output is in the project memory with the date.
- [ ] `[M]` Restore log from gate 3 and the two alert messages from gate 6 exist with dates before the first real user.
- [ ] `[S]` Staging and production acceptance outputs differ only in host-specific lines.
- [ ] `[A]` The weekly acceptance timer's last run passed and its heartbeat is green.

## Pitfalls

- **Inviting users before backups were restored once** → the first incident finds an empty dump → gate 3.
- **Hand-fixing the server during setup** → the rebuild cannot reproduce it → everything in the repo.
- **Testing alerts only by reading their config** → the token was wrong and nothing arrives → fire each once.
- **Patching an inherited server in place** → unknown backdoors and drift stay → rebuild from the script.

## Related

`devops/vps-setup.md` · `devops/nginx-tls.md` · `devops/backups-restore.md` · `devops/deploy-zero-downtime.md` · `devops/monitoring-logs.md` · `devops/go-live-cutover.md`
