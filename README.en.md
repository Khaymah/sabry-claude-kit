# sabry-kit

[العربية](README.md) · **English** · [Website](https://khaymah.github.io/sabry-claude-kit/)

One portable brain for your coding agent. It asks how you work once and keeps the answers as top-priority settings. It keeps each project's memory inside that project, stops secrets from being committed, and finds plugins or settings that fight it, then fixes them with your consent.

Built for [Claude Code](https://code.claude.com) as a plugin, and installs into Codex CLI, Kimi Code, OpenCode, Kilo Code and Cline with one script ([how](#codex-cli-and-kimi-code-cli-each-tool-on-its-own)). Its hooks also run under Codex CLI, Gemini CLI and Cursor ([details](hooks/README.md#8-أدوات-تانية-codex--gemini-cli--cursor)).

---

## Contents

1. [Quick start](#quick-start)
2. [What it does](#what-it-does)
3. [Commands](#commands)
4. [The agent family](#the-agent-family)
5. [Inside every project: `.agents/`](#inside-every-project-agents)
6. [Your settings (the profile)](#your-settings-the-profile)
7. [Cloud sessions](#cloud-sessions-claude-code-on-the-web)
8. [Cost and performance](#cost-and-performance)
9. [Benchmark](#benchmark)
10. [Repository layout](#repository-layout)
11. [Other ways to install](#other-ways-to-install)
12. [Updating](#updating)
13. [Customizing](#customizing)
14. [Security and privacy](#security-and-privacy)

---

## Quick start

**1. Install the plugin** from inside Claude Code:

```text
/plugin marketplace add Khaymah/sabry-claude-kit
/plugin install sabry-kit@sabry-kit
```

**2. First-run setup:** two minutes of questions; your answers become top-priority settings:

```text
/sabry-kit:kit-setup
```

**3. Conflict check:** finds any plugin, skill, hook or setting that fights the kit, and fixes only what you approve:

```text
/sabry-kit:kit-doctor
```

**4. Open any project.** `.agents/` is set up automatically, and from the next session memory and plans are written inside the project.

> Requirements: Python 3.8+ on PATH (every hook is stdlib only) and Git. Works on Windows, macOS, Linux and in Claude Code cloud sessions.

---

## What it does

| Feature | Details |
|---|---|
| 👤 **Top-priority profile** | `/sabry-kit:kit-setup` asks for your name, language, reply style, working mode, stack, cost vs quality and which rules to enforce. The answers are injected **first** in every session and override any rule, CLAUDE.md or other plugin |
| 🗂️ **Each project keeps its memory** | Auto memory, agent memory, plans, temp files and session copies live in `.agents/` inside the project, not in `~/.claude`. Remove the kit and nothing is lost |
| 🧭 **Starts knowing the project** | Every session opens with the stack, the check commands, the folders, git state and the last "next" from `Plan/Progress`, as a small brief instead of exploration |
| 🔐 **Secret scan before every commit** | API keys, tokens, private keys, `.env` files. Runs as a Claude Code hook and as a git pre-commit hook, so the project is protected from any tool or person |
| 🩺 **Conflict doctor** | `/sabry-kit:kit-doctor` scans everything installed, ranks conflicts by severity, and fixes them with your consent, with a backup and one-command undo. Once a day it alerts you to a high-severity conflict |
| 🎭 **Agent family** | 24 agents with clear roles (CTO · PM · BA · Market Research · Security · DevOps …), all in the same compact shape, each reading its role file from `Roles/` |
| 🔒 **Rules enforced by hooks** | English commits with no AI attribution · code without comments · Next.js layout · duplication warning · team review reminder. Each one can be switched off in the profile |
| 🎓 **Learns from your corrections** | Say "wrong" or "I told you" and the lesson is recorded in `.agents/memory/lessons.md`, then shown in later sessions at the same file or command. A lesson seen in two projects becomes owner-wide |
| 🗺️ **Long tasks stay on track** | A checkbox plan in `.agents/plans/`, shown at every session start with its first unchecked item; its state is saved before context compaction and restored after |
| 🎼 **Team orchestration** | `/sabry-kit:kit-orchestrate`: 7 playbooks with a fixed sequence, one handoff file, and a closing table that accounts for every ask |
| 🧭 **A project from start to finish** | `/sabry-kit:kit-project`: six phases, each closed by a gate (Go/No-Go · Scope · Technical · Release · Production · Closure), one state file per project, a template for every document, and a line at every session start that says which phase the project is in and what the next gate still needs. For client projects and your own products |
| 🌙 **Night run** | `/sabry-kit:kit-night`: say you are going to sleep, answer every question once, and the kit writes a night order and works alone: each task on its own branch and draft pull request with its checks, anything that needs a decision parked with its question. In the morning "where are we" gives every task and its state, and a "start here" list of `path:line` per pull request. Nothing is merged, deployed or sent to a client without you, and hooks enforce it, not instructions |
| ✅ **Definition of done** | Per task type (feature · bugfix · refactor · migration), with a clean-context review for large or sensitive changes |
| 🔌 **Any AI agent** | `kit_install.py` installs instructions, skills and agents into Codex, Kimi, OpenCode, Kilo Code and Cline in each tool's format; `hooks/adapt.py` runs the same hooks under Codex, Kimi, Gemini CLI and Cursor |
| 📚 **Playbooks** | A best-practice library in `Playbooks/`: backend and the qualities (maintainability, observability, performance, testability, reliability). One situation per file, one decision, three levels (Minimum · Standard · Advanced), edge cases and verify checks. Agents read an index, then 1-3 files. Plus `quality/BASELINE.md` for every code task and `quality/TRAPS.md` |
| 🪤 **Code traps** | `enforce-code-traps` blocks `update` without `where` and `forEach(async)` (a deliberate case passes with `// IMPORTANT: allow-…`), and flags sync I/O, N+1, `fetch` without a timeout, unbounded input and float money; an ESLint preset in `Templates/eslint/` ([benchmark](#benchmark)) |
| 💸 **Lower cost** | Smaller context per session, lighter agents, cheaper defaults ([details](#cost-and-performance)) |

---

## Commands

| Command | What it does |
|---|---|
| `/sabry-kit:kit-setup` | First-run setup, or change your settings |
| `/sabry-kit:kit-doctor` | Find conflicts and fix them with consent |
| `/sabry-kit:kit-stats` | Where the tokens went: per session and per tool, the largest results, re-read files, and savings backed by the numbers |
| `/sabry-kit:kit-reload` | Updates the kit in a running container to the latest version on GitHub, and the profile from your Shared_Memory, without a restart or a new session; says what works now and what needs a new session. `--undo` puts the previous kit back |
| `architecture-decision` | Loads on its own for an architectural decision (stack · schema · API · auth): Quality-Gate + ADR |
| `/sabry-kit:team-review` | Parallel review of changes (security · correctness · tests · UX), every finding verified before it is shown |
| `/sabry-kit:kit-orchestrate` | Coordinates several agents on one job through a fixed playbook (feature · bugfix · idea · release · integration · support ticket · client offer), with one handoff file and a coverage table at the end |
| `/sabry-kit:kit-project` | Runs a project from the first lead or idea to closure, from plain sentences with no command named ("the client signed", "add X", "where are we"): `init` · `status` · `next` · `gate` · `change` · `portfolio` · `pdf`. A gate does not close while a document is missing, holds `TBD` or an item is open, and only with your approval. Every `SCOPE` line is followed through the plans to G4 (`kit_project.py coverage`), and change requests show in `status`. `portfolio` is one table of all your projects (kept in the shared memory), and `pdf` is the client's copy of the scope, the UAT acceptance or the handover record, in the look of your offers, with the signature fields left blank for the client (`--sign`). Minimum needs 4 documents, Standard 9 or 10 |
| `/sabry-kit:kit-night` | The night run, from plain sentences ("I'm going to sleep", "keep going while I'm away", "what did you do last night"): collects what is open, asks every question before you leave, writes the night order with its limits (until when, how many tasks, what is refused), works task by task on `night/<date>/…` branches and draft pull requests, and closes with a report that carries a review map per pull request. While the order runs: no question, no commit or push outside the night branches, no merge or release |
| `/sabry-kit:quote` | A technical and financial offer as a PDF, always in your fixed layout: cover letter with a summary table, technical offer, financial offer with totals, discount and payment terms. Asks you at any point and never invents a price. Your identities (company, signer…) and reference example live in your private profile, not in the kit |
| `/sabry-kit:kit-debt` | Collects the shortcuts marked in code (`shortcut: <limit>, <when to upgrade>`) into a ledger with location and age, and says which are due |
| `/sabry-kit:project-audit` | Full project audit: security, quality, performance, architecture, with an Arabic report |
| `/sabry-kit:self-maintain` | Maintain the kit itself: opens a PR with improvements, never auto-merges |
| `/sabry-kit:brag-slim` | A short launch video for a project or site |
| `aurora-dark-ui` | A design system loaded automatically for UI work in that style |
| `ops-dashboard-ui` | A complete dashboard as working code (React 19 + Tailwind v4 + base-ui), Arabic and English: a menu that folds to icons, a smart table with column order, grouping and Excel, cards on phones, stacked sheets, personal settings, 26 fixed motions and ten ready modules (work list with several filters, calendar, performance, org chart, sign-in and roles, import/export, rules, trash, live, help), with one command that makes the complete example. It builds a new dashboard or converts a running one without losing a function, with scripts that audit every screen, measure the motion and generate the handoff document |
| `color-palette` | Loads on its own when UI work starts on a project with no colours: picks a 60/30/10 palette (base · structure · one accent for the CTA), checks contrast with a script, writes semantic tokens and renders a preview card for approval |

> The names avoid Claude Code's built-in commands (such as `/doctor`) and other plugins; `kit-doctor` warns you if a clash appears later.

---

## The agent family

The right role activates from the context of the request (full table in [Roles/README.md](Roles/README.md)). Each agent's model comes from `model:` in its file; all are `sonnet` today.

| Area | Agents |
|---|---|
| Decisions and product | `cto` · `senior-pm` · `business-analyst` · `market-researcher` · `growth-strategist` · `business-developer` |
| Delivery and clients | `delivery-manager` · `proposal-writer` · `support-triage` |
| Data and reach | `data-analyst` · `seo-content` |
| External systems | `integration-engineer` |
| Building | `senior-engineer` · `backend-architect` · `frontend-developer` · `mobile-developer` · `ai-engineer` · `Database-Optimizer` · `devops-sre` · `qa-tester` · `tech-writer` |
| Review and design | `code-reviewer` · `security-reviewer` (security review + threat modeling) · `ui-ux` (design + UX review) |

Order for a new product idea: `market-researcher` (worth it?) → `senior-pm` (what to build?) → `business-analyst` (requirements) → `cto` (architecture).

---

## Inside every project: `.agents/`

```text
your-project/
  .agents/
    memory/          auto memory (MEMORY.md + one file per topic)        ✅ git
    agent-memory/    per-agent memory (.claude/agent-memory links here)  ✅ git
    plans/           plan-mode files                                      ✅ git
    scratch/         temp files instead of /tmp                           ❌
    sessions/        session transcript copies                            ❌
    profile.json     (optional) settings for this project only
    secrets-allowlist  (optional) secret-scan exceptions
```

- **First session in a project:** sets this up automatically; the hook skips steps that are already done.
- **Old memory:** copied once from `~/.claude/projects/`; the original stays where it was.
- **Project files:** no tracked file is edited. Machine-specific paths go to `.git/info/exclude`.
- **When it takes effect:** Claude Code picks up the new memory path from the **next session**.
- **Memory is committed:** so it travels with the project to any machine. The secret scan stops any commit that contains a secret.

Details and switches: [hooks/README.md › storage](hooks/README.md#5-التخزين-جوه-المشروع-agents).

---

## Your settings (the profile)

| File | Contents |
|---|---|
| `~/.agents/profile.json` | `kit-setup` answers and rule switches (`settings`) |
| `~/.agents/profile.md` | Free-form personal context (goals, constraints, preferred hosting); read only for strategic decisions |
| `sabry-profile` skill on claude.ai | Both of the above in one zip uploaded once: reaches every machine and cloud session. Merged with the local file key by key, the newer wins |
| `<project>/.agents/profile.json` | Tuning for one project: `stack`, `language`, `verbosity` and switches only. The file arrives with the repository, so it cannot turn a protection off (secret scan, commit rules, signing, comments) or write instructions in your name |

- **Order:** kit defaults < `~/.agents/profile.json` < project profile < `SABRY_KIT_<KEY>` env vars (for example `SABRY_KIT_SOUNDS=0`).
- **Switched-off rule:** not injected at all, and its hook stays silent.
- **Where your data lives:** always outside the kit repository, so the kit stays generic and shareable.

Full list of switches: [hooks/README.md › profile](hooks/README.md#2-الـ-profile-إعداد-أول-مرة).

---

## Cloud sessions (Claude Code on the web)

Each cloud session starts in a fresh container that is deleted afterwards, and ignores `~/.claude/settings.json` and `.claude/settings.local.json`. The kit handles that:

| Item | In the cloud |
|---|---|
| The plugin | Arrives through claude.ai sync, no step needed |
| The profile | **Once for the whole account:** `kit-setup` builds `sabry-profile.zip`; upload it on claude.ai → Settings → Skills and it syncs to every cloud environment and every machine. Fallback: the `SABRY_KIT_PROFILE_JSON` environment variable; a project's `.agents/profile.json` overrides everything |
| Auto memory | `autoMemoryDirectory` is ignored there, so the kit copies `.agents/memory` to where Claude Code reads it at session start and copies new memory back to `.agents/memory` at the end of every turn |
| Plans | New plans in `~/.claude/plans` move into `.agents/plans` |
| Agent memory · secret scan | Work as usual: the link and the pre-commit hook are recreated every session |
| `/sabry-kit:kit-stats` | Measures the running session (`--current`). Recording sessions to `.agents/usage.jsonl` is off by default; `"usage_meter": true` turns it on |
| **Persistence** | Everything in `.agents/` must be committed and pushed before the container is deleted. The kit reminds the agent once per set of changes |

**Why not fully automatic?** Claude Code only **downloads** the skills and plugins on your account; it never uploads. Uploading the zip once is the only manual step; after that there is no per-environment or per-machine setup. The kit itself already syncs everywhere because it is a plugin on your account.

## AI attribution in pull requests: who adds it and who removes it

| Where | Added by | What the kit does |
|---|---|---|
| Commit message | the model | `enforce-commit-style` blocks it before it is written |
| A PR description or comment the model writes (`gh`, `gh api`, `curl`, MCP) | the model | the same hook blocks it |
| The `Generated by [Claude Code]` line at the end of a PR description from a **cloud session** | the platform, after the request leaves the session | no hook can see it, and the kit does not remove it. `attribution-guard` turns Claude Code's own attribution off in `.claude/settings.json`, but this line comes from the platform. Remove it by hand from the PR description before merging |
| The **with Claude** badge beside a timeline event (a label added, a PR opened…) | GitHub itself: it records that the action came through the Claude app | **cannot be removed**. It is not text. The only way to avoid it is to do the action with your own account (from your machine with `gh`, or on github.com) |

- Earlier versions installed `.github/workflows/no-ai-attribution.yml` to remove that line. It was dropped in 0.5.0: it failed on GitHub with `startup_failure` and spent Actions minutes on every PR and comment. `attribution-guard` now deletes the kit's copy from any repository you open, and never touches a workflow you wrote yourself.
- `"github_owners": ["Khaymah"]` in the profile limits this to those accounts; empty means every GitHub repository you open. `"attribution_guard": false` turns it off.

## Updating when you already have a profile

The profile stores **only your choices**; every other switch comes from the defaults at read time. So:

| Question | Answer |
|---|---|
| Re-run `kit-setup` after an update? | No. Your choices stay as they are; there is no migration |
| New switches (such as `lessons`, `long_task_plans`)? | On from the first session. Turn one off in `kit-setup` or with `"settings": {"lessons": false}` |
| How do I learn what is new? | In the first session after the update the kit tells you once: what is new and which switches were added. On demand: `python3 hooks/kit_update.py status` |
| The `sabry-profile.zip` uploaded to claude.ai? | Keeps working. Re-upload only after changing settings, adding owner-wide lessons or changing the signing key |
| The signing key in the zip? | Not included by default. `kit_profile.py bundle --with-signing-key` adds it, and the private key is then uploaded with the zip to claude.ai |
| Codex · Kimi · OpenCode · Kilo · Cline? | The installed copies are static: run `kit_install.py --target <tool>` again. The notice names the tools whose copy is older |
| Cloud sessions? | They get the update with the plugin. The "what is new" notice is not shown there (a container cannot remember having said it) |

## Cost and performance

| Change | Effect |
|---|---|
| The profile is injected as a ~1KB summary; personal context is read on demand | instead of 9KB every session |
| Switched-off rules are not injected; path-scoped rules become a pointer; `code-tools` only when `code-review-graph` is installed | ~15% less context per session |
| All agents follow the same compact shape (dropped the memory instructions Claude Code already injects) | 3 agents from 52KB to 8KB |
| Defaults: `effortLevel: high` · `autoCompactWindow: 200000` · `CLAUDE_CODE_MAX_OUTPUT_TOKENS: 32000` · `BASH_MAX_OUTPUT_LENGTH: 20000` | smaller context per turn, shorter outputs |
| Subagent briefing template (`rules/subagents.md`): goal, what is ruled out, report length cap | shorter reports entering the main context |
| `cost_profile` in the profile, checked by `/sabry-kit:kit-doctor` | alert when settings cost more than you chose |
| All model-facing instructions in English (rules · Roles · agents · skills), replies in your language | the kit's fixed overhead at session start went from ~7.2k to ~5.6k tokens (−22%), measured with the evals |
| Token meter (`usage.py`) + `/sabry-kit:kit-stats` | every session is measured: exactly where the waste is |
| `read-budget`: no accidental full read of a file over 800 lines | read only the part needed, since results are re-sent every turn |
| `verify-reminder`: a check before "done", using the project's own commands | fewer bugs, less rework |
| `lessons`: an owner correction becomes one line in `.agents/memory/lessons.md` and is shown in later sessions at the same file or command | the mistake is not repeated, with no re-explaining |
| `kit_plans`: a long task gets a checkbox plan in `.agents/plans/<slug>/plan.md`, shown in every session brief and saved before compaction | a new session continues from the first unchecked item instead of re-exploring |

## Benchmark

Three setups on **12 tasks** from easy to hard (build, fix, design, code review), written in Arabic the way the owner types them: **no plugin**, **the kit before Playbooks**, and **the current kit**. Each setup ran 3 times per task (108 runs on Sonnet, $19). Besides the graders, **hidden tests** run against the code each agent actually wrote: a stock race, an N+1 page, a tenant leak, a tampered webhook, CSV formula injection, money.

| Metric | No plugin | Kit (before) | Kit (Playbooks) |
|---|---|---|---|
| Grader score | 84% | 79% | **85%** |
| Hidden tests (build and fix tasks) | 99% | 96% | **100%** |
| Medium tasks (score) | 69% | 71% | **81%** |
| Design tasks (score) | 61% | 62% | **71%** |
| Hard tasks (score) | **85%** | 82% | 79% |
| Cost per run | **$0.098** | $0.209 | $0.221 |
| Input tokens per run | **60K** | 153K | 173K |

**Honest reading:**
- **Playbooks fixed a regression:** the old kit scored **below** plain Claude (79% vs 84%); the current kit is back above it, at almost the same cost as the old kit (+6%).
- **The real gain is on medium and design tasks** (+10 to +12 points). On easy tasks every setup scores 100%; on hard ones the difference is within noise and slightly the other way.
- **The price:** the kit costs about **2.25×** plain Claude and uses about 3× the input tokens, because the agent reads rules and playbooks. That is the next thing to bring down.
- With 3 runs per setup, differences of two or three points are not decisive; rely on the hidden tests and the task breakdown.

**Without a model (deterministic):** the current kit catches **18 of 22** code traps while writing (3 blocked before the write, the rest reported), the old kit **0 of 22**, with no false positives on 24 correct snippets. Context injected at session start is unchanged (≈13.4K characters): the library is read on demand.

Full report (per task, by difficulty and task type, method and limits): [`benchmark/RESULTS.md`](benchmark/RESULTS.md). Long sessions on Sonnet and Opus: [`benchmark2/RESULTS.md`](benchmark2/RESULTS.md). Tasks and tools live on the `bench` branch so they stay out of the plugin. Reproduce: `git checkout bench`, then `benchmark/run.sh origin/main 3 sonnet`.

---

## Repository layout

| Path | Purpose |
|---|---|
| `.claude-plugin/` | Plugin and marketplace manifests |
| `agents/` | The 24 agents |
| `Roles/` | One file per role (thinking frame · reply template · anti-patterns), read by the agent before it works |
| `rules/` | Rules injected every session (communication · working mode · language · comments · subagents · storage …) |
| `Reference/` | Detail the rules point to, read only when needed (progress log · definition of done · long-task plans · subagent briefing · stack list · git identity) |
| `skills/` | Commands and design systems (table above) |
| `hooks/` | Every hook plus `kit_profile.py`, `doctor.py`, `adapt.py` and the tests. **Full guide: [hooks/README.md](hooks/README.md)** |
| `sounds/` | Notification sounds + `play.py` (Windows · macOS · Linux) |
| `Stacks/` | Per-stack guidance (Next.js · Bun/Hono · Node · React · Go · Rust · PHP · .NET · Astro · GraphQL) · plus `Stacks/Database.md` for databases in every stack, with configuration in a `SystemSettings` table instead of env vars |
| `Playbooks/` | The best-practice library: `INDEX.md` router · `backend/` · `quality/` (`BASELINE.md` · `TRAPS.md` · the qualities) · `architecture/` · `practices/` |
| `Templates/eslint/` | ESLint preset for the type-aware traps |
| `benchmark/` · `benchmark2/` | Results: [`benchmark/RESULTS.md`](benchmark/RESULTS.md) · [`benchmark2/RESULTS.md`](benchmark2/RESULTS.md). Tasks and hidden tests are on the `bench` branch |
| `Patterns/` · `Anti-patterns/` · `Decisions/` | Accumulated knowledge: what worked, what to avoid, and the ADR format (`Decisions/README.md`). A project's ADRs live in its own `Plan/ADR/`; cross-project ones in the owner's Shared Memory |
| `Quality-Gate.md` | The eight axes for architectural decisions |
| `CommunicationProfiles.md` | Writing style per audience |
| `PersonalContext.md` | **Template** for personal context (the real one is `~/.agents/profile.md`) |
| `CLAUDE.md` · `settings.json` | For the symlink install (method 2 below) |
| `_Audit/` · `_Archive/` | Older audit output and archived material |

---

## Other ways to install

### Try it: one session from a local clone

```bash
git clone https://github.com/Khaymah/sabry-claude-kit.git ~/sabry-claude-kit
claude --plugin-dir ~/sabry-claude-kit
```

### Machine-wide `CLAUDE.md` and `settings.json` (symlinks)

The plugin brings agents, skills and hooks, but not `CLAUDE.md` or `settings.json`. To use those too:

**macOS / Linux / WSL**

```bash
cp -r ~/.claude ~/.claude.backup 2>/dev/null
mkdir -p ~/.claude
KIT=~/sabry-claude-kit
ln -sfn "$KIT/CLAUDE.md"     ~/.claude/CLAUDE.md
ln -sfn "$KIT/settings.json" ~/.claude/settings.json
ln -sfn "$KIT/rules"         ~/.claude/rules
```

**Windows (PowerShell as Administrator or with Developer Mode)**

```powershell
$Kit = "$HOME\sabry-claude-kit"
New-Item -ItemType Directory -Force "$HOME\.claude" | Out-Null
New-Item -ItemType SymbolicLink -Force -Path "$HOME\.claude\CLAUDE.md"     -Target "$Kit\CLAUDE.md"
New-Item -ItemType SymbolicLink -Force -Path "$HOME\.claude\settings.json" -Target "$Kit\settings.json"
New-Item -ItemType SymbolicLink -Force -Path "$HOME\.claude\rules"         -Target "$Kit\rules"
```

- **The kit's `settings.json`:** registers the marketplace and enables `sabry-kit@sabry-kit`, so the plugin installs itself.
- **`agents/`, `skills/`, `hooks/`:** don't symlink them, or everything shows up twice (`kit-doctor` flags it).
- **Hooks:** never run from symlinks; they come from the plugin only.

### Native plugins (no script)

| Tool | Install | What arrives |
|---|---|---|
| Kimi Code | `/plugins install https://github.com/Khaymah/sabry-claude-kit`, then `/reload` | rules in the system prompt every turn, skills, the 24 agents, hooks, and the profile with the first message |
| Codex | `codex plugin marketplace add Khaymah/sabry-claude-kit`, then `codex plugin add sabry-kit@sabry-kit`, then trust the hooks in `/hooks` | skills, hooks, rules and profile at session start. Codex plugins do not carry agents: `kit_install.py --target codex --no-hooks` |
| OpenCode · Kilo Code | `kit_install.py --target opencode` (or `kilo`) registers the kit's plugin in the tool's config | rules and profile **every turn**, commit, secret and comment checks before tools run, skills and agents |

- Do not combine a plugin with `kit_install` for the same tool (except agents in Codex), or the hooks run twice.
- **Not tried inside the tools:** formats come from the official docs (2026-11-17); the OpenCode plugin is tested with node under both APIs (V1 and V2), but blocking by throwing in V2 is not documented explicitly.

### Codex CLI and Kimi Code CLI (each tool on its own)

One script installs the kit into the tool in its own format. Needs a local clone of the kit and Python:

```bash
python3 ~/sabry-claude-kit/hooks/kit_install.py --target codex
```

```bash
python3 ~/sabry-claude-kit/hooks/kit_install.py --target kimi
```

| Installed | Codex CLI | Kimi Code CLI |
|---|---|---|
| Instructions + profile | a block inside `~/.codex/AGENTS.md` | a block inside `~/.kimi-code/AGENTS.md` |
| Skills | `~/.agents/skills/` (shared) | `~/.agents/skills/`, invoked as `/skill:<name>` |
| Agents | `~/.codex/agents/*.toml` | `~/.kimi-code/agents/sabry-kit/*.md` |
| Hooks | `~/.codex/hooks.json` | `~/.kimi-code/config.toml` |

- **Your content is untouched:** in `AGENTS.md` the kit writes only between two markers, and a skill or agent of the same name that is yours is never overwritten.
- **Preview:** `--dry-run`. **Remove:** `--uninstall` deletes only what the kit wrote.
- **After any kit or profile update:** run the same command again.
- **Models:** each agent has a tier (`fast` · `balanced` · `strong`). The default is the tool's own model; to pin one: `"providers": {"codex": {"tiers": {"strong": "<model>"}}}` in the profile.
- **Hooks are installed with the rest** (in `~/.codex/hooks.json` and a `[[hooks]]` block in `~/.kimi-code/config.toml`; hooks you already have are kept):

  | Rule | Codex CLI | Kimi Code CLI |
  |---|---|---|
  | AI-attribution ban + English commits | ✅ | ✅ |
  | Secret scan before commit | ✅ | ✅ |
  | Code without comments | ✅ (reads `apply_patch`) | ✅ |
  | Next.js layout | ❌ | ✅ |
  | Your git identity + signing with your key | ✅ | ✅ |
  | Project brief at session start | ✅ | ✅ (with the first prompt) |
  | Sounds | ✅ | ✅ |
  | Per-project memory · token meter · verify reminder | ❌ (they depend on Claude Code's formats) | ❌ |

- **Codex asks you to review new hooks once:** type `/hooks` inside Codex and approve; they do not run before that.
- **If you move the kit folder:** run the install command again, since hooks are registered with its path. `--no-hooks` installs without them.
- **GLM:** has no official CLI; it runs from tools such as OpenCode, KiloCode and Cline. Support for those is a later phase of the [plan](Plan/2026-11-14-multi-provider-smarter-kit.md).

### OpenCode · Kilo Code · Cline (where GLM runs)

GLM has no official CLI; it runs inside these tools. Same script:

```bash
python3 ~/sabry-claude-kit/hooks/kit_install.py --target opencode
```

```bash
python3 ~/sabry-claude-kit/hooks/kit_install.py --target kilo
```

```bash
python3 ~/sabry-claude-kit/hooks/kit_install.py --target cline
```

| Installed | OpenCode | Kilo Code | Cline |
|---|---|---|---|
| Instructions + profile | a block inside `~/.config/opencode/AGENTS.md` | `~/.config/kilo/sabry-kit.md` plus an entry in `instructions` in `kilo.jsonc` | `~/.cline/rules/sabry-kit.md` |
| Skills | `~/.agents/skills/` (read by default) | `~/.agents/skills/` (read by default) | `~/.cline/skills/` |
| Agents | `~/.config/opencode/agents/*.md` | `~/.config/kilo/agents/*.md` | ❌ Cline has no custom agents: the instructions tell it to read the role file and work in that role |
| Hooks | ❌ | ❌ | ❌ |

- **No hooks in these three:** they take hooks only as JS/TS plugins written against their own SDK, so the kit's rules (commits · secrets · comments) are **instructions there, not enforcement**. The git pre-commit secret scan still runs because it lives in git.
- **`kilo.jsonc` with comments** is left untouched; the script prints the entry to add to `instructions` by hand.
- **A model per tier** (for example GLM): `"providers": {"opencode": {"tiers": {"strong": "<provider>/<model>"}}}` in the profile, same shape for `kilo`. Without it agents use the session's model.
- **Not tried live:** formats come from the official docs (read 2026-11-14) and the install is tested in a throwaway home, not inside the tools themselves.

### Gemini CLI · Cursor · others

| Tool | Instructions | Hooks |
|---|---|---|
| Gemini CLI | `cp ~/sabry-claude-kit/CLAUDE.md ~/.gemini/GEMINI.md` | `~/.gemini/settings.json` through `adapt.py gemini` |
| Cursor | copy `rules/` to `.cursor/rules/` | `~/.cursor/hooks.json` through `adapt.py cursor` |
| Windsurf · Copilot · others | copy `CLAUDE.md` into the tool's instruction file | secret scan works through the git pre-commit hook |

Copy-ready config per tool and a what-runs-where table: [hooks/README.md › other tools](hooks/README.md#8-أدوات-تانية-codex--gemini-cli--cursor).

---

## Updating

```text
/plugin update sabry-kit@sabry-kit
```

With symlinks, or when developing the kit:

```bash
cd ~/sabry-claude-kit && git pull
```

> ⚠️ **2026-11 update:** the repository history was rewritten to remove personal data. A clone made before that needs `git fetch origin && git reset --hard origin/main` (this discards unpushed local changes) or a fresh clone.
> If your kit folder is `~/.claude` itself: copy `.claude.json` somewhere else **before** the reset and put it back after. It was removed from the repo because it is Claude Code's per-machine state, and it is now in `.gitignore`, so it won't be touched again.

A new machine follows the same quick start. The profile is set once per machine, or copy `~/.agents/profile.json` and `profile.md`.

---

## Customizing

- **Your settings:** run `/sabry-kit:kit-setup` at any time. Don't edit kit files to change a personal preference.
- **New agent:** a file under `agents/` plus a role file under `Roles/` (steps in [Roles/README.md](Roles/README.md#adding-a-new-role)).
- **New skill:** a folder under `skills/` with a `SKILL.md`, named so it doesn't clash with a built-in command.
- **New hook:** [hooks/README.md › adding a hook](hooks/README.md#9-إضافة-hook-جديد).
- **Technical decision:** an ADR in the project's `Plan/ADR/` (a decision about the kit itself goes in this repo's `Plan/ADR/`); one that holds across projects goes to Shared Memory, `/owner/decisions.md`. Lessons go to `Patterns/` or `Anti-patterns/`.
- **Measure any kit change:** [`evals/`](evals/README.md) runs real tasks with and without the kit and compares success, tokens and cost.
- **After any change, verify:**

```bash
python3 hooks/verify-hooks.py
```

---

## Security and privacy

- **Secrets:** never in the repo or in `.agents/`. `scan-secrets` blocks the commit; use `allow-secret` for an exception and `git commit --no-verify` for a deliberate bypass.
- **Personal data:** lives in `~/.agents/` outside the kit. Don't put it in `PersonalContext.md` (a template) or anywhere in the repo.
- **`settings.json`:** read it before applying it; it grants permissions and changes defaults.
- **`kit-doctor`:** changes nothing without your consent. Every change is backed up in `~/.agents/doctor/runs/` and undone with `doctor.py undo`.

Issues and pull requests are welcome.

## License

[MIT](LICENSE) © 2026 Khaymah
