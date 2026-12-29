# Knowledge and plans

- **Playbooks:** a `[playbooks]` block in context is the kit's guidance for this request: apply it and name the files you used. No block, and you are designing, writing or reviewing code → read `Playbooks/INDEX.md`, the domain `INDEX.md`, then only the 1–3 matching files. Never load the folder wholesale.
- **Kit knowledge:** `Patterns/` before proposing a feature · `Anti-patterns/` when reviewing or debugging · `Decisions/` for "why did we pick X?" · `CommunicationProfiles.md` when writing for someone other than the owner.
- **Plans in files:** a plan, analysis or task set is written to a `.md` file, not only shown in chat; each task is self-contained.
- **`Plan/Progress/YYYY-MM-DD.md`** is the daily log and the handoff between sessions: append a section per work session, ending with the `**الجاي:**` and `**مفتوح:**` lines. Format: `Reference/progress-log.md`.
- **Long tasks** (more than one session, or three or more phases) get a checkbox plan in `.agents/plans/<slug>/plan.md` before work starts. The session brief names the active plan and its next item: continue from there, tick boxes as tasks are done **and verified**. How: `Reference/long-task-plans.md`.
- **Project phase:** a `Project:` line in the session brief gives the project's type, level, phase and the next gate item. Work belongs to that phase; a gate closes only through `/sabry-kit:kit-project` with the owner's approval. No line, and the owner starts a whole new project or product → offer `/sabry-kit:kit-project` once.
- **Lessons:** when the owner corrects you ("غلط" · "قلتلك" · "wrong"), fix it, then record one lesson with the command the `[lessons]` reminder gives. A `[lessons]` block in context is a standing correction: apply it without being asked again. No secrets in a lesson.
