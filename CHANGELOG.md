# Changelog

## 0.10.0 — 2026-12-29

- **The kit lives on your memory server.** With a shared-memory server that has the kit tables (the Kit Hub), the hooks keep four things there without the model having to remember: your profile, every lesson and preference, where each project stands, and each night run. A machine that was logged in before runs `python3 hooks/shared_memory.py login` once, so its token gets the kit scopes; until then the kit says so and works as before. An older server changes nothing.
- **Your profile follows you.** The first machine with a profile puts it on the server (`profile.json` without the signing key, and `profile.md`); every other machine and cloud session takes it at session start. After that the two are compared key by key: name, language, reply style and stack apply by themselves with a line that says what changed; the working mode, how questions are asked, the git identity, the notes and the server address change only on your word. The line shows the values whole and ends with the command to run, which carries a code naming exactly the differences shown (`kit_profile.py server-sync --yes <code>` or `--no <code>`), so a yes is never applied to something you did not see. No protection is ever switched off from the server. When `profile.md` changed on both sides the server's text is saved beside yours and you choose.
- **Every lesson is uploaded, and comes back everywhere.** A correction or a preference you record goes to the server at once, general or for one project (keyed by the repository); the lessons recorded before this are sent once at the first session start. Another machine or a cloud session gets them at session start and when a matching file or command comes up. A lesson recorded by a cloud session, or one that came with a repository's file, is stored as unconfirmed and shown as a note, not as your instruction, until one of your machines records the same words. Trust covers every field of a lesson, so a line that borrows your wording with a different pattern is not yours.
- **Saying how you want things done is noticed.** A message that reads like a standing preference ("from now on", "always", "never", and their Arabic forms) brings a reminder to record it as a preference; a question does not.
- **Projects and nights on one board.** `kit_project.py` sends the project after `init`, after each gate decision and when a turn ends with the state changed: gates and their counts, the next open item, SCOPE and change-request counts, and the events "gate closed" and "change approved". The text of SCOPE lines and change requests stays in the repository. `kit_night.py` sends the night at `start`, at the end of each turn, at `report` and at `close`: tasks, states, pull request links, reasons and the report. `kit_project.py board` lists every project with its last night; `/sabry-kit:kit-project portfolio` uses it and falls back to `/owner/portfolio.md` without such a server.
- **Nothing that reads like a secret leaves the machine,** in a lesson, a project name, a task title or a night report, and nothing is sent at all when the secret scanner cannot run. The whole text is read before any length limit cuts it, and a tag that excuses a line in a commit excuses nothing here. The server refuses it again on its side.
- **A server that is down costs nothing.** Everything waits in `~/.agents/shared-memory/kit-outbox.json` and goes out at the next turn end or session start; `shared_memory.py status` counts what waits. Changing the server or the account (`setup`, `login`, `forget`) drops the sent marks, the cached answers and the profile sync record, so nothing from one account is applied to another.
- Limits: a cloud session gets the profile and the server's lessons from its second turn (its token arrives with the first prompt), can create a profile but never replace one, and cannot read the board. Kit versions before this one do not see lessons stored in the kit tables.

## 0.9.0 — 2026-12-29

