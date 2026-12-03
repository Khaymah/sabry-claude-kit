# Break-glass access to servers and accounts

- **Situation:** "what if you are unreachable and the site is down", the owner's laptop with the SSH key is lost, the 2FA phone is broken, the client wants a way in without depending on the freelancer, emergency root or database access, "who else can get into the server", handing a client the keys at the end of a contract.
- **Skip when:** application-level emergency access: SSO fallback owner (`backend/auth/sso-saml-oidc.md`), clinical break-glass (`domains/healthcare/patient-records.md`), staff acting as a user (`backend/auth/impersonation.md`). Normal day-to-day access is `devops/vps-setup.md`.
- **Decision:** every client has one sealed emergency path per critical system (server shell, provider console, DNS and registrar, backup decryption key, payment dashboard), held in a per-client password-manager vault with emergency access granted to one named person at the client and stored offline as a second copy; the server path is a hardware-backed SSH key (`ed25519-sk`) on the `admin` user plus `admin`'s sudo password for the provider console; every use sends an alert to the owner and the client immediately, and everything it exposed is rotated within 24 hours.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production client: recovery codes and a second way into every account in the password manager, a written runbook off the server |
| Standard | Paying client: per-client emergency vault with a named client contact, hardware break-glass SSH key, use alert, rotation after use, drill twice a year |
| Advanced | Regulated or large: two-person rule (vault release needs two approvers), break-glass sessions recorded, access reviewed quarterly by the client |

## Rules

### Minimum — always, never cut

- No account exists whose only way in is the owner's phone or laptop: registrar, DNS, VPS provider, backup bucket, email, payment gateway, error tracking, CI. Each has 2FA and its recovery codes in the password manager.
- The runbook (where the vault is, which step opens which system, whom to call) lives outside the server and outside the owner's devices; the client knows where it is.
- Break-glass credentials are per client. One master key that opens every client's server turns one leak into all clients.
- The break-glass path never bypasses logging: SSH logins, console logins and `sudo` stay in the journal and are shipped off the box (`devops/log-shipping.md`).
- No shared root password, no password SSH, no root SSH, even for emergencies (`devops/vps-setup.md`); the provider's web console with `admin`'s password is the path when SSH itself is broken.

### Standard — adds

- A hardware security key generates the break-glass SSH key (`ssh-keygen -t ed25519-sk -O verify-required`), so a copied key file is useless without the device and its PIN; its public key sits in `admin`'s `authorized_keys` as `verify-required sk-ssh-ed25519@openssh.com … acme breakglass` (the option makes sshd demand the PIN); the device is in the client's safe, the PIN in the vault.
- A watcher unit alerts on every SSH login with the break-glass key fingerprint and every console login, naming the host and source IP, to the owner and the client.
- The vault uses the password manager's emergency-access feature (or a sealed printout in the client's safe): the client's named person can request it, and the owner is notified with a waiting period they can deny.
- After any use, within 24 hours: rotate what was seen (admin password, vault items opened, any key used), review the journal for what was done, and write a short incident note (`practices/incident-postmortem.md`).
- Drill twice a year with the client's contact: open the vault, log in on staging with the hardware key, confirm the alert arrived, rotate.

### Advanced — adds

- Vault release requires two approvers (owner and client), and the break-glass session runs inside `script` or a session recorder whose log is shipped off the box.
- The client reviews the list of people with any production access every quarter and signs it.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Owner in hospital, site down, client's contact must act | Contact requests emergency access, the waiting period passes, they follow the runbook: provider console, restart the unit, or call the backup engineer named in the runbook |
| Owner's laptop with the daily SSH key is stolen | Break-glass key used from another machine to remove the stolen key from `authorized_keys`; the alert confirms the use; the CI deploy key is unaffected (`devops/ci-cd.md`) |
| The private key file of the break-glass key is copied by an attacker | Useless without the hardware device (the file holds only a handle), and the `verify-required` option on the `authorized_keys` line makes sshd refuse a signature made without the PIN |
| Someone logs in with the break-glass key at 03:00 without an incident | The alert reaches the owner and the client within a minute; the owner revokes the key, rotates, and investigates from shipped logs |
| SSH daemon broken by a bad config | Provider web console, login as `admin` with the password from the vault, fix `/etc/ssh/sshd_config.d/`, `sshd -t`, reload |
| 2FA phone for the DNS provider lost | Recovery codes from the vault; new 2FA device enrolled; the used codes regenerated |
| Contract ends and the client takes over | Vault items transferred to the client's own manager, our keys removed from `authorized_keys`, our users removed from every account, client confirms each in writing |
| Data at 100×: 40 client servers | 40 separate vaults and keys, one inventory listing which key opens which host; a drill rotates through clients, a few per quarter |
| Twice / parallel: owner and client's contact both use break-glass during one outage | Both logins alert; the runbook names one incident lead and one channel, so two people do not fix the same thing in opposite directions |
| Break-glass key's public key left on a decommissioned server image | The provisioning script installs it per host; servers being deleted are wiped (`devops/provider-migration.md`), and a snapshot never becomes a template for another client |

