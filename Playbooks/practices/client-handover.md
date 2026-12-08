# Handing the project over to the client

- **Situation:** "the project is finished, hand it over", the client's own IT team or a new vendor takes over, transferring the repo, the domain is still on your name, API keys on your SMS account, the final payment is late, the client wants you to keep admin access "just in case", deleting client data from your laptop, the warranty start date.
- **Skip when:** you continue operating the system under a maintenance contract (`practices/maintenance-contracts-sla.md`); still do the asset inventory and the credential rotation below.
- **Decision:** handover is a signed checklist delivered with the final release: every account and asset is in the client's name with a recorded owner, 2FA holder and renewal date; every credential you knew is rotated; the repo moves with full history; the README and RUNBOOK are current; a restore from backup is shown working; admins are trained; open items and the warranty start date are listed; then your access is removed or cut to what a signed maintenance contract needs, and client data on your machines is deleted. The checklist items and warranty length are defaults when the contract has none; the contract's handover and payment terms win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any delivered project: asset inventory, rotated credentials, repo transfer, data deleted from your machines |
| Standard | Paying client: RUNBOOK, recorded restore, admin training, warranty terms, licence inventory, signed handover record |
| Advanced | Client's own dev team or a new vendor takes over: knowledge-transfer sessions, shadowed deploys, escrow if the contract asks |

## Rules

### Minimum — always, never cut

- Asset inventory: domain registrar, DNS, servers, database, backup storage, email/SMS/WhatsApp providers, payment gateway, app store accounts, analytics, error tracking, uptime monitor, repo. For each: owner email, 2FA holder, renewal date, monthly cost.
- Nothing remains on your personal accounts or card; assets that started there are transferred (domain auth code, app transfer, new provider account with new keys).
- Every secret you have seen is rotated at handover (database passwords, API keys, JWT signing keys, SMTP, admin users you created) and delivered through the client's vault, never chat or email body (`security/secret-rotation-runbook.md`).
- Every account, SSH key, deploy key and API token belonging to you or past contributors is listed and removed, except those a signed maintenance contract needs.
- Copies of client data on your machines (dumps, exports, uploads) are deleted, and the deletion is confirmed in writing.
- Handover never touches the running system as leverage: holding code or credentials until final payment is done only as the contract allows, and taking a live system down over a payment dispute is never done; the owner's lawyer decides on disputes.

### Standard — adds

- `README.md` gets a fresh clone running; `RUNBOOK.md` covers deploy, rollback, restore, renewals and who to call (`practices/documentation.md`).
- A restore from the latest backup to a scratch server is done in front of the client or recorded, with the time it took (`devops/backups-restore.md`).
- Admin training: two sessions, recorded, in the client's language; a short user guide for the daily tasks.
- Renewals calendar: domain, app store yearly fees, provider plans, certificates (auto-renewed, still monitored), hosting.
- Licence inventory of dependencies, fonts and paid assets is delivered (`practices/open-source-licences.md`).
- Warranty: start date = sign-off date; length (default 60 days); covers defects against signed SCOPE lines only; anything else is a change request.
- Alerts are rerouted to whoever operates the system after handover; nobody's phone is left as the only alert channel by accident.

### Advanced — adds

- Knowledge transfer: architecture walkthrough, two deploys done by the new team with you watching, then one rollback drill.
- Source escrow or signed tag archive when the contract asks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Final payment overdue at handover time | Follow the contract: repo transfer and credential delivery may wait for payment if the contract says so; the live system keeps running untouched; the owner's lawyer handles the dispute |
| Domain registered under your name three years ago | Unlock, send the auth code, client's registrar account accepts the transfer; DNS records exported first and checked after |
| SMS provider account and its billing are yours | Client opens their own account; new keys deployed; your old keys revoked after one day of traffic on the new ones; sender name re-registered if the provider requires it |
| App published under your Apple developer account | Use the store's app transfer to the client's organisation account; never delete and republish (users and reviews are lost) |
| Client wants you to keep admin access "just in case" | Only under a signed maintenance contract, as your own named account with the least role; otherwise removed on handover day |
| Attacker: an old contractor's SSH key is still in `authorized_keys` on production | Found by the access inventory (`ssh-keygen -lf <home>/.ssh/authorized_keys` for every user on each server lists each key's fingerprint and comment, ed25519 and ecdsa alike), compared with the agreed list, removed, and the deploy key rotated |
| Client's staff member who received the credentials leaves a week later | Client rotates by the RUNBOOK's rotation steps; your handover record shows who received what and when |
| Data at 100×: database is 200 GB and restore takes 3 hours | The RUNBOOK states the measured restore time and the backup schedule, so the client knows the real recovery time |
| Twice / parallel: handing over to the client's IT and their new vendor in the same week | One checklist and one vault; each party gets their own accounts; nobody shares a login |
| Bug reported on day 59 of a 60-day warranty | Covered if it violates a signed SCOPE line, fixed per `practices/bug-triage-severity.md`; a request reported as a bug but not in scope is a change request |

## Example — Standard, handover record

```markdown
# Handover — <Client> · <Project> · release v2026.03.14.1 (SHA 4f2c…)

| Asset | Owner email | 2FA holder | Renewal | Monthly cost | Done |
|---|---|---|---|---|---|
| Domain (registrar) | it@client | IT manager | 2027-01-10 | — | [x] |
| VPS + backups bucket | it@client | IT manager | monthly | USD 24 | [x] |
| Paymob merchant | finance@client | CFO | — | per transaction | [x] |
| Apple organisation account | it@client | IT manager | 2027-02-01 | USD 99/year | [x] |

- [x] All secrets rotated on 2026-03-15; new values in the client vault "<Project> prod"
- [x] Our accounts removed: GitHub org, VPS user, Paymob developer, Cloudflare (kept: none)
- [x] Repo transferred to github.com/<client-org> with full history and tags
- [x] Restore to a scratch server: 38 min for 12 GB, recorded
- [x] Training sessions 1 and 2 recorded; user guide delivered
- [x] Local dumps and exports deleted on 2026-03-15
Open items: BUG-40 (Minor, due 2026-04-10). Warranty: 2026-03-14 to 2026-05-12 (60 days), SCOPE defects only.
Received by: <name, title, date> · Delivered by: <owner, date>
```

## Verify

- [ ] `[M]` No asset in the inventory has your personal email as owner.
- [ ] `[M]` Secrets in production differ from those used before the handover date (rotation dates recorded).
- [ ] `[M]` `authorized_keys`, GitHub org members and provider users contain no one outside the agreed list.
- [ ] `[S]` The recorded restore exists with its duration; the RUNBOOK names the renewals.
- [ ] `[A]` The new team completed a deploy and a rollback without you typing.

## Pitfalls

- **Handing over passwords you still know** → you remain a liability in every future incident → rotate at handover.
- **Assets on your card** → a domain expires a year later and the site disappears → transfer before sign-off.
- **No restore shown** → the client discovers the backups are empty on the worst day → recorded restore.
- **Dumps left on your laptop** → a personal-data leak waiting to happen → delete and confirm in writing.

## Related

`practices/documentation.md` · `practices/maintenance-contracts-sla.md` · `practices/open-source-licences.md` · `devops/backups-restore.md` · `security/secret-rotation-runbook.md` · `security/personal-data.md`
