# Operations — TBD (project name)

> Template for `Plan/Project/08-operations.md`. Closes gate G5. Sources: `Playbooks/devops/monitoring-logs.md`, `Playbooks/devops/backups-restore.md`, `Playbooks/practices/solo-on-call.md`, `Playbooks/practices/incident-postmortem.md`, `Playbooks/practices/maintenance-contracts-sla.md`.
> Write it in the owner's language, headings and labels too; ids, status words, `TBD`, `Open:` and `N/A:` stay as written. Replace every `TBD`. A part that does not apply says `N/A: <reason>` once, a table in one row. Keep the order of the headings.
> Delete this note when the document is written.

## Uptime and alerts

- Outside uptime check: TBD (service, URL checked, interval, failures before alert)
- Alert channel: TBD (the phone app or chat, who receives it)
- Last test alert: TBD (date, did it reach the phone)

| Symptom alert | Threshold | First action |
|---|---|---|
| TBD (site down, disk, backup missing, error rate, certificate expiry) | TBD (value) | TBD (command or step) |

Rules: Playbooks/devops/monitoring-logs.md

## Logs

- App logs: TBD (exact command to read them)
- Web server logs: TBD (path)
- Error tracking: TBD (tool and project link, or N/A with the reason)
- Retention and size cap: TBD (days, size)

## Backups and restore

- What is backed up: TBD (database, uploaded files, config)
- Schedule: TBD (time and time zone, how often)
- Destination: TBD (bucket or service, separate provider from the server)
- Encryption: TBD (method, who holds the private key, never the key itself)
- Retention: TBD (daily, monthly, yearly counts)
- Missing-backup alert: TBD (how it fires)
- Last restore test: TBD (date, how long it took, row counts matched or not)
- Restore steps: TBD (path to the written procedure)

Rules: Playbooks/devops/backups-restore.md

## Incidents

- Who answers: TBD (name, phone)
- Backup person: TBD (name and what they may do, or none and what users are told)
- Hours covered: TBD (days, hours, time zone)
- Outside those hours: TBD (best effort or paid cover)
- Acknowledge target: TBD (minutes for the worst severity)

| Severity | Meaning here | Update cadence |
|---|---|---|
| TBD (one row each: SEV1, SEV2, SEV3) | TBD (example from this system) | TBD (how often the client or users hear) |

- First moves: TBD (rollback command, maintenance mode, who to call)
- Incident log kept in: TBD (path or tool)
- Postmortems go to: TBD (path, due within how many working days)

Rules: Playbooks/practices/incident-postmortem.md

## Support

- Channel: TBD (where users or the client report problems)
- Support hours: TBD (days, hours, time zone)

| Severity | First response | Work starts |
|---|---|---|
| TBD (one row each: S1, S2, S3, S4) | TBD (time) | TBD (time or release) |

- Terms come from: TBD (contract annex, published page, or owner's decision)

Rules: Playbooks/practices/maintenance-contracts-sla.md

## Renewals calendar

| Item | Renews on | Paid by | Auto-renew | Reminder |
|---|---|---|---|---|
| TBD (domain, certificate, hosting, provider plan) | TBD (date) | TBD (account owner) | TBD (yes or no) | TBD (days before, who is told) |

## Pointers

- README: TBD (path, last checked against production on which date)
- RUNBOOK: TBD (path, last checked against production on which date)
- Release plan: TBD (path to 07-release.md)

## Service level (Advanced)

- Uptime target: TBD (percentage, the journey measured, the monitor)
- Planned maintenance notice: TBD (how long before, to whom)
- Incident drill: TBD (last date, findings closed or not)

Rules: Playbooks/practices/solo-on-call.md
