# Release plan — TBD (project name)

> Template for `Plan/Project/07-release.md`. Closes gate G4. Sources: `Playbooks/practices/release-rollback.md`, `Playbooks/devops/go-live-cutover.md`, `Playbooks/devops/migrations-in-deploy.md`, `Playbooks/devops/monitoring-logs.md`, `Playbooks/devops/backups-restore.md`, `Playbooks/practices/solo-on-call.md`.
> Write it in the owner's language, headings and labels too; ids, status words, `TBD`, `Open:` and `N/A:` stay as written. Replace every `TBD`. A part that does not apply says `N/A: <reason>` once, a table in one row. Keep the order of the headings.
> Delete this note when the document is written.

A plan, written before deploying. What happened at the deploy (dates, results) is the evidence of gate G5, not of this document.

## Environments

| Environment | Address | Who deploys | Where secrets live |
|---|---|---|---|
| TBD (one row each: local, staging, production) | TBD (URL or host) | TBD (person or CI job) | TBD (file path or vault, never the values) |

- Hosting: TBD (provider, VPS size, Nginx and systemd service names)

## Release

- Release tag: TBD (for example v2026.03.14.1)
- What is deployed: TBD (the build that goes to the server, made from the tag)
- Planned production date: TBD (date and time with time zone, not before a weekend or a peak day)
- What users will notice: TBD (changelog in their language, or link)

Rules: Playbooks/practices/release-rollback.md

## Release artifact (Standard+)

- Commit SHA: TBD (full 40 characters)
- Artifact: TBD (file name, where CI stores it, checksum)
- Run on staging: TBD (date, the same artifact or not)

## Deploy steps

In order. Each step is a command or a named action.

| Step | Command or action | Who | Expected result |
|---|---|---|---|
| TBD (number) | TBD (exact command) | TBD (person or job) | TBD (what shows it worked) |

## Database migrations

- Migrations in this release: TBD (file names, or none)
- When and how they run: TBD (command, before or after the switch)
- Backward compatible while deploying: TBD (yes or no: can the old release run on the new schema)
- Long or locking steps: TBD (table and measured time on staging, or none)

Rules: Playbooks/devops/migrations-in-deploy.md

## Rollback

- Previous release kept: TBD (where on the server, how many are kept)
- Rollback command: TBD (exact command)
- Who decides, and how fast: TBD (name, time limit)
- Fix forward instead when: TBD (data already written in a new shape, or other cases)

## Post-deploy checks

- Health check: TBD (URL, expected status and body)
- Smoke journey: TBD (one critical journey, steps and expected result)
- Watch period: TBD (minutes, and what is watched)

## Go-live plan (Standard+)

For the first go-live. For a later release of a live system, write `N/A: <reason>`.

- Go or no-go decided by: TBD (name, and when)
- To check before go: TBD (the list: restore test, alerts, live provider keys, test accounts removed, first admin with MFA)
- Legacy data: TBD (import rehearsals and who signs the totals, or N/A with the reason)
- Old system: TBD (when it becomes read-only and how long it stays readable, or N/A with the reason)

Rules: Playbooks/devops/go-live-cutover.md

## Operations plan (Minimum only)

What will run in production. The proof that it runs belongs to gate G5.

- Uptime check: TBD (service, URL to check, where the alert goes)
- Backups: TBD (what, schedule, off-server destination, retention)
- Restore: TBD (the steps that will be used to prove one)
- Incidents: TBD (who answers, on which days and hours)

Rules: Playbooks/devops/backups-restore.md
