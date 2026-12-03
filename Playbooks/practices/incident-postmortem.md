# Incidents and postmortems

- **Situation:** "the site is down", a client reports seeing another company's data, customers charged twice, a leaked key, "what do we tell the client", the same outage for the third time, writing up what happened.
- **Skip when:** a bug with no user impact found in development (a normal issue); setting up the alerts that start incidents (`devops/monitoring-logs.md`, `quality/observability/alerting.md`).
- **Decision:** one incident owner declares the incident and its severity, mitigates before investigating (roll back, turn the feature off, block the abuse), keeps a timestamped log, updates the client on a fixed cadence, preserves evidence before wiping anything, and within 5 working days writes a blameless postmortem with numbers, root causes and action items that have owners and dates and are tracked to done. Severity names, cadences and the template are defaults when the project has none; the client contract's terms win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any production incident: one owner, mitigate first, a log, a short postmortem for SEV1 and SEV2 |
| Standard | Paying client: severity table, client update cadence, evidence preservation, action items tracked, monthly review of open items |
| Advanced | SLA or regulated data: status page, on-call rota, legal and regulator notification steps rehearsed, incident drills |

## Rules

### Minimum — always, never cut

- Severity: SEV1 = site down, data loss, data exposed to the wrong party, or money wrong for many users (a money error for a single customer is S1 in `practices/bug-triage-severity.md` and takes the hotfix path, but runs on the SEV2 update cadence); SEV2 = a core flow broken for some users; SEV3 = degraded, with a workaround.
- One incident owner (the first responder until handed over). Only the owner changes production; others investigate and propose.
- Mitigate first: roll back (`practices/release-rollback.md`), switch the feature off, scale, block an IP or key. Root cause comes after users are safe.
- Keep a log while it happens: UTC time with Cairo local time beside it, what was seen, what was done. Memory after the fact is wrong.
- Preserve evidence before restarting or wiping: `journalctl` export for the window, Nginx logs, a provider snapshot when compromise is possible. Logs get rotated (`devops/monitoring-logs.md`).
- A suspected leak of a secret: rotate it immediately (`security/secrets.md`); do not wait for proof.
- The postmortem is blameless: it names systems and decisions, never people as the cause.

### Standard — adds

- Client updates: SEV1 every 30 minutes, SEV2 every 2 hours, until resolved, even when the update is "no change, next update at 14:30 Cairo".
- Exposure of personal data to the wrong party is SEV1 and also a personal-data incident: list affected tenants and records from access logs, and follow the notification duty and deadline the client's lawyer confirms under Egypt's Personal Data Protection Law (151/2020) and any contract term; those deadlines are recorded in the runbook, not assumed (`security/personal-data.md`).
- Money incidents (double charges, wrong totals): stop the job or endpoint first, reconcile against the provider, and refund through the normal idempotent refund flow (`backend/data/money.md`, `backend/reliability/idempotency.md`), never by hand-edited rows.
- Postmortem within 5 working days for SEV1 and SEV2: summary, impact in numbers (users, orders, minutes, money), timeline, root causes (usually more than one), what went well, action items each with owner, date and ticket.
- Open action items are reviewed monthly; an incident that repeats with an open action item escalates that item to the top.

### Advanced — adds

