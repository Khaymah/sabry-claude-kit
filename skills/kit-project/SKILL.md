---
name: kit-project
description: "Runs a whole project from the first lead or idea to closure through six gates (Go/No-Go, Scope, Technical, Release, Production, Closure), for client projects and the owner's own products: sets up the project state, says which phase it is in and what the next gate still needs, runs the phase with the right roles and document templates, checks a gate and records the owner's approval, and logs change requests. Use on /sabry-kit:kit-project, or when the owner says \"مشروع جديد\" / \"ابدأ المشروع\" / \"إحنا في أنهي مرحلة\" / \"إيه الناقص عشان نطلّع\" / \"نمشّي المشروع من الأول للآخر\" / \"start a new project\" / \"which phase are we in\" / \"are we ready to launch\"."
argument-hint: "[init | status | next | gate | change] <details>"
---

# Kit project — the project spine

Reply in the owner's language (profile; default Egyptian Arabic). `<kit>` is the kit folder named in the session rules; `<skill>` is this skill's folder. Run the script from the project root:

```bash
python3 "<kit>/hooks/kit_project.py" <command>
```

`$ARGUMENTS` = the command (optional) and its details. No command: `status` when `.agents/project.md` exists, otherwise `init`.

## The spine

| Phase | Closed by | Client project | Owner's product |
|---|---|---|---|
| 1 Discovery | **G1 Go / No-Go** | is the deal worth pursuing | is it worth building |
| 2 Scope | **G2 Scope** | signed scope, accepted offer, deposit | approved MVP cut and metrics |
| 3 Blueprint | **G3 Technical** | plan, design, architecture, kickoff | plan, design, architecture |
| 4 Build & QA | **G4 Release** | scope done, tested, UAT signed | scope done, tested, accepted |
| 5 Release | **G5 Production** | deployed, monitored, restore proven | the same |
| 6 Closure | **G6 Closure** | handover, final invoice, retainer offer | launch: billing, legal, onboarding |

The state is `.agents/project.md`: six gates, each a list of checkboxes. An item that starts with a path is a document in `Plan/Project/`; the script counts it done when the file exists and holds no `TBD`. The `coverage` item of G4 is counted too: every SCOPE line named by plan items, all ticked. The session brief shows the phase and the next open item in its `Project:` line.

## init

1. `.agents/project.md` exists → run `status` instead and say so.
2. **Type:** `client` when someone pays for delivery, `product` when the owner builds to sell or run it. Not obvious → ask with `AskUserQuestion`.
3. **Level:** the signals in `Playbooks/INDEX.md` (Project level). Signals conflict → ask once. The owner picks a level under the signals (patient data at Minimum) → say which signal and what it risks, once; the owner's choice stands.
4. **A running project** (code and history already exist): propose the phase from evidence and ask the owner to confirm before `--phase N`.

   | Evidence in the repo | Start at |
   |---|---|
   | An idea or a lead, no signed scope | 1 |
   | Scope being written or priced | 2 |
   | Scope agreed, little or no feature code | 3 |
   | Features being built | 4 |
   | Feature-complete, not live | 5 |
   | Live with real users | 6 |

   Adopted gates need no documents: write only what the current and later phases need. What already exists from earlier phases (a signed scope, an accepted offer, a design file) is linked and summarised in the next document, not rewritten.
5. Run `init --type <type> --level <level> --name "<name>" [--phase N]`, then show the current gate's items and what `next` will do first.

## status

Run `status`. Show one table (gate · state · done/total), then the open items of the current gate in the owner's language, then the one next step. From Build on, add the `coverage` table (SCOPE line · done, open or untracked · plan items · tests) and the change requests `status` lists.

## next — run the current phase

1. `status --json` gives the current gate and its open items.
2. Read **only this phase's section** of `<skill>/references/phases.md`: the roles, the playbooks and the order.
3. For each open document, read its template in `<skill>/templates/` (`NN-name.<type>.md` when that variant exists, else `NN-name.md`) and write `Plan/Project/NN-name.md`:
   - in the owner's language, keeping the order of the headings;
   - without the template's note and its `Rules:` lines (they are for you; follow the playbook they name), and without the sections whose heading is tagged for a higher level or the other type (`(Standard+)`, `(Advanced)`, `(Minimum only)`, `(client)`, `(product)`);
   - from what is known: this conversation, the repo, the earlier documents. Facts only the owner has (prices, dates, names, what the client said) are asked with `AskUserQuestion`, several in one call.
   - **Never invent** a price, a date, a name, a signature or a test result. What is still unknown stays `TBD` with what is needed to fill it; the gate stays closed, which is the point.
   - A fact the owner does not have yet and chooses to leave open is written `Open: <what, who settles it, by when>`: never `TBD`, never a guess, and only on the owner's say.
4. Run the roles the phase names: one agent per narrow question, parallel when independent, or the `kit-orchestrate` playbook the phase points to. The working mode still holds: without "نفّذ" / "implement", Build produces plans and tasks, not code. While G3 is open, the first code file of a session brings one `[project]` note: tell the owner once, then follow their call.
5. Tick a box that is not a document only when its evidence exists, and append the evidence to the item's line after ` — ` (a file path, a test name, a command and its result, or "owner, <date>").
   - Something that lives in the repo (an ADR, a test, a tag, merged code, the README) is checked in the repo, never taken on word. Not there → the box stays open, whatever was said.
   - Something outside it (a signature, a payment, the client's approval, a production fact you cannot reach) is ticked only on the owner's word in this session.
   - A signature covers the version that was signed: lines or acceptance criteria added after it need a new approval first.
6. End with `check G<n>` and show what is left.

## gate — close the current gate

1. `check G<n>`. Anything missing → list it and stop; offer `next`.
2. Ready → show each item with its evidence in one table, list every `Open:` line of the gate's documents and every change request still `Proposed` (`status`), and ask with `AskUserQuestion`: approve · not yet · waive with a reason.
3. Approve → `gate G<n> --approve`. Waive → `gate G<n> --waive "<the owner's reason>"`, only when the owner chose it, in their words; the reason stays in the file. A blocking finding of the pre-launch security checklist is never waived (`Playbooks/practices/prelaunch-security-checklist.md`): say so instead.
4. The approval covers this gate only. Say what the next phase starts with, then ask before starting it.

## change — scope changes after G2

Anything not traceable to a SCOPE line, or that changes a line's acceptance criteria, follows `Playbooks/practices/change-requests.md`: an id, what and why, the effect on hours, price and date, and the decision maker's written approval before work starts. Record it as a row of the change log of `Plan/Project/03-plan.md` (no such file yet → create it from the template with the log filled; Blueprint writes the rest): the id is `next_change` from `status --json`, the status one of `Proposed`, `Approved`, `Rejected`, `Deferred`, `Done`. The SCOPE line is added or edited only after approval, and its work gets plan items that name it, so `coverage` follows it. For the owner's product the same log holds the decision and its effect on the date, with no price.

## Rules

- Edit `.agents/project.md` only to tick a box and append its evidence. Gate headings change through the script.
- A project keeps the gate items it started with; a newer kit does not rewrite them.
- Work inside a phase uses what the kit already has: `kit-orchestrate` for a feature or a release, a checkbox plan for a long task, `Plan/Progress/` for the daily log.
- Do not add documents the level does not ask for. Minimum has four.
- The project's level is the `Level:` line of the state file; the Playbooks' levels follow it.

## When not to use this skill

- One feature, one bug or a question inside a project: answer it or use `kit-orchestrate`.
- A small change in a project that has no state file: do the change. Mention `init` once if the project is clearly going to run for weeks.
