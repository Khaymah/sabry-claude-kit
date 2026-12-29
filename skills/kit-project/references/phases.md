# Phases — who does what, and from which playbook

Read only the section of the current phase. `→` is sequential, `∥` is parallel. Agents are the kit's own (do not pass `model`); a step with one narrow question and little to read is answered directly, without an agent. Templates are in `../templates/`; documents are written to `Plan/Project/`.

Every phase ends the same way: `kit_project.py check G<n>`, then the `gate` command of the skill.

## 1 Discovery — closes with G1 Go / No-Go

Document: `00-brief.md` (template `00-brief.client.md` or `00-brief.product.md`).

**Client project**
1. Ask the owner what only they know (`AskUserQuestion`, one call): who the client is, the request in the client's words, the decision maker, the budget signal, the deadline.
2. Deal check against the owner's floor (profile; ask when there is none): price, one-time or retainer, duration, and the alternatives (raise the price, retainer, productize, decline). A deal already agreed is recorded as it stands, with the warning signs it had: the alternatives are for a deal still open. `business-developer` joins only for a partnership, an enterprise deal or unusual terms.
3. The verdict is the owner's: pursue, reshape or decline. **Decline ends here:** write it in the brief and leave G1 open; the file is the record.

No scope, estimate or offer in this phase: they belong to Scope.

**Owner's product**
1. The questions of the `kit-orchestrate` playbook `idea`, in its order: market, product, requirements, technology. This is planning, so answer them yourself and launch at most two of its agents (`market-researcher`, `senior-pm`, `business-analyst`, `cto`), only for the questions that are really contested.
2. The brief records what is evidence and what is still assumed, the revenue model and first price (`growth-strategist` when pricing is the open question; `Playbooks/domains/saas/plans-limits.md`, `trials.md`), cost ranges, and the stop rule.
3. Verdict: proceed, adjust or stop. **Stop ends here**, G1 stays open.

## 2 Scope — closes with G2 Scope

Documents: `01-scope.md`; at Standard and above also `02-requirements.md`.
Playbooks: `Playbooks/practices/requirements-scoping.md` · `Playbooks/practices/estimation.md`.

1. `senior-pm`: the MVP cut and what waits. `business-analyst`: SCOPE lines with acceptance criteria, roles, business rules, the permission matrix. Each line keeps the template's `### SCOPE-NN — …` heading: `coverage` counts those headings. Run them in parallel only when the product question and the requirements question are separate.
2. Estimate from the written SCOPE lines: tasks of at most two days, three figures each, the total as a range with assumptions and the biggest unknown. An unknown that could move the total by more than 20% becomes a paid discovery first. An estimate or a price the owner already gave or agreed is recorded as it stands, not redone.
   A scope signed before this phase is summarised into SCOPE lines from the signed copy (ask the owner for it; without it the lines are your draft, not what was signed) and linked. Whatever you add to it (acceptance criteria, a missing role, a failure case) goes back to the decision maker before the signed box is ticked.
3. **Client:** the offer through the `quote` skill (`proposal-writer` for the cover email); deal terms follow `rules/deal-economics.md`. The scope goes to the client as a PDF to sign (`pdf`). The signature, the accepted offer and the deposit are ticked on the owner's word. No build work before them (`Playbooks/practices/project-kickoff.md`).
4. **Product:** the owner approves the MVP cut; success metrics get target numbers and a way to measure them. The launch needs (billing, legal pages, onboarding, measuring the metrics, support) are SCOPE lines now, or say why nothing is built for them, so the estimate covers them and G6 holds no surprise.
5. An approval covers what was read: show the acceptance criteria and failure cases you wrote to whoever approves before the approval is recorded.

## 3 Blueprint — closes with G3 Technical

Documents: `03-plan.md`; at Standard and above also `04-design.md` and `05-blueprint.md`.
Playbooks: `Playbooks/practices/project-kickoff.md` · `Playbooks/architecture/INDEX.md` · `Playbooks/architecture/contract-first.md` · `Playbooks/security/threat-modelling.md` · `Playbooks/devops/staging-environment.md` · the project's `Stacks/` file.