- Status page updated by the incident owner; on-call rota with handover notes.
- A yearly incident drill (game day) on staging with a fake SEV1.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client says "I can see another company's invoices" | SEV1: roll back or disable the endpoint within minutes; preserve logs; query access logs for requests where the session tenant differs from the record's tenant; fix adds the tenant condition to the query and a test that tenant B gets `404`; notification per the lawyer's confirmed rules |
| Ongoing intrusion (unknown process, new SSH key) | Snapshot the server for evidence, isolate it (firewall to your IP only), rotate every secret and key it held, rebuild from the repo and backups (`devops/disaster-recovery-drill.md`) rather than cleaning in place |
| A payment job charged 300 customers twice overnight | Stop the queue for that job, list duplicates with one `GROUP BY "TenantId", "OrderId" HAVING count(*) > 1` over successful charges in the night's window (index on `"CreatedAt"`, not a scan of 2 million payments), refund the extra charges through the refund flow with an idempotency key per refunded charge, message the customers; the postmortem adds a unique key on `("TenantId", "IdempotencyKey")` so a retry cannot charge again |
| Incident happens during a release | Release frozen; only the incident owner deploys, and only the fix or the rollback |
| Two engineers each restart and change config at the same time | Not allowed: one owner applies changes; conflicting simultaneous changes are what turn a SEV2 into a SEV1 |
| Data at 100×: outage hits 50,000 users | Communication through the status page or one in-app banner and one bulk message, never individual replies; support gets a prepared answer |
| Logs needed for the window have been rotated | Prevented by exporting the window at declaration; journald keeps 30 days (`devops/monitoring-logs.md`) |
| Timeline written in mixed times around the October DST change | All entries in UTC with the Cairo time computed per entry, so the hour that repeats in Cairo is unambiguous |
| Twice / parallel: the same alert fires again during the incident | Attached to the open incident, not a new one; the owner decides whether severity changes |
| The same root cause as an incident two months ago | The postmortem links the earlier one and states why its action item did not prevent this; that item becomes the top priority |

## Example — Standard, evidence capture and postmortem template

```bash
set -euo pipefail
Id="$1"
Since="$2"
[[ "$Id" =~ ^[A-Za-z0-9-]{1,40}$ ]] || { echo "bad incident id"; exit 1; }
Dir="/root/incidents/$Id"
install -d -m 700 "$Dir"
journalctl --since "$Since" --utc -o short-iso > "$Dir/journal.log"
cp /var/log/nginx/access.log* /var/log/nginx/error.log* "$Dir/"
sudo -u postgres psql -Atc "SELECT now(), state, query_start, left(query, 200) FROM pg_stat_activity WHERE state <> 'idle'" > "$Dir/pg-activity.txt"
ss -tunap > "$Dir/sockets.txt"
ps auxf > "$Dir/processes.txt"
sha256sum "$Dir"/* > "$Dir/SHA256SUMS"
```

```markdown
# Postmortem: <title> (SEV<n>)

- Date: 2026-12-03 · Duration: 47 min · Owner: <name>
- Impact: <users affected>, <orders failed>, <money involved>, <tenants exposed>

## Timeline (UTC, Cairo in brackets)
- 10:02 (12:02) Alert: 5xx above 5%
- 10:06 (12:06) Rolled back to v2026.12.03.1

## Root causes
## What went well
## Action items
| Action | Owner | Due | Ticket |
```

The capture copies the current and rotated Nginx logs and only logs that already exist on the server, and keeps them in a root-only directory; do not paste them into chat tools, since they may hold personal data. Other setups: managed platforms export logs from their console for the same window.

## Verify

- [ ] `[M]` The runbook names who becomes incident owner and where the incident log is kept.
- [ ] `[M]` The evidence script runs on staging and produces the files with checksums.
- [ ] `[S]` Every SEV1 and SEV2 in the last quarter has a postmortem with numbers and dated action items.
- [ ] `[S]` The personal-data notification deadline in the runbook has the lawyer's confirmation date beside it.
- [ ] `[A]` The last game day is under a year old and its findings are closed.

## Pitfalls

- **Investigating before mitigating** → users wait while you read logs → roll back or switch off first.
- **Several people changing production at once** → nobody knows what fixed or broke it → one owner.
- **Blaming a person** → people hide the next incident → systems and decisions.
- **Action items without owners or dates** → the same outage again → owner, date, ticket, monthly review.

## Related

`practices/release-rollback.md` · `devops/monitoring-logs.md` · `devops/disaster-recovery-drill.md` · `security/personal-data.md` · `security/secrets.md` · `backend/data/money.md`