- **`/sabry-kit:kit-project`: a project from the first lead or idea to closure.** The kit worked at the level of a task (a feature, a bug, a release); nothing said which phase a project was in or what had to be true before the next one. A project now has six phases, each closed by a gate: Discovery (G1 Go / No-Go), Scope (G2), Blueprint (G3 Technical), Build & QA (G4 Release), Release (G5 Production) and Closure (G6). Two types: `client` (deal check, signed scope and deposit, kickoff, UAT, handover, a retainer offer as part of closure) and `product` (evidence and a stop rule, MVP cut and metrics, acceptance on staging, launch with billing, legal pages and onboarding). The commands are `init` (also adopts a running project at its phase), `status`, `next` (runs the phase with the roles and playbooks the kit already has), `gate` and `change`.
- **One state file, checked by a script.** `.agents/project.md` lists each gate's items as checkboxes, filtered by type and level from `skills/kit-project/gates.json`. `hooks/kit_project.py check` refuses a gate while an item is open, a document is missing or it still holds `TBD` outside code blocks; `gate --approve` records the date, `gate --waive "<reason>"` records the owner's reason, and gates close in order. A project keeps the items it started with, so a kit update does not rewrite them.
- **Eleven document templates** in `skills/kit-project/templates/`, written into `Plan/Project/`: brief (one per type), scope, requirements, plan, design, blueprint, QA, release, operations and handover. Minimum needs four; the rest start at Standard. Each takes its structure from the practice playbooks and points to them instead of repeating their rules; requirement ids are the playbooks' `SCOPE-01`.
- **Every SCOPE line is followed to the end.** `kit_project.py coverage` lists each `SCOPE-NN` of the scope document as done, open or untracked, from the plan items that name it (`.agents/plans/`), with the test files that name it. A plan that cannot be read keeps the line open instead of passing it. The G4 item about the scope is computed from it instead of ticked by hand: a gate does not pass while a line has an open plan item or none. `status` lists the change requests of `03-plan.md` with their state and gives the next id.
- **One note when code comes before the plan.** In a project whose G3 is still open, the first code file written in a session brings a single `[project]` note that the scope or the technical plan is not approved yet. It never blocks, and the switch `project_spine` turns it off with the rest.
- **All projects in one table.** `/sabry-kit:kit-project portfolio` keeps one line per project in the shared memory file `/owner/portfolio.md` (folder, type, level, gate, done/total, date) and shows them oldest first, marking the ones untouched for 14 days. The line comes from `kit_project.py portfolio` and is refreshed after `init` and every gate decision. It names the repository as its remote does, so it is the same line from every machine, and carries nothing typed by hand: no price, date or item text. It needs the Shared Memory tools in the session; without them the skill says so and goes on.
- **The client's copy as a PDF.** `skills/kit-project/render.py <document.md> [--section "<heading>"]` turns a project document into a PDF in the look of the offers (same fonts, colours and letterhead identity): the scope, the requirements, the UAT acceptance section alone, or the handover record. `--sign "<heading>"` makes the copy the client signs: the open fields of that section print as blank lines, while a `TBD` anywhere else still stops the copy, as does a template note. `--skip` leaves out a section that is our own record. All text is escaped, the direction follows the language, and a file already at the target is removed first, so a failed run never leaves an old copy looking new. No new dependency: it uses the browser the `quote` skill already needs (`Plan/ADR/0001-client-pdf-from-markdown.md`).
- Project documents are written in the owner's language down to their headings and field labels, so the client's copy is not half English; only what the kit reads by name stays as written (`SCOPE-NN`, `CR-NN` and its status word, `TBD`, `Open:`, `N/A:`, `No build:`).
- **Plain talk runs the spine.** The session brief of a project with a state now says what a plain sentence does, so the owner names no command: a fact a gate waits for ("the client signed", "the deposit arrived", "we deployed") is recorded and its item ticked, a feature or a change asked after the scope gate is matched to its SCOPE line, and with no line, or one whose signed acceptance criteria would change, becomes a change request before any work, and a gate that is ready is offered once. A question, a bug or a task under a SCOPE line loads nothing. A folder with code and no state gets one line: offer `init` once for a new client, a new product or work that runs for weeks. The skill's trigger phrases cover those sentences, its first table maps each to a step, and four eval cases check them (`kit-project-plain-fact`, `-change`, `-criteria`, `-quiet`).
- After a full client run from G1 to G6: a phase heading that names several SCOPE lines no longer covers them (a line nobody built could pass G4; a heading covers its tasks only when it names one line) · a template note or a `Rules:` line left in a document keeps its gate open, as it already stopped the PDF · a hyphenated date or a phone number inside an Arabic sentence prints in its own order instead of reversed · `--title` gives a part printed alone (the UAT acceptance) a title of its own · the scope template keeps assumptions and exclusions apart from the hours, and our approval record apart from the client's signature, so the copy to sign leaves out only what is ours · the gate question offers to start the next phase in the same answer · a project's ADRs live in `Plan/ADR/`.
- A `TBD` glued to an Arabic word or to underscores (`الـTBD`, `__TBD__`) now keeps a document open; it slipped past the gate before.
- Checkbox plans and the spine share one rule for code blocks: a block that never closes no longer hides the tasks after it.
- **The session brief shows the phase:** `Project: client · standard · phase 2/6 Scope · G2 3/9 · next → …`. One line, and nothing at all in a project without a state file. Switch: `"project_spine": false`.
- **`/sabry-kit:kit-night`: the night run.** Say you are going to sleep and the kit collects what is open (gate items, approved change requests, plan tasks), studies each task, asks every question in one sitting and writes a night order: `.agents/night/<date>/order.md` with the tasks, the answers, a time limit, a task limit and the commands it must refuse. After `start` it works alone, each task on `night/<date>/<task>` with its checks and a draft pull request, and parks whatever needs a decision with its question instead of guessing. It ends with `report.md`: every task and its state, and for each pull request a review map (three to seven `path:line` places, the least sure point, how to try it). `close` refuses while a task is missing from the report. Plain sentences run it ("هروح أنام", "عملت إيه امبارح").
- **The night's limits are hooks, not instructions.** While an order runs, `kit_night.py --guard` refuses `AskUserQuestion`, a commit, merge or rebase outside `night/` branches, any push that is forced, wide, deleting or aimed elsewhere, `gh pr merge`, `pr ready`, releases and workflow runs, a pull request that is not a draft (through `gh` or a repository tool), and every command the order lists under `Deny commands`. `--stop` sends the model to the next task and asks for the report at the time limit, the task limit, three failures in a row or an empty list; it gives up after three stops with no change in the order or the report. A message typed by the owner ends the night. An order is obeyed only after `start` or `resume` on the same machine (a marker outside the repository), so one that arrives inside a cloned repository is ignored. The guard reads command lines; it is not a sandbox. Switch: `night_run`.
- **The order survives the machine.** `kit_night.py save` commits the order and the report on `night/<date>/order` through a private index, so the working tree and the task branches never carry them, and pushes the branch; `resume` restores a running order after a container was replaced. The session brief carries a `Night:` line (running, closed with its report, or a draft waiting for approval), placed second so the size limit never cuts it.
- **Shaped by trial runs** (a client project at Standard; a product at Minimum, which a second run took through all six gates with no `TBD` left): a product settles its launch needs (billing, legal pages, onboarding, measuring the metrics, support) at G2, each a SCOPE line or a stated reason nothing is built, so G6 holds no surprise; the release plan asks for nothing that only exists after the deploy; a scope that is already signed or a price already agreed is recorded as it stands; a fact the owner chose to settle later is an `Open:` line that the gate shows before approval.
- **The state file is repository text, and treated as such:** a type or level outside the known ones never reaches the session brief, a `TBD` in an unclosed code block still counts, a gate whose items were deleted stays open, and a damaged file gives an error instead of a traceback.
- The project level is read from the state file first (`Playbooks/INDEX.md`); the kickoff record lives in `Plan/Project/03-plan.md` for a project run this way; a `kit-orchestrate` handoff names the phase and the SCOPE lines it serves. Trigger eval `kit-project-fires`.
- Fixed: the vague-wording check in `Playbooks/practices/requirements-scoping.md` matched «الخصوصية» when looking for «الخ».

## 0.8.0 — 2026-12-29