1. (`ui-ux` for `04-design.md`) ∥ (`cto` for `05-blueprint.md`). Every load-bearing decision goes through the `architecture-decision` skill and leaves an ADR in the project, `Plan/ADR/NNNN-<slug>.md`, so it is handed over with the repository; `backend-architect` or `Database-Optimizer` joins for the data model, `integration-engineer` for a provider, `ai-engineer` for an LLM feature. Never a role "to be safe".
2. At Standard and above, a feature that crosses a trust boundary gets its threat model (`security-reviewer`), linked from the blueprint. At Minimum it is a row in the risks of `03-plan.md`.
3. `delivery-manager` for `03-plan.md`: milestones with dates and their SCOPE lines, risks with owners, environments. One checkbox plan per milestone (`<kit>/hooks/kit_plans.py new`), created when its work starts. Every task names the SCOPE lines it serves (`SCOPE-03: …`), each id written in full (no ranges): `coverage` and G4 read them. A phase heading covers its tasks only when it names exactly one line.
   Check every date against the calendar before it is written: weekends and public holidays of both sides, the seasons of the client's market (Ramadan, Eid, year end), the hours available against the estimate, and the lead time of each long-lead item (a store account, a merchant approval, a sender name, a message template) against the milestone that needs it. What collides goes in the plan's date check line and is said to the owner. Long-lead items start now.
4. **Client:** the kickoff meeting, the kickoff record and the list of production accounts in the client's name go in `03-plan.md`.

## 4 Build & QA — closes with G4 Release

Documents: `07-release.md`; at Standard and above also `06-qa.md`.
Playbooks: `Reference/definition-of-done.md` · `Playbooks/practices/definition-of-done.md` · `Playbooks/quality/testability/test-strategy.md` · `Playbooks/quality/testability/uat-checklists.md` · `Playbooks/practices/prelaunch-security-checklist.md` · `Playbooks/practices/release-rollback.md`.

1. Each milestone: `kit-orchestrate` playbook `feature`, its handoff starting with the milestone's SCOPE lines. A scope change goes through the skill's `change` command first.
2. A SCOPE line is done by the definition of done, not by "the code is written": tick its plan items only then. `kit_project.py coverage` lists each line as done, open or untracked, with the tests that name it; report progress as lines done out of lines total, never as a percentage. A line built before the project was adopted gets one ticked plan item with its evidence.
3. Before the gate: `qa-tester` (critical journeys, one failure path each, the coverage table) ∥ `security-reviewer` (authorization and the pre-launch checklist). `team-review` on the release diff when it is large. A checklist item that only production can prove (the restore, the alerts) is not a finding here: it is a box of G5.
4. `devops-sre` writes `07-release.md` before anything is deployed: steps, migrations, rollback, post-deploy checks.
5. **Client:** UAT on staging by the decision maker; the UAT section goes out as a PDF to sign (`pdf`) and the signature is ticked on the owner's word. **Product:** the owner's or beta users' acceptance on staging.

## 5 Release — closes with G5 Production

Document at Standard and above: `08-operations.md`.
Playbooks: `Playbooks/devops/go-live-cutover.md` · `Playbooks/devops/deploy-zero-downtime.md` · `Playbooks/devops/monitoring-logs.md` · `Playbooks/devops/backups-restore.md` · `Playbooks/practices/solo-on-call.md`.

1. `kit-orchestrate` playbook `release`: (`devops-sre` ∥ `security-reviewer`) → `tech-writer` for README and RUNBOOK.
2. Deploy from the tagged artifact, run the post-deploy checks of `07-release.md`, and keep the previous artifact.
3. Prove, do not assume: the uptime check fires when the site is stopped on staging, an alert reaches the phone, one restore runs into a scratch database. Each box quotes the command or the date.
4. Deploying to production is an outward action: ask the owner before running it, every time.

## 6 Closure — closes with G6 Closure

**Client project.** Document at Standard and above: `09-handover.md`.
Playbooks: `Playbooks/practices/client-handover.md` · `Playbooks/practices/maintenance-contracts-sla.md` · `Playbooks/security/secret-rotation-runbook.md`.
1. The handover record: assets, rotated credentials, removed access, the repository, the restore shown to the client, training, open items, the warranty dates. The client signs its PDF copy (`pdf`).
2. The final invoice and the deleted client data are ticked on the owner's word.
3. **The retainer offer is part of the gate:** `proposal-writer` drafts it from `maintenance-contracts-sla.md` (hours, response times, inclusions, exclusions); the owner sends it. The client's answer is recorded either way.

**Owner's product.** No document; the launch items are boxes in the state file.
Playbooks: `Playbooks/domains/saas/billing-portal.md` · `Playbooks/domains/saas/tenant-onboarding.md` · `Playbooks/domains/growth/activation-checklists.md` · `Playbooks/security/privacy-law-egypt.md` · `Playbooks/practices/bug-triage-severity.md`.
1. `integration-engineer` proves billing with one real payment: subscribe, renew, cancel.
2. Terms and privacy policy are published; their legal wording is the owner's lawyer's, never drafted as final here.
3. `growth-strategist`: the path from sign-up to first value, and the scope's success metrics measured in production (`data-analyst` when a number has to be checked).
4. The support channel and its response times are published.

After G6 the brief says all gates are closed: new work is a change request (client) or a new milestone the owner decides on (product).
