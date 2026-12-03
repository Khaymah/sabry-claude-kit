# On call as a solo developer

- **Situation:** "who answers if the site goes down at night", one freelancer running production for several clients, alerts at 3 am on a Friday, travelling or on a flight during an outage, Eid holidays, the client calls your personal phone for small things, a stolen laptop with SSH keys, charging for out-of-hours work.
- **Skip when:** the client has its own operations team that receives the alerts; you are only their escalation (then agree the escalation path and keep the access rules below).
- **Decision:** a solo developer is on call only within coverage hours written in the contract, with symptom alerts from every project going to one phone channel, a 15-minute acknowledge target for S1 alerts inside coverage, a one-page runbook card per project that works from a phone, automatic recovery for what can recover itself, a named backup person or a written unavailability notice when away, and out-of-hours work paid at an agreed premium. Coverage hours, response targets and premiums are defaults when the contract has none; the signed contract wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One or two production clients: alerts to phone, coverage hours in writing, runbook card, auto-restart |
| Standard | Several paying clients: paid coverage tiers, backup developer with limited rights, travel kit, weekly alert test, holiday plan |
| Advanced | 24/7 commitment: a rota with a partner freelancer, escalation after 15 minutes, handover notes, quarterly drill |

## Rules

### Minimum — always, never cut

- Coverage hours are in the contract (default: the business-hours tier of `practices/maintenance-contracts-sla.md`, Sunday–Thursday 09:00–18:00 Cairo, for S1 and S2; outside them best effort unless paid). Nothing outside coverage is promised verbally.
- Alerts are symptoms users feel, from `quality/observability/alerting.md`: site down 2 minutes, error spike, disk over 80%, backup heartbeat missing. One phone channel, distinct sound for "site down", project name first in every alert.
- Inside coverage: acknowledge an S1 alert within 15 minutes and send the client the first update within 1 hour (`practices/bug-triage-severity.md`).
- Services restart themselves (`Restart=on-failure` in systemd, `devops/process-manager-systemd.md`); the alert still fires if the restart loops.
- Runbook card per project, readable on a phone: rollback command, maintenance mode switch, how to block an IP, provider status pages, client contact, the message template for "we are investigating".
- Access from anywhere is key-based: SSH keys with a passphrase on an encrypted laptop, 2FA on every provider dashboard, no passwords in notes apps or chat.
- Alerts carry no personal data or secrets (counts, ids and links only).

### Standard — adds

- Out-of-hours work is billed: default 1.5× the hourly rate after hours, 2× on Friday, Saturday and public holidays, unless the retainer includes coverage (`practices/maintenance-contracts-sla.md`).
- Backup developer under NDA, with a personal account per project that can deploy the previous release and toggle maintenance mode, nothing more; one rollback rehearsed together per year.
- Absence plan: clients told 2 weeks before leave; no releases in the 3 working days before you leave; backup named or the unavailability window written to the client.
- A weekly test alert proves the phone channel still works; a monthly review deletes alerts that fired without action.
- Holidays (Eid, national holidays, Ramadan hours) are agreed per client at the start of the year.

### Advanced — adds

- A rota with a partner freelancer: handover note at shift change, escalation to the second person if not acknowledged in 15 minutes.
- A quarterly drill on staging: fake S1, the person on call follows only the runbook card.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Site-down alert at 03:00 Friday; contract covers weekdays only | Auto-restart has already tried; if still down, you act if the client pays weekend coverage, otherwise the client gets the automatic status message and you start at the agreed hour |
| S1 while you are on a 4-hour flight | Backup developer acknowledges after 15 minutes and rolls back or switches maintenance mode; without a backup, the client's admin sends the prepared status message from the runbook card |
| Same alert fires 40 times overnight (flapping) | Alert after 2 consecutive failures, one recovery message; grouped by project so the phone rings once per incident |
| Client calls your personal phone at 22:00 for a report question | Answered as S4 next working day; out-of-hours calls go through the agreed channel, and a repeat is billed per the contract |
| Two clients have S1 at the same time | Order by contract tier, then by impact: money and data exposure first, then full outage, then partial; the second client gets an update within the hour saying when you start |
| Laptop with SSH keys stolen in a café | Remove the laptop's public keys from every server and deploy target, rotate provider tokens it held, revoke its sessions (`security/secret-rotation-runbook.md`); the disk encryption bought time, not safety |
| Attacker sends a fake "server down, send me the root password" message claiming to be the hosting provider | Ignored; you check the provider dashboard yourself; nobody ever sends credentials by message |
| Data at 100×: you operate 12 client projects | One monitoring tool with a tag per project, one phone channel, alert titles start with the project; the card for each project is one tap away |
| Twice / parallel: you and the backup both start fixing the same outage | First to acknowledge owns it; the other only helps when asked (`practices/incident-postmortem.md`) |
| Eid holiday of four days | Agreed beforehand per client: covered at the holiday rate, or a written no-coverage window with auto-recovery and a status message ready |

## Example — Standard, runbook card (one per project)

```markdown
# <Client> · <Project> — on-call card
Health: https://app.client.com/ready (checks the database; `/health` is liveness only) · Uptime: <monitor link> · Errors: <tracker link>
Coverage: Sun–Thu 09:00–18:00 Cairo (S1, S2) · Weekend: paid, S1 only
Client contact for incidents: <name, phone> · Decision maker: <name>

Rollback:      ssh deploy@app "deploy <previous release SHA>"   (SHA in deploy log)
Maintenance:   ssh me@app "sudo touch /var/www/maintenance/ON"   (remove the file to end it)
Block an IP:   Cloudflare → Security → WAF → custom rule (2FA app needed)
Restart:       ssh me@app "sudo systemctl restart app@<live port> app-worker"   (live port in deploy log)
Providers:     Paymob status <link> · SMS provider status <link> · Hetzner status <link>

First message to client (S1):
"نحن على علم بالمشكلة ونعمل عليها الآن. التحديث القادم الساعة <hh:mm>."
```

The `deploy` user's key is restricted to the `deploy-entry` forced command (`devops/ci-cd.md`), so the rollback works from a phone without a shell; maintenance and restart use your personal sudo user and the Nginx flag file of `backend/reliability/maintenance-mode.md`. A backup developer gets the `deploy` rollback and the flag file only.

## Verify

- [ ] `[M]` Every client contract states coverage hours; the card for each project exists and opens on your phone.
- [ ] `[M]` `sudo systemctl kill -s SIGKILL app@<port>` on staging brings it back within 10 seconds (a plain SIGTERM counts as a clean exit, which `Restart=on-failure` does not restart) and the alert path still fires on a restart loop.
- [ ] `[S]` The weekly test alert arrived on the phone for the last 4 weeks.
- [ ] `[S]` The backup developer performed one rollback on staging this year with their own account.
- [ ] `[A]` An unacknowledged test page escalated to the second person after 15 minutes.

## Pitfalls

- **Coverage promised verbally** → every night becomes on call, unpaid → hours in the contract.
- **Alerts to email** → read at 10 am → one phone channel.
- **Only you can roll back** → a flight becomes a long outage → backup with limited rights.
- **Passwords in a notes app** → one lost phone exposes every client → keys, 2FA, vault.

## Related

`quality/observability/alerting.md` · `practices/incident-postmortem.md` · `practices/maintenance-contracts-sla.md` · `practices/release-rollback.md` · `devops/process-manager-systemd.md` · `security/secret-rotation-runbook.md`