## Example — Standard, key and login alert

```bash
ssh-keygen -t ed25519-sk -O verify-required -O resident -O application=ssh:acme-breakglass -C "acme breakglass" -f ~/.ssh/acme_breakglass
ssh-keygen -lf ~/.ssh/acme_breakglass.pub
```

```bash
#!/usr/bin/env bash
set -uo pipefail
Fingerprint=$(cat /etc/app/breakglass.fpr)
[[ "$Fingerprint" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || { echo "bad fingerprint file"; exit 1; }
journalctl -f -n 0 -o cat SYSLOG_IDENTIFIER=sshd + SYSLOG_IDENTIFIER=sshd-session + SYSLOG_IDENTIFIER=login | while read -r Line; do
  case "$Line" in
    *"Accepted publickey for admin"*"$Fingerprint"*) /usr/local/bin/notify "$(hostname): BREAK-GLASS SSH login: ${Line:0:200}" ;;
    *"session opened for user admin"*) [[ "$Line" == *"login"* ]] && /usr/local/bin/notify "$(hostname): console login as admin" ;;
  esac
done
```

```ini
[Unit]
Description=Break-glass login alert
After=systemd-journald.service

[Service]
ExecStart=/usr/local/sbin/breakglass-watch
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

The first command runs on the owner's machine with the hardware key inserted; `-O resident` stores the key handle on the device so it can be used from any machine (`ssh-keygen -K` recovers it), and `verify-required` asks for the PIN on every use. The fingerprint printed by `ssh-keygen -lf` goes into `/etc/app/breakglass.fpr` (root, `600`), and the `.pub` line into `/home/admin/.ssh/authorized_keys` prefixed with the `verify-required` option, because sshd enforces the PIN only when that option is on the line. OpenSSH 9.8+ logs logins as `sshd-session`, hence both identifiers. sshd logs the fingerprint of the key that logged in, so the watcher alerts only on the break-glass key; `notify` is the alert script of `devops/process-manager-systemd.md`. `Restart=always` is right here: this watcher is meant to run forever. Other stacks: AWS uses an emergency IAM role with MFA and a CloudTrail alarm on its `AssumeRole` instead of an SSH key (`devops/client-cloud-aws-basics.md`).

## Verify

- [ ] `[M]` For each account in the client inventory, the vault holds 2FA recovery codes and the runbook says how to use them.
- [ ] `[S]` Log in on staging with the break-glass key: the alert names host and IP within a minute; a login with the daily key sends nothing.
- [ ] `[S]` Copy the key file to another machine without the device: login fails.
- [ ] `[S]` The last drill note is under 6 months old and lists the rotated items.
- [ ] `[A]` A vault release with one approver is refused.

## Pitfalls

- **Emergency root password shared by WhatsApp** → lives forever in chats and backups → hardware key and vault.
- **One break-glass key for all clients** → one leak opens everything → per-client keys.
- **Break-glass without an alert** → silent misuse → watcher on the fingerprint.
- **Never rotating after use** → the revealed secret stays valid → rotate within 24 hours.

## Related

`devops/vps-setup.md` · `devops/disaster-recovery-drill.md` · `devops/log-shipping.md` · `security/secrets.md` · `practices/incident-postmortem.md` · `backend/auth/impersonation.md`