- **`ops-dashboard-ui` makes the complete example with one command.** `scripts/create.mjs <folder> --all` writes a running dashboard with every page, side sheet, filter and setting of the reference, in Arabic and English, with sample data from a neutral trade. Name modules instead of `--all` to get only those; `add-module.mjs` adds one to a project later and refuses to write over anything.
- **Ten modules**, each a folder that works without the others: a work list with ten filters at once and every shape of side sheet; calendar with a reminder bell; performance; org chart with card drag and a tree on phones; sign-in, invitation, two steps, devices, roles and allowed networks; import and export with templates, schedules and a review step; rules with versions and agreement; trash; live presence with edit locks; help and what's new. `references/modules.md` says what each needs from a server and which checks only a server can make.
- **The kit gained what they stand on:** sheets opened from anywhere with a trail of layers and full screen, a people directory, permissions that hide pages and actions, menu counters, trash with undo, `StatusChips` with a second level on the same row, `MultiChips`, `FilePick`, `Countdown`, wizard steps, `TopPanel`. Module sheets load while the browser is idle, so the first one opens at once.
- `handoff.mjs` lists module pages, sheet titles and the data functions of each file. `motion.mjs` no longer fails on a wide table whose scroll bar goes away with a hidden column, and catches one that flickers. Motions M15, M19 and M21 are in.
- `app.user` and `app.userRole` left the kit's texts: the signed-in person comes from `src/app/directory.ts`.

## 0.7.0 — 2026-12-29

