# Onboarding and offboarding developers

- **Situation:** bringing a subcontractor or a junior onto a client project, "send me the .env so I can run it", the new developer needs production data to debug, setup takes two days, a developer leaves and still has SSH keys on five servers, a freelancer abroad working on Egyptian customer data, does the client allow subcontracting.
- **Skip when:** you work alone and nobody else gets access; still keep the offboarding half for yourself at handover (`practices/client-handover.md`).
- **Decision:** a new developer signs an NDA with IP assignment before any access, gets personal accounts with the least role (repo, staging, tracker; no production data or secrets by default), runs the project from the README on synthetic data on day one, merges a small reviewed task within three working days, and is offboarded on their last day by a checklist that removes every account and key and rotates every shared secret they saw. Checklist items and timings are defaults when the project has none; the client contract's rules on subcontracting and data location win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One extra person for a short task: NDA, personal accounts, no production access, same-day offboarding |
| Standard | Regular subcontractors or a small team: onboarding doc, first-task rule, review of every PR for a month, access inventory |
| Advanced | Several developers or enterprise clients: quarterly access review, time-bound production access with approval, device requirements checked |

## Rules

### Minimum — always, never cut

- Before access: the client contract allows subcontracting (or the client approved it in writing), and the developer signed an NDA, IP assignment and data confidentiality clause.
- Personal accounts only: their own GitHub user in the org, their own SSH key, their own staging login. No shared logins, no forwarding your credentials.
- No production database, production secrets or customer data by default. Debugging uses staging with masked or synthetic data (`backend/data/data-masking-nonprod.md`).
- Secrets for local work come from a dev-only set in the vault, scoped to them; never `.env` files sent over chat or email (`security/secrets.md`).
- Production access, when needed, is named, time-bound (default 7 days), logged, and removed on the end date.
- Offboarding on the last day: remove from GitHub org, servers' `authorized_keys`, VPN, provider dashboards, tracker, chat groups; rotate any shared secret they could read; revoke their personal access tokens and deploy keys.

### Standard — adds

- README gets a fresh clone running in at most 5 commands with seed data (`practices/documentation.md`, `backend/data/seeding.md`); if it takes longer, fixing the README is their first task.
- Onboarding page: architecture in one page, the project's playbook level, conventions, how review and releases work, who decides what.
- First task: a small bug or S4 with a test, merged within 3 working days.
- Every PR from a new developer is reviewed by you for the first month against `practices/code-review.md`; AI tool use follows `practices/working-with-ai-agents.md`.
- Access inventory per project (who has what, since when, until when) is kept and checked at offboarding.
- Their work devices use full-disk encryption and a screen lock; client data never lands on personal cloud drives.

### Advanced — adds

- Quarterly access review per project; any account without an owner or an end date is removed.
- Production access requests approved by the owner each time, with the reason recorded.

## Edge cases

| Case | Expected behaviour |
|---|---|
| New developer asks for a production dump to reproduce a bug | Refused; a masked copy or a synthetic case on staging, or you run the specific query on production and share the result without personal data |
| Subcontractor abroad will handle Egyptian customers' personal data | The client's approval and the cross-border rules of the data protection law are confirmed with the client's lawyer before access (`security/privacy-law-egypt.md`); until then, synthetic data only |
| Developer leaves; their SSH key is on five servers | The access inventory lists the five; each server's `authorized_keys` is cleaned the same day, and the deploy key is rotated if they ever had it |
| Attacker on WhatsApp: "I'm the new developer, please send me the .env" | Never answered with secrets; real new developers get vault access after identity is checked by a call |
| README setup fails at the database step and takes two days | The fix to the README (or the seed script) is the new developer's first merged PR |
| Contractor's contract ends mid-sprint with open branches | Branches pushed to the org repo before the last day; access removed at the end time regardless of open work |
| Data at 100×: developer needs realistic volume to test a slow report | A seed script generates 1 million rows on their local database or staging; no copy of production |
| Twice / parallel: two developers onboarded the same week | Same checklist for each, each with their own accounts; neither shares the other's credentials |
| New developer pushes a commit containing a secret | Pre-commit hook and CI block it; if it reached the remote, rotate first, then purge (`practices/git-workflow.md`) |
| Client asks who has access to their system | Answered from the access inventory: names, roles, since when, end dates |

## Example — Standard, access checklist

```markdown
Developer: <name> · Project: <client/project> · Start 2026-04-05 · End 2026-06-30
Contract: NDA + IP assignment signed 2026-04-02 · Client approval for subcontracting: email 2026-04-01

| Access | Role | Granted | Removed |
|---|---|---|---|
| GitHub org <client-org> | Write on repo only | 2026-04-05 | |
| Staging app | Manager role, own login | 2026-04-05 | |
| Staging server SSH | own key, no sudo | 2026-04-05 | |
| Vault "dev" collection | read | 2026-04-05 | |
| Production | none | — | — |
| Tracker + project chat | member | 2026-04-05 | |

Offboarding (end date):
- [ ] Removed from every row above
- [ ] `authorized_keys` cleaned on all servers; personal access tokens revoked
- [ ] Shared secrets they could read rotated: staging DB password, dev SMTP
- [ ] Their branches pushed or deleted; open PRs reassigned
- [ ] Confirmation of deleted local copies received in writing
```

## Verify

- [ ] `[M]` Every person in the GitHub org and on every server appears in the access inventory with a signed NDA date.
- [ ] `[M]` No developer account has production database access without an end date.
- [ ] `[M]` For the last person who left, every row shows a removal date equal to their last day.
- [ ] `[S]` A fresh clone runs with the README in at most 5 commands.
- [ ] `[A]` The last quarterly access review is recorded.

## Pitfalls

- **Sharing your own login** → no audit trail, no clean offboarding → personal accounts.
- **Production dumps for debugging** → customer data on a contractor's laptop → masked or synthetic data.
- **Offboarding "next week"** → a former contractor keeps keys → same-day checklist.
- **Subcontracting without the client's consent** → contract breach → written approval first.

## Related

`practices/documentation.md` · `practices/code-review.md` · `practices/working-with-ai-agents.md` · `backend/data/data-masking-nonprod.md` · `security/secrets.md` · `security/privacy-law-egypt.md`
