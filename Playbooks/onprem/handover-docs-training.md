# Handover documents and training for on-prem installs

- **Situation:** "what do we leave with the client after the install", the client's admin has never seen the product, "how do I renew the license / restore / rotate the certificate", the install passed but nobody signed anything, the same questions arrive after every install, the admin leaves the company.
- **Skip when:** we operate the system ourselves and the client has no admin (`practices/client-handover.md` covers asset transfer; here only the on-prem package matters).
- **Decision:** every install ships the same documentation set, versioned with the release, and is closed by a signed acceptance checklist and one recorded admin training session; the client's admin can restart, restore, renew the license, rotate certificates and open a support request using only the documents. Assets, credentials, repo transfer and account inventory are in `practices/client-handover.md`; how the docs are written and kept current is `practices/documentation.md`; neither is repeated here. Contents and session length are defaults when the contract has none; the signed acceptance and a working restore are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any on-prem install: install record, admin guide, runbooks, support channel, acceptance checklist signed |
| Standard | Paying client with its own admin: upgrade guide, architecture diagram, recorded training, restore shown working, license and certificate runbooks tested |
| Advanced | Regulated or multi-site client: translated guides, two training sessions, security handover pack, dry-run upgrade witnessed by the client |

## Rules

### Minimum — always, never cut

- The package is one folder `docs/` in the bundle and a PDF copy handed over: `install-record`, `admin-guide`, `runbooks/`, `support`, `acceptance-checklist`. Docs are built in the release job, so the version in them equals the installed version.
- Install record: instance name and `InstanceId`, version, install date, server names and OS, paths (`/opt/<product>/releases/<version>/` and `current`, `/etc/<product>/`, `/var/lib/<product>/`, `/var/log/<product>/`; `PRODUCT_CONFIG` value), ports, Postgres location, Nginx site, certificate expiry, license `LicenseId` and `SupportUntil`, who installed it. No passwords in it.
- Runbooks, each one page with numbered commands and the expected output: restart services (`systemctl restart <product>.target`), check health (`<product>ctl doctor`, `<product>ctl status`; `/healthz` answers only `ok` or `fail`, the detail is `/api/v1/system/status` for an admin), backup and restore (`<product>ctl backup`, `<product>ctl restore`), rotate TLS certificate, renew the license (`<product>ctl license request`, `install`, `show`; states `Valid`, `Expiring`, `Grace`, `Expired`), add the first admin back (break-glass, `devops/break-glass-access.md`), disk full, create a support bundle (`<product>ctl support-bundle`).
- Support channel documented on the first page: email address and phone with coverage hours, what to include (the support bundle, version, time), severity table from the contract, and how to reach us for S1.
- Acceptance checklist is signed by the client's named person and by us, dated, with open items listed; the warranty and AMC start dates come from this date (`onprem/pricing-contracts-sla.md`).
- A restore from a real backup to a scratch database is done during the handover, in front of the client's admin, and its time is written in the record (`devops/backups-restore.md`).

### Standard — adds