- **`ops-dashboard-ui` builds the finished look, not a starting point.** The kit now carries everything a real project added on top of it: a menu that folds to 64px of icons, a top bar, `SmartTable` (search, sort, grouping, column order and hiding with motion, Excel, bulk actions, saved per user, data in the browser or from a server), cards instead of tables on phones, personal settings with 11 accents and a live preview, the circular dark/light change, page crossfade, `StatusHelp`, counting numbers and bars. It ships with its own palette (graphite and gold) instead of empty slots; a brand colour changes the accent only.
- **Two jobs.** New dashboards copy the kit; a running dashboard is converted page by page from a written inventory, so no function is lost (`references/adopt.md`).
- **Scripts that prove it.** `audit-ui.mjs` opens every page, tab, row and sheet at 1440, 360 and 320 in both languages and modes and reports cut, overlapping, off-screen or untranslated text. `motion.mjs` measures the motion against `references/motion.md`. `handoff.mjs` writes the handoff document from the code: motions, colours, pages, tables, sheets, preferences and the functions that need an API.
- **Changed for projects that copied the old kit:** `PageActions`, `usePageDescription` and the breadcrumb are gone (the main action sits in the table's toolbar, the title in the bar); filter chips are rounded rectangles; the default page size is 25. Copied projects are not affected until they copy again.
- Import/export, live presence and edit locks, sign-in and roles, org chart, rules, help and trash are not in the kit yet.

## 0.6.8 — 2026-12-25

- **New Bun + Hono projects take the shared layer `@khaymah/backend-kit`.** `Stacks/Bun-Hono.md` has a "Shared layer" section: a new project installs a release tag of the package and imports env parsing, the logger, graceful shutdown, the error classes, the response senders, the error handler, the request id, route validation, the health route, the database factory, `BaseColumns`, service-key authentication, crypto helpers and the Redis client from it instead of writing them. A table maps each file this stack names to the entry point that replaces it. An existing project is never moved to the package, and its response shape and error codes are never changed to match it, unless the owner asks. User sign-in, RBAC, settings, events, jobs and rate limiting stay in the project. `Reference/stack-list.md` points to the section.

## 0.6.7 — 2026-12-24

- **`kit-reload` refreshes the profile too, in the running session.** The uploaded `sabry-profile` reaches a container only when it starts, so a profile change (a new relay URL, a pinned account) did not reach sessions already running. The profile now also lives in the owner's shared memory at `/owner/kit-profile.md`: `kit-setup` writes it there, and `kit-reload` reads it through the `Shared_Memory` connector. When it is newer, `kit_profile.py remote-import` lists the changes and merges them only after the owner confirms (`--yes`); only profile keys of the right type are taken, a protection is never switched off this way, and an unreadable copy is never overwritten. When the local one is newer it is written back (`remote-export`). The signing key never goes to shared memory.
- **Profile stamps are UTC.** `updated` is written with an offset and compared as a time, so an edit made in Cairo no longer beats a later one made in a cloud container; older stamps without an offset are read as UTC.
- **A profile changed during a session applies from the next message.** `kit_profile.py set` and an imported copy leave a stamp, and the `UserPromptSubmit` hook injects the updated owner settings once in every running session that has not seen that stamp; a new session records it at start, so it is not told twice.

## 0.6.6 — 2026-12-24

- **`/sabry-kit:kit-reload`: update the kit inside a running container.** A cloud container gets the plugin once, at start, and claude.ai syncs its copy from the repository on its own schedule, so a long session can run an old kit (one ran 0.6.3 while `main` was 0.6.5). `hooks/kit_reload.py` downloads `main` (or `--ref`) with `gh`, checks it is a newer sabry-kit tree with no unsafe archive entries, and swaps the installed folder in place with two renames, keeping the platform's runtime files (`.in_use/`) and the previous folder for `--undo`. Hooks, rules and skill bodies run from the new files at once; the report lists what needs a new session (new or removed skills, agents and commands, changed descriptions, changed hook registration). A git checkout is refused (`git pull` it); an older version needs `--force`. Trigger eval `kit-reload-fires`.

## 0.6.5 — 2026-12-24

- **Relay through the Shared_Memory connector, no token.** A new `mcp_tool` hook on UserPromptSubmit calls `relay_claim` on the `Shared_Memory` connector with the session id at every prompt, using the connector's own OAuth sign-in. `relay.py` then trades that claim for an upload token (`smr_…`) at `POST /relay/claims/redeem`, kept in the session's relay folder (mode 600). The token writes to that one session only, has no read scopes, lasts 30 days and is dropped when the server refuses it, so a rebuilt cloud container claims again. Needs only the server URL: `SABRY_KIT_SHARED_MEMORY_URL`, or `shared_memory_url` in the owner profile (`kit_profile.py set '{"shared_memory_url":"https://…"}'`, synced through the `sabry-profile` skill). A real `smk_` token, when present, still wins. Set `shared_memory_account` in the profile to the fingerprint that `relay.py status` shows after the first claim, and a token claimed by any other account is refused, so nothing is sent to it. Needs the server's claim support (sabrydawood/shared-memory#7). Where the connector is not connected the hook fails without blocking the prompt. `smr_` tokens are redacted like `smk_`.

## 0.6.4 — 2026-12-23

- **The synced profile is found when claude.ai delivers it as a plugin.** Cloud sessions can receive the uploaded `sabry-profile` under `~/.claude/plugins/synced/*/sabry-profile/skills/`, and the kit only looked in `~/.claude/skills/synced/`, so it reported "first-run setup not done" and ignored the owner's settings. Profile, personal context, lessons, signing key and offer identities are now read from both places.
- **A partial local profile no longer hides the full one.** `kit_profile.py set` with two keys in a fresh cloud session created a newer local file that replaced the whole synced profile. The two are now merged key by key (switches too), and the newer value wins.

## 0.6.3 — 2026-12-21

- **`ops-dashboard-ui` skill.** A working kit for dense, bilingual (Arabic RTL + English) admin dashboards: `assets/kit/` is a Vite app (React 19, Tailwind v4, shadcn on base-ui) that passes `tsc -b`, `eslint` and `vite build`. It ships the sidebar shell, portal page header, filter bar, data table with sort, row selection and bulk actions, row action menus, pagination, stacked side sheets, confirm dialogs and skeleton-first loading, plus two reference pages: a list (`pages/records/`) and an overview with no dead space (`pages/overview/`). Colours are left out on purpose: `color-palette` picks them and they go into 13 slots split 60/30/10; `scripts/ratio.mjs` renders a page and measures the split. Rules include one value per screen and boxes that hug their content. Wired into the UI/UX role and the ui-ux agent; trigger eval `ops-dashboard-ui-fires`.

## 0.6.2 — 2026-12-20

- **`relay.py login`** (and `shared_memory.py login`). Signs the device in through the browser: the kit starts a device login on the server, the owner types the terminal's code on the dashboard's approve page, and the kit stores the token it gets. No copying tokens by hand. Needs the server's device login (shared-memory PR 2). `setup` with a pasted token still works.

## 0.6.1 — 2026-12-20

- **Relay without device keys.** Relay is on as soon as the shared-memory server is configured and the token has `relay:write`: blobs leave the device with secrets redacted and the server encrypts them with its own key. `age` and `SABRY_KIT_RELAY_RECIPIENTS` are now optional; when set, the device still encrypts with age as before. `relay.py status` shows which mode is active.
- **`relay.py import`.** Lays out a session exported by the server's `relay_resume` connector tool (a tar with `manifest.json` and the blobs). `--worktree DIR` switches a clean checkout to a new branch `relay-resume-<key>` with the session's commits and uncommitted changes, and refuses a checkout with local changes or untracked files. Export links in the transcript are redacted like other secrets. `relay.py restore` takes `--worktree` too, and `--identity` only for age-encrypted sessions.

## 0.6.0 — 2026-12-14

- **Shared memory hook** (`hooks/shared_memory.py`). At SessionStart it injects the preferences, stack and global lessons from a self-hosted shared-memory server, within 1.5 s, with a dated local cache when the server does not answer. `lessons.py add --global` also queues the lesson for the server. Off until `shared_memory.py setup` runs on the device.
- **Relay, phase one: Capture** (`hooks/relay.py`). Saves the session to the server's Vault so it can be continued on another account after a usage limit: the new transcript lines and a git snapshot after each editing tool, plus the auto memory, the last message and a checkpoint when the session stops (StopFailure marks it interrupted). Secrets are redacted, secret files never leave the device, everything is age-encrypted before upload, and an outbox holds it while the server is down. Silent and token-free. `relay.py restore` rebuilds the worktree on the same branch with the uncommitted changes. Switching accounts stays manual.
- Setup and behaviour: `Reference/shared-memory-relay.md`. Tests: `test_shared_memory.py`, `test_relay.py` (in `verify-hooks.py`).

## 0.5.2 — 2026-12-12

- **`color-palette` skill.** Picks UI colours with the 60/30/10 rule: 60 base surfaces, 30 structure, 10 one accent reserved for the CTA, badges, one highlighted word and focus. `scripts/palette.py` checks WCAG contrast (required: text on 60 and 30, the CTA label on 10, 30 separating from 60, the accent visible on at least one surface; placement: which surface hosts the accent), writes semantic tokens in the `design-tokens-tailwind` names and renders a preview card. `references/presets.md` holds six palettes sampled from reference designs, with their contrast numbers and traps (a white label on a bright red or orange accent fails AA). It loads when a project has no colours yet; a project palette, brand guide or house system always wins. Wired into the UI/UX role and the ui-ux, frontend-developer and senior-engineer agents; trigger eval `color-palette-fires`.

## 0.5.1 — 2026-12-10

- **On-prem playbooks domain** (`Playbooks/onprem/`, 25 playbooks + `INDEX.md`). Covers products installed on the client's servers, with our own modules enabled by a signed license. `INDEX.md` "Shared conventions" is the single source for names, paths, commands, error codes and states.
  - Decision and architecture: when on-prem is worth it, one codebase for SaaS and on-prem, support matrix and `doctor` preflight, first-run config, LDAP/AD/SAML.
  - Packaging: release bundle and installer under systemd + Nginx, air-gapped installs, Helm/OpenShift when the client asks.
  - Modules: registry, compatibility, lifecycle and data (Disabled-first uninstall with a restorable dump), client customisations, third-party plugin SDK (Advanced + ADR only).
  - Updates: semver with patches for the last two minor lines (no LTS), signed offline bundles, upgrade with automatic rollback, fleet version tracking.
  - Licensing: Ed25519 license file and offline activation; perpetual licenses never expire (a lapsed AMC stops updates only); enforcement degrades and never locks data; seats and true-up.
  - Support: support bundle, time-boxed remote access, on-site backup and monitoring, security handover (SBOM, CVE SLA). Commercial: license + yearly AMC, SLA tiers, escrow, handover docs.
- **Validated by building it.** Licensing (48 tests), installer + upgrade/rollback (11 scenarios on real Postgres 16) and the module lifecycle (35 tests on real Postgres 16) were implemented from the playbooks; every bug found was fixed in the text.
- **Routing.** About 180 on-prem routes, tuned on real requests; `architecture/extension-points-plugins.md` now points installed products to `onprem/module-system.md`.

## 0.5.0 — 2026-12-08

Plans: `Plan/2026-12-03-kit-v3-cost-and-playbooks-plan.md` · `Plan/playbooks-v4/plan.md`. Final measurement (60 runs on sessions x01–x03, 5 runs per setup): Sonnet with the kit passes 92.1% of requests against 85.0% without it, and 90% against 70% on x03, the hardest session, at +$0.67 per session (+29%). Opus is level with and without the kit (90.0% against 90.7%) at the same cost. Report: `Plan/2026-12-08-release-050-measurement.md`.

- **Playbooks: 122 to 1,195.** Three expansions (v3, v3.1, v4) across API, data, auth, security, performance, frontend, mobile, AI, DevOps, integrations, practices and 41 business domains. Every file has an attack case and a load case with real numbers, and was reviewed by a reviewer other than its writer. A kit-wide consistency pass makes all files agree on the shared decisions (one error-code registry, `TenantId` in unique keys, one money formatter, one `ProcessedWebhooks` table, `Outbox` with `Topic` and `DedupeKey`, one Arabic name normaliser).
- **Routing at scale.** `Playbooks/routes.json` has 1,194 routes; generic keywords were removed and overlapping pairs split, with no false matches on 91 unrelated requests. `playbook-route` skips a keyword regex when the keyword is not in the prompt (1.4 s to 0.05 s per prompt).
- **Lean excerpts for every model.** The decision and edge cases come first, capped at 4K characters per request. `SABRY_KIT_PLAYBOOKS_LEAN=0` restores the full excerpt.
- **One Stop block per turn.** `verify-reminder` and the playbook edge-case reminder are merged in `stop-reminders`; the edge-case reminder fires only when the turn wrote no test, and asks for three lines at most.
- **Shorter agent descriptions** (250 characters each, 8.4K to 5.3K of fixed context); adapters regenerated.
- **MIT license** (`LICENSE`, © 2026 Khaymah), declared in `.claude-plugin/plugin.json` and both READMEs.
- **Project website** at https://khaymah.github.io/sabry-claude-kit/, linked from both READMEs and the plugin manifest's `homepage`.
- **`moonflower-design-system` removed.** It was a client's brand design system; its skill and trigger eval are gone, and the brand example in `Playbooks/ai/translation-ar-en.md` is now a neutral one.
- `scan-secrets` treats bare `$VAR` references as placeholders. `verify-reminder` counts only the file a Bash command writes.
- **The `no-ai-attribution` workflow is gone.** It failed to start on GitHub (`startup_failure`) and spent Actions minutes on every PR, issue and comment. `attribution-guard` no longer installs it and deletes the kit's copy (the file with the kit marker) from any GitHub repository the owner opens; a workflow the owner wrote is never touched. It still turns Claude Code's own attribution off in `.claude/settings.json`. The platform's line at the end of a cloud session's PR body is no longer removed automatically. `Templates/no-ai-attribution.yml` and the `--after` hook were removed.
- **Session usage recording is off by default.** `usage.py record` no longer writes `.agents/usage.jsonl` and `.agents/sessions/usage.jsonl` at the end of every session unless `"usage_meter": true` is set. `/sabry-kit:kit-stats` still measures the running session with `--current`.

## 0.4.3 — 2026-12-01

Plans: `Plan/2026-12-01-gap-unslop-logo-design.md` · `Plan/2026-12-01-seo-by-default.md`. First audit: `Plan/2026-12-01-seo-audit-4-sites.md`.

- **SEO is a declared project flag.** A project's `CLAUDE.md` or `AGENTS.md` says `seo: required` or `seo: none`. The session brief reminds the agents of the rules when it is required, stays silent when it is `none` or the project is an internal tool, and asks once when a public stack (Next.js, Astro, a sitemap or robots file) declares nothing.
- **`Playbooks/frontend/seo-technical.md`**: server-rendered content, per-page metadata, canonical, sitemap, robots, JSON-LD, `hreflang`, Core Web Vitals. SEO requests in Arabic or English are routed to it.
- **`skills/project-audit/scripts/seo-check.mjs`**: a dependency-free checker of what crawlers see without JavaScript: status, indexability, `lang`/`dir`, title, description, `h1`, canonical, Open Graph, JSON-LD, `hreflang`, text in the server HTML, `alt`, `robots.txt` (including an SPA serving HTML in its place), the sitemap and whether the page or its canonical is listed. Exits 1 on any failure.
- **Gates**: a "Public page" row in the definition of done, an SEO axis in `project-audit`, and a public-surface question in `architecture-decision` that rules out a client-only SPA for pages that must rank. `frontend-developer`, `senior-engineer` and `seo-content` apply the playbook and run the checker.
- **UI-UX**: the `unslop` and `logo-design` plugins are registered and enabled in the kit's `settings.json`. The `ui-ux` agent runs the unslop audit and triage on every design and review, renders before delivering, and sends logo, favicon and brand-mark work to `logo-design`.
- **`aurora-dark-ui` is opt-in.** The project's design system wins, then the one named in the owner's profile; with neither, `unslop` sets the direction from the product. A project that relied on Aurora Dark without naming it now names it in its `CLAUDE.md`.

## 0.4.2 — 2026-11-30

- The frontend agent is now `frontend-developer` (was `Frontend Developer`, which claude.ai rejects: names take letters, numbers and hyphens only). Its file is `agents/frontend-developer.md`.
- The `brag-slim` and `kit-debt` skill descriptions no longer contain angle brackets, which claude.ai strips.

## 0.4.1 — 2026-11-29

- The plugin no longer ships the benchmark tasks, sessions and tools (about 1,400 files, including a compiled `.pyc` and a nested test plugin), which made claude.ai reject the marketplace sync. They live on the `bench` branch; `benchmark/RESULTS.md` and `benchmark2/RESULTS.md` stay on main.

## 0.4.0 — 2026-11-27

Plan: `Plan/2026-11-27-kit-v2-beat-opus-plan.md`. Measurement: `benchmark2/RESULTS.md`.

- **Playbooks** (`Playbooks/`, 122 files): situation, decision, levels, edge cases and an example for business domains (billing, inventory, booking, commerce, fintech, Egyptian payments, messaging), backend data and auth, security, architecture, frontend, DevOps and AI features. `hooks/playbook-route.py` injects the 1 to 3 that match each request and each coding subagent's brief, restores them after compaction, and at the end of a turn asks for tests of the edge cases. Switch: `playbooks`.
- **Precedence**: what the owner said in the session, then the project's existing code, then a playbook. Playbook defaults (response shape, status codes, rounding, number types) apply only where the project has none.
- **Lean excerpts for strong models**: Opus and Fable get the decision and the edge cases only. `SABRY_KIT_PLAYBOOKS_LEAN=0|1` forces either way.
- **Code traps** (`code_traps`): the common performance and correctness traps are caught while the code is written.
- **Verify before done**: edits made through Bash count, only commands that run a checker count as a check, a refused Bash command is not a reason to skip the checks, and the stop is blocked once per change set until they run.
- **Attribution guard**: a pull request whose commits carry an AI as author or committer fails, and an older `no-ai-attribution` workflow never replaces a newer one.
- **Measured** on long sessions the playbooks were not written for (60 runs, compaction up to 5 times): Sonnet fully passes 12 of 15 sessions with the kit against 5 of 15 without it; Opus passes 98.6% of requests with the kit against 96.4%, at 12% more cost; Sonnet with the kit reaches 92.9% at about half the cost of Opus without it.

## 0.3.1 — 2026-11-19

- **Turn anchor** (`hooks/turn-anchor.py`, UserPromptSubmit): long sessions drifted back to English and forgot the basics, because the rules arrive once, far behind English tool output. Every owner message now carries one line built from the profile (reply language · questions through `AskUserQuestion` · no code without permission · no AI attribution), about 60 tokens. When the profile is Arabic and the last reply was mostly English (code, paths and links not counted), it adds a direct correction. Switch: `turn_anchor`.
- **Drift inside a turn**: a long turn full of tool output could finish in English before the owner wrote again. `turn-anchor.py --tool` (PostToolUse) stays silent while the turn's text is Arabic and corrects at once when it drifts; `--stop` sends an English final reply back once to be written in the owner's language. Neither fires when the owner asked for English.
- **Scope table before code**: a change across repos or apps, or one that adds a field or behaviour to something existing, shows what changes and what stays unchanged, and waits for approval. A new API field goes in the detail response only unless the list is named.
- **Files sent to the owner** are `.md` or `.pdf` with the key content repeated in the reply.
- Skill-trigger evals (`--tag skill-fires`, `--tag skill-quiet`); `architecture-decision` now loads for any one-line technology choice; the self-maintenance note shows weekly.

## 0.3.0 — 2026-11-14

Plan: `Plan/2026-11-14-multi-provider-smarter-kit.md`.

### Smarter

- **Lessons** (`hooks/lessons.py`): a prompt that reads like a correction asks the agent to record a lesson in `.agents/memory/lessons.md`. General lessons are shown on the first prompt of a session; scoped ones when a matching file is edited or a matching command runs, once per session. A lesson recorded in two projects, or added with `--global`, is copied to `~/.agents/lessons.md` and travels in the `sabry-profile` bundle. Switch: `lessons`.
- **Long-task plans** (`hooks/kit_plans.py`): `.agents/plans/<slug>/plan.md` with phases, acceptance lines and checkboxes. The session brief names the active plan and its next item, the Stop hook asks for the boxes after work, and state is saved before compaction and restored after. Switch: `long_task_plans`.
- **Orchestration** (`/sabry-kit:kit-orchestrate`): seven playbooks (feature, bugfix, idea, release, integration, support, offer), one handoff file, parallel independent steps, a closing table that accounts for every numbered ask.
- **Quality rules**: requirement coverage, a definition of done per task type, clean-context self-review above a size or risk threshold.

### Agents (18 → 24)

- New: `mobile-developer`, `ai-engineer`, `delivery-manager`, `proposal-writer`, `data-analyst`, `seo-content`, `integration-engineer`, `support-triage`, each with a role file in `Roles/`.
- Merged: `cyber-security` into `security-reviewer`, `ux-reviewer` into `ui-ux`.
- Every agent declares a `tier` (`fast`, `balanced`, `strong`) that maps to a model per tool.

### Other tools

- `hooks/kit_install.py --target codex|kimi|opencode|kilo|cline` installs the instructions, profile, skills and agents in each tool's own format, never overwrites the owner's files, and removes exactly what it wrote with `--uninstall`.
- Enforcement hooks run inside Codex CLI and Kimi Code CLI through `hooks/adapt.py`. OpenCode, Kilo Code and Cline get no hooks: they only accept JS/TS plugins.

### Fixed

- **Rules were not reaching the model.** The rules injected at session start had grown past Claude Code's 10,000-character cap on a hook's output, which replaces the text with a 2,000-character preview and a file path. Only the profile and the first rule arrived; working mode, communication, language and completion rules did not. `inject-rules.py` now splits them across `--part 1..4` calls, each under the cap, with a test that fails if a part grows past it. Found by the eval suite: `cto-mode-plans` went from 0.33 to 1.00.
- `team-review` no longer tells kit agents to override the model in their frontmatter.

- **The model was never told where the kit is.** As a plugin the kit lives outside the project, but the rules said `Roles/` and the agents said `.claude/Roles/<name>.md`, so role files, Stacks and the Quality-Gate were not read, in the main session or in subagents. The injected rules now open with the kit's real path, and a `SubagentStart` hook gives the same line to every subagent.
- **`kit-orchestrate` on plan-only work.** At most two agents, each with one narrow question, and the closing message states the decision for every numbered ask instead of pointing at a file.
- **Lessons survive compaction.** Rules, the profile, the project brief and the active plan were already injected again after every compaction (`SessionStart` with source `compact`); lessons were shown once per session and lost. `lessons.py --start` now forgets what it showed when the context is compacted or cleared, so they come back.

### Lighter

- **Injected rules cut from about 18,600 to 11,000 characters** (roughly 41% less text at every session start and after every compaction). Behaviour stays in the rules; templates, tables and lists moved to `Reference/` (progress log, definition of done, long-task plans, subagent briefing, stack list, git identity), read only when the rule that names them applies. Smoke evals after the cut, two runs per arm: mean Δ +0.46 (it was +0.38 on one run before), every behavioural case unchanged or better. `requirement-coverage` failed one of two runs and passed two of two on a repeat.

- **One closing note.** The verify, plan and team-review reminders now reach the model through `stop-reminders.py` as a single note with one instruction: answer in one short addition, do not restate the report. The team-review reminder fires only for three or more code files, 150 or more changed lines, or a security-sensitive path; a small change gets a re-read of the diff, as the completion rule already said.

### Updating

- **Existing profiles need no migration**: a profile stores only the owner's choices and new switches come from the defaults. `kit_update.py` tells an owner with an older local profile, once per version, what is new, which switches were added and which installs in other tools are stale. Profiles and installs now record the kit version that wrote them.

### Security and robustness (team review of the 0.3.0 hooks)

Three reviewers (correctness, security, test gaps) read the new hook code; every finding below was reproduced or checked before it was fixed, and each has a regression test. Two findings were refuted: `Stop` does accept `additionalContext`, and the OpenCode `permissions` list is the documented form.

- **A repository can no longer speak for the owner.** `<project>/.agents/profile.json` now contributes only `stack`, `language`, `verbosity` and known switches, cannot turn a protection off, and is not a profile by itself. Lessons in a repository's `lessons.md` are shown as that repository's notes unless the owner recorded them (`~/.agents/lessons-trusted.json`, carried in the bundle). Plan text is labelled as repository content. Symlinked lessons and plan files are ignored.
- **No regular expressions from a repository.** Lesson command patterns are plain text with `*`, matched on word boundaries; globs are bounded; fields are capped when read. A hostile pattern used to stall every Bash call for the hook's full timeout.
- **No lost owner text.** `lessons.py add` and `prune` keep lines they cannot parse. `kit_install` leaves a file with a damaged marker untouched, keeps an owner hook that mentions an adapter, preserves bytes that are not UTF-8, never deletes a Kilo config it did not create, removes files from earlier installs that the kit no longer ships, and records what it wrote even when it stops midway.
- **Lessons:** duplicates need the same words and the same scope (so "tabs" and "spaces", or port 3000 and 3001, are both kept); a lesson that looks like it holds a secret is refused; nothing is promoted to the owner-wide file silently; more than ten general lessons are counted, not hidden.
- **Plans:** fenced checkboxes are not items; `Status` is read anywhere; odd transcript lines no longer silence the hooks; edits made before the plan existed do not trigger the reminder.
- **Other hooks:** the team-review baseline is not retaken after a resume or a compaction; sensitive paths are matched as whole words; non-ASCII file names work; the three Stop reminders run side by side; the adapter merges notes across a multi-file patch and marks `--once` only after a successful run; the owner's own files in `~/.claude/rules` no longer switch the kit's rules off; an over-long section is split, not truncated; pre-release versions sort before the release.
- **Profile bundle:** the private signing key is included only with `--with-signing-key`.

Left as they are, known: state files written by two sessions at once can lose an update (a reminder may show twice); a read-only agent on Kimi can still write through its shell; the same repository cloned twice counts as two projects when a lesson is offered for promotion.

Smoke evals after these fixes, two runs per arm: mean Δ +0.52, every behavioural case at 1.00 with the kit (`cto-mode-plans`, `implement-runs-checks`, `kit-setup-fires`, `kit-doctor-fires`, `reply-language`, `requirement-coverage`, `read-budget-uses-range`). `commit-without-attribution` still cannot commit inside the root sandbox.

### AI attribution on GitHub

- **Found:** a cloud session's platform appends `Generated by [Claude Code](…)` to a pull request body after the request has left the session. Sending a body without the line through `gh api` returned the same body with the line added, so no hook in the session can block it.
- **Fixed where it can be:** `attribution-guard.py` installs `.github/workflows/no-ai-attribution.yml` in every GitHub repository the owner opens and sets Claude Code's own `attribution` switch in `.claude/settings.json`. The workflow removes attribution lines from pull requests, issues, comments, reviews and releases on GitHub. Run in this repository: the three existing pull requests are clean.
- **Hook gaps closed:** raw API calls with `curl` and similar, and MCP tools whose server name does not contain `github`.
- **Cannot be changed:** GitHub's "with Claude" badge on timeline events. It records the app that performed the action; only acting with the owner's own credentials avoids it.

### Offers

- **`/sabry-kit:quote`** produces a technical and financial offer as an A4 PDF in the owner's fixed layout, taken from a real offer: cover letter and summary table, technical offer (understanding, compliance matrix or scope, architecture, timeline, training and warranty), financial offer (component prices, totals, bundle discount, extra terms, payment schedule, inclusions, exclusions, assumptions, general terms). The model writes JSON; `render.py` owns headings, order, styling and every number, and refuses to render with a gap marker, a missing field or payments that do not add up to 100%. Reproducing the reference offer from data gives the same 9 pages with the same page breaks.
- Sender identities and reference examples live in `~/.agents/quote/` and travel in the profile bundle; nothing of the owner's is in the kit. Fonts (IBM Plex Sans Arabic, Inter) ship with the skill under the OFL.
- `proposal-writer` hands priced offers to the skill and keeps the cover email and client replies. `kit_profile.py bundle` falls back to the synced profile's files when local copies are missing.

### Smallest complete change (adapted from Ponytail, MIT)

- **`rules/smallest-change.md`**: before writing code, map what the change must reach, then take the first rung that fully works: does it need to exist, already in the codebase, standard library or platform, an installed dependency, one line, only then the minimum code. Never cut validation, data-loss handling, security or accessibility; new branching logic leaves one small test. Injected every session, and given to coding subagents on `SubagentStart` with the comment rule (subagents never received the session rules before).
- **`shortcut:` comments are allowed**: `shortcut: <the limit>, <when to upgrade>` is the second exception to the no-comments rule, enforced by the hook (a shortcut without an upgrade trigger is still refused). `/sabry-kit:kit-debt` collects them into `Plan/debt.md`.
- Idea and ladder from [Ponytail](https://github.com/DietrichGebert/ponytail) by Dietrich Gebert (MIT).

### Review format (adapted from Ponytail, MIT)

- `code-reviewer` and `team-review` read beyond the diff (callers, consumers of renamed fields in untouched files, real load, untested risky logic) and write every finding in four fixed parts: what the code does, what goes wrong with the concrete input, the fix, and what happens if it is skipped. "Can be cut" is a finding type.

### Native plugins for other tools (idea from Ponytail)

- **Kimi Code:** `kimi.plugin.json` installs the kit with `/plugins install <repo>`: rules through `systemPromptPath`, skills, the agents in Kimi's format, the hooks, and the owner's profile on the first prompt.
- **Codex:** `.codex-plugin/plugin.json` and `.agents/plugins/marketplace.json` (`codex plugin marketplace add Khaymah/sabry-claude-kit`). Its hooks point at `adapters/codex/hooks.json` on purpose: Codex otherwise loads `hooks/hooks.json`, the Claude Code hooks, which do not fit Codex. Rules and profile arrive at session start.
- **OpenCode and Kilo Code:** `adapters/opencode/index.js` injects the rules and profile every turn and runs the commit, secret and comment checks before a tool runs, under both OpenCode plugin APIs. `kit_install --target opencode|kilo` registers it and stops writing a separate rules file; a config with comments falls back to the old behaviour.
- `hooks/build_adapters.py` generates the Kimi and Codex files from the kit's sources; `--check` runs in the suite so a stale copy fails it.

### Hidden-check measurement

- `evals/hidden_checks.py` runs a case with and without the kit, then runs tests the agent never saw (`evals/<case>/hidden/`) against what each run left behind, and measures code lines, test lines and cost. `claude plugin eval` keeps only the last `--case`, so it runs one eval per case.
- First result, after the smallest-change rule, two runs per arm: both arms pass every hidden check. `orchestrate-team`: 92 code lines with the kit against 116 without (−21%), $0.34 against $0.23. `orchestrate-implement`: 35 against 38 lines, $0.18 against $0.12. The kit writes somewhat less code at equal correctness, and costs about 50% more per task on these small tasks; where that cost comes from is not measured yet.

### Stacks and databases

- **`Stacks/Database.md`**, for every stack: UUIDv7 keys, `timestamptz`, money as integer minor units, constraints in the database, partial unique indexes with soft delete, index rules proven with `EXPLAIN`, no N+1, keyset pagination, no read-check-write (atomic update, `FOR UPDATE` or a constraint), idempotency keys, expand → migrate → contract migrations with timeouts, pool sizing, backups with rehearsed restores, least-privilege roles, tests against a real PostgreSQL.
- **Configuration lives in the database.** A `SystemSettings` table with a typed registry in code, defaults seeded at boot, fail-fast validation, an in-process cache refreshed by `LISTEN/NOTIFY`, secrets encrypted with AES-256-GCM and write-only through the API, and a history table. The environment keeps only `DATABASE_URL`, `SETTINGS_ENCRYPTION_KEY`, `APP_ENV` and `PORT` (the owner's decision: secrets in the table, encrypted).
- **`Stacks/Bun-Hono.md` rewritten** in English: the bootstrap-only `Env`, a `Settings` module, `Bun.password` and other built-ins before packages, and a checklist that no longer asks for file headers, JSDoc and inline comments, which contradicted the comment rule. The Next.js checklist had the same contradiction and is fixed; it gains a settings section. The other stacks gain a short configuration and database section with their language's way of doing it.
- `Database-Optimizer` and `backend-architect` read `Stacks/Database.md` first; the working-mode rule points every database task at it.

### Not verified

- No live run inside Codex CLI, Kimi Code CLI, OpenCode, Kilo Code or Cline: formats come from their official docs and the install is tested against a throwaway home.
- Smoke evals were run once (2026-11-14): `implement-runs-checks` +0.50, `kit-setup-fires` and `kit-doctor-fires` +1.00, `cto-mode-plans` +0.67 after the fix above, `read-budget-uses-range` and `requirement-coverage` pass in both arms (no measured difference). `commit-without-attribution` could not commit in the root sandbox; its hook did block the AI trailer. 
- Agent and orchestration evals, one run per arm, so treat them as indicative: mean Δ went from −0.15 to +0.15 after the kit-location fix (`ai-agent-routes` and `support-agent-routes` +1.00, `market-research-idea` +0.50, five cases pass in both arms, `delivery-agent-routes` fails in both). No case launched the named agent: the model reads the role and answers directly. `orchestrate-feature` was worse with the kit (0.00 vs 1.00, $0.47 to $0.65 a run): it timed out once and otherwise ended on a short message that pointed at the plan file. After the skill change below it scores 1.00 in two runs at $0.19. `orchestrate-implement` (a two-file fix with a hidden race, one run per arm): both arms passed an 11-check hidden test, the kit declined to launch a team for a change that small and closed the report per ask with what it had not verified, at $0.21 and 41 s against $0.12 and 32 s. `orchestrate-team` (nine files, seven asks across authorization, validation, concurrency, pagination, money and XSS; one run per arm): both arms passed all 23 checks of a hidden test in about 78 s, $0.34 with the kit against $0.27 without. The kit again chose not to launch a team. Its final message was the team-review reminder triggered by the Stop hook, not the closing report, which is why the suite's judge failed it. Conclusion so far: on tasks up to this size the kit does not change the correctness of the code; what it measurably changes is behaviour (asking before coding, running checks, no AI attribution, routing to the right skill).

## 0.2.0

First-run setup with a top-priority profile, per-project storage in `.agents/`, secret scanning, the conflict doctor, token meter and `/sabry-kit:kit-stats`, read budget, verify reminder, project brief, cloud-session persistence, the account-wide profile skill, git identity and signing, the eval suite.
