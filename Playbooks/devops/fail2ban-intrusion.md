# fail2ban and intrusion signals

- **Situation:** thousands of SSH attempts in `auth.log`, bots scanning `/wp-login.php` and `/.env`, "ban IPs that hit the rate limit", "would I know if someone logged into the server?", fail2ban banning nothing behind Cloudflare, I banned myself.
- **Skip when:** the base `sshd` jail on a new server (`devops/vps-setup.md` installs it); per-account login lockout inside the app (`security/brute-force-lockout.md`); floods worth an edge provider (`devops/cloudflare-ddos-waf.md`).
- **Decision:** fail2ban bans through ufw with three jails: `sshd`, `nginx-limit-req` (only when clients reach Nginx directly), and `recidive` for repeat offenders; behind Cloudflare, bans move to Cloudflare because origin bans see only proxy IPs; every successful SSH login and every unexpected listening port sends an alert, because a ban list stops noise, not a real intruder. Ban times and thresholds are defaults when the project has none; login alerts are absolute on production servers.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server with public SSH: `sshd` jail, ufw ban action, own access path known (provider console) |
| Standard | Production: `recidive`, `nginx-limit-req` when not behind a proxy, SSH login alert, weekly listening-port check |
| Advanced | Regulated data or many servers: set-based nftables bans, file-integrity checks (AIDE), auditd alerts, central ban list |

## Rules

### Minimum — always, never cut

- `banaction = ufw` in `/etc/fail2ban/jail.d/*.local`, never edits to `jail.conf` (package upgrades overwrite it).
- `ignoreip` holds `127.0.0.1/8 ::1` and the outside uptime checker's addresses; never a dynamic home or office IP as a substitute for keys (`devops/vps-setup.md`).
- Know how to get in when banned: the provider's web console, then `fail2ban-client set sshd unbanip <ip>`.
- fail2ban is noise reduction, not authentication: SSH stays key-only, so a ban that never fires is not a hole.

### Standard — adds

- `recidive`: an IP banned 5 times in a day is banned on all ports for a week.
- `nginx-limit-req` jail on `/var/log/nginx/error.log` when clients connect to Nginx directly: an IP that keeps tripping `limit_req` is banned for an hour (`devops/nginx-tls.md` sets the zones).
- Behind Cloudflare, origin jails on Nginx are off: the TCP peer is always a Cloudflare address, and ufw already admits only Cloudflare's ranges (`devops/cloudflare-ddos-waf.md`). Repeat offenders are blocked with Cloudflare rules instead.
- Every successful SSH session start sends one alert (user, source IP, host) through `pam_exec` marked `optional` with a 5 s timeout, so a broken alert never blocks a login.
- A weekly timer compares `ss -ltnH` against the expected list (22, 80, 443 public; 5432, 6432, app ports on `127.0.0.1`) and alerts on any difference.
- A suspected intrusion (unknown login, unknown key, unknown process as `app`) means rebuild from the repo and backups (`devops/disaster-recovery-drill.md`) and rotate every secret; never "clean" the box and keep running.

### Advanced — adds