- Admin guide sections: first run and users, roles, settings by name, modules and how a license enables them, backups and where they go, monitoring, logs, audit trail, what is safe to change and what needs us.
- Upgrade guide: verify the bundle, preflight, take a backup, run `<product>ctl upgrade`, check, `<product>ctl rollback` on failure; it states the support window: patches go to the last two minor lines only, so a client more than two minors behind upgrades before a fix is offered; includes the failure messages seen in practice (`onprem/upgrade-migrations-rollback.md`).
- Architecture diagram on one page: the services, Postgres, Nginx, storage, ports and flows, what talks to the outside (nothing, for air-gapped), where data lives, trust boundaries; built from the same source as the release docs.
- Runbooks tested by someone who did not write them (the client's admin runs the restore and the certificate rotation on staging or a copy before sign-off).
- Admin training: one 2-hour session (remote or onsite), recorded with the client's consent, in the client's language; covers daily tasks, the runbooks, how to read `doctor` (`OK`, `WARN`, `FAIL`), how to open a support request; ends with the admin doing a restart and a license check alone.
- Acceptance checklist covers: install verified by hash and signature, `doctor` with no `FAIL`, login by the client's identity source (`onprem/identity-ldap-sso.md`), backup and restore proven, monitoring on, license active, TLS valid, time sync checked, security handover items delivered (`onprem/security-handover.md`), docs delivered, training done, support channel tested by a real ticket.
- A second named admin is trained or listed by the client; the doc says who it is.
- Handover documents are updated with each upgrade; the upgrade closes with the changed pages and release notes.

### Advanced — adds

- Guides in Arabic and English with the same structure; screenshots from the client's own instance.
- Two sessions (admin and operator), plus a witnessed dry-run upgrade on a copy and a go/no-go signed by the client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client's admin leaves the company | The docs and the recorded session let a new admin start; a refresher session is billable, the next AMC review asks for a new named contact |
| Client refuses to sign until a feature arrives | Acceptance lists it as an open item with a date; warranty starts on signature, not on delivery; partial acceptance is allowed only for listed items |
| Air-gapped client, docs only on USB | PDF and Markdown both in the bundle; no external link is needed to follow a runbook |
| Restore demo fails in front of the client | Handover stops; the cause is fixed and the demo repeated; no signature on a failed restore |
| Data at 100×: 100 installs, each with its own docs | Docs generated from templates plus the instance's install record at release time; one source of truth per release, no hand-edited copies (`practices/documentation.md`) |
| Twice / parallel: two people sign different checklist versions | The checklist file carries the release version and a hash; only the one named in the contract counts |
| Client asks for the source of the runbooks | Delivered as Markdown; ours to license, usable freely inside the client |
| Upgrade changes a command name | The upgrade guide and runbook change in the same release; CI fails if a command in a runbook is not found in `<product>ctl --help` |

## Example — Standard, acceptance checklist

```md
Acceptance checklist, instance: <InstanceId>, version: <version>, date: <date>

[ ] Bundle verified: sha256 and signature match
[ ] <product>ctl doctor: no FAIL; GET /healthz returns ok
[ ] Login works through the client's directory (LDAP or SSO)
[ ] Backup taken; restore to scratch database done in front of the client, time: ___ min
[ ] Monitoring and alert email received (test alert)
[ ] TLS certificate valid until: ___; time sync offset: ___ s
[ ] License state Valid: LicenseId ___, SupportUntil ___ (<product>ctl license show)
[ ] Security handover items delivered (list attached)
[ ] Docs delivered: install record, admin guide, upgrade guide, runbooks, diagram
[ ] Admin training done and recorded; second admin: ___
[ ] Support ticket opened and answered within the tier time

Open items (with dates): ___
Warranty starts: ___    AMC starts: ___
Signed for the client: ___ (name, role)    Signed for us: ___
```

CI check for runbooks:

```bash
grep -rhoE '<product>ctl [a-z-]+' docs/runbooks | sort -u | while read -r _ C; do <product>ctl "$C" --help >/dev/null || exit 1; done
```

Other stacks: none; the set is the same for any stack.

## Verify

- [ ] `[M]` the signed checklist exists, lists the open items and the restore time, and the install record has `InstanceId` and version.
- [ ] `[M]` the client's admin finds the support contact and the restart runbook in under a minute without help.
- [ ] `[S]` the admin runs the license renewal and the certificate rotation runbooks on a copy alone, and both work as written.
- [ ] `[S]` the recording exists and the second admin is named.
- [ ] `[S]` the CI check finds every runbook command in `<product>ctl --help`.
- [ ] `[A]` Arabic and English guides have the same sections; the witnessed upgrade dry run is signed.

## Pitfalls

- **Docs written after the install, by memory** → wrong paths and versions → generated at release time from the manifest and the install record.
- **Passwords in the install record** → the document leaks the system → record where secrets are stored (`security/secrets.md`), never the values.
- **Signing the checklist before the restore works** → the first real failure is a data loss with no proof anyone tested → the restore is a precondition.
- **One long manual** → nobody finds the restart steps at 3 am → one page per runbook with expected output.
- **Training with only the project sponsor** → the admin who runs it never saw it → the named admin attends.

## Related

`practices/client-handover.md` · `practices/documentation.md` · `onprem/security-handover.md` · `onprem/pricing-contracts-sla.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/diagnostics-support-bundle.md` · `onprem/onsite-backup-monitoring.md` · `onprem/license-file-activation.md` · `devops/backups-restore.md`