- `banaction = nftables[type=allports]` so bans are set lookups, not one rule per IP.
- AIDE daily check of `/etc`, `/usr/local/bin`, `/srv/app/releases` and `authorized_keys` files, alerting on change outside a deploy.
- auditd rules from `devops/vps-setup.md` shipped off the box (`devops/log-shipping.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Botnet tries SSH passwords from 5,000 IPs, 2 tries each | Few reach `maxretry`; nothing gets in because password auth is off; the log noise is the cost, not a risk |
| Data at 100×: 20,000 IPs banned at once | One ufw/iptables rule per IP is checked linearly per packet; switch to the nftables set action (constant-time lookup) or block at Cloudflare |
| Site behind Cloudflare, `nginx-limit-req` jail enabled | It would ban the client's real IP at ufw, which never connects; the jail is disabled and the rule goes to Cloudflare |
| The owner's IP gets banned after a wrong key loop | Provider console, `unbanip`; the IP is not added to `ignoreip` if it is dynamic |
| Unknown successful SSH login as `admin` at 02:00 Cairo | Alert arrives with the source IP; the owner revokes the key, treats the server as compromised, and starts the rebuild runbook |
| `app` user starts listening on port `4444` | The weekly port check (or AIDE and process alerts at Advanced) flags it; treated as an intrusion, not a bug |
| fail2ban restarted during an attack | Bans are restored from its database; the attack does not get a fresh window |
| Twice / parallel: one IP trips `sshd` and `recidive` | Two bans with different scopes; each expires on its own schedule; unbanning one leaves the other |
| Uptime checker hits the rate limit during a deploy retry storm | Its addresses are in `ignoreip`, so monitoring keeps working and the alert stays truthful |
| Login alert service (Telegram) down | `pam_exec` times out after 5 s and the login proceeds; the failure is logged, not a lockout |

## Example — Standard, jails and login alert

```ini
[DEFAULT]
banaction = ufw
banaction_allports = ufw
ignoreip = 127.0.0.1/8 ::1 203.0.113.50 203.0.113.51

[sshd]
enabled = true
maxretry = 4
findtime = 10m
bantime = 1h

[nginx-limit-req]
enabled = true
port = http,https
logpath = /var/log/nginx/error.log
maxretry = 10
findtime = 1m
bantime = 1h

[recidive]
enabled = true
logpath = /var/log/fail2ban.log
maxretry = 5
findtime = 1d
bantime = 1w
```

```bash
#!/bin/bash
[ "${PAM_TYPE:-}" = "open_session" ] || exit 0
Message="$(hostname): SSH login ${PAM_USER:-?} from ${PAM_RHOST:-?} at $(date -u +%FT%TZ)"
timeout 5 /usr/local/bin/notify "$Message" || true
exit 0
```

```bash
set -euo pipefail
install -m 755 /root/ssh-login-alert /usr/local/bin/ssh-login-alert
grep -q ssh-login-alert /etc/pam.d/sshd || echo 'session optional pam_exec.so /usr/local/bin/ssh-login-alert' >> /etc/pam.d/sshd
fail2ban-client -t
systemctl restart fail2ban
fail2ban-client status
```

The first block is `/etc/fail2ban/jail.d/app.local` and replaces the `sshd.local` that `devops/vps-setup.md` wrote (delete that file, so one place holds the `sshd` values); the `203.0.113.x` addresses stand for the uptime checker's published IPs. Drop the `nginx-limit-req` section on a server behind Cloudflare. `notify` is the sender from `devops/monitoring-logs.md`; the login alert script runs as root from PAM, so it takes only `PAM_*` values and never reads user-controlled files. `banaction_allports` makes `recidive` ban through ufw too (its stock action is iptables). `fail2ban-client -t` tests the configuration before the restart. Other stacks: CrowdSec is acceptable when the client already runs it; keep the same login alert and port check.

## Verify

- [ ] `[M]` `fail2ban-client status sshd` shows the jail; from a test VPS, 5 failed key logins produce a ban visible in `ufw status`.
- [ ] `[S]` `fail2ban-client status` lists `sshd`, `recidive` and, when not behind a proxy, `nginx-limit-req`.
- [ ] `[S]` An SSH login sends the alert within 10 seconds; with the network to the alert service blocked, login still succeeds.
- [ ] `[S]` Starting `nc -l 4444` as a test triggers the port-check alert on its next run.
- [ ] `[A]` `aide --check` after a deploy reports only the new release directory.

## Pitfalls

- **Editing `jail.conf`** → lost on upgrade → `jail.d/*.local`.
- **Nginx jails behind Cloudflare** → useless bans, false sense of protection → Cloudflare rules.
- **`pam_exec` as `required`** → a broken script locks everyone out → `optional` with a timeout.
- **Cleaning a compromised server** → hidden persistence survives → rebuild and rotate.

## Related

`devops/vps-setup.md` · `devops/cloudflare-ddos-waf.md` · `devops/nginx-tls.md` · `security/brute-force-lockout.md` · `devops/disaster-recovery-drill.md` · `devops/log-shipping.md`
