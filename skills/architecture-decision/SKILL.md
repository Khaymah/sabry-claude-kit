---
name: architecture-decision
description: Load-bearing technical decisions - choosing a stack or framework, a schema or data model, an API contract, an integration, auth/authz design, a pricing model, build vs buy. Applies the kit's Quality-Gate and records an ADR. Use before answering any "X or Y?" between technologies, even a one-line one ("Postgres ولا MongoDB؟", "نستخدم X ولا Y", "أنهي أحسن لـ"), and when the owner asks "which should we use", "design the architecture", "هنستخدم إيه", "قرار معماري", "قرار نهائي", or when a change is hard to reverse.
---

# Architecture decision

Reply in the owner's language (profile; default Egyptian Arabic). The kit folder is two levels above this skill's base directory.

1. Read `<kit>/Quality-Gate.md` (the eight axes) in depth.
2. Address the 2–4 axes that are actually load-bearing; drop each of the others with a one-line reason.
3. On conflict, state the trade-off explicitly ("we give up X for Y because …").
4. **Public surface:** for a new project, a frontend stack choice or a rendering choice, ask whether any page must rank in search or preview when shared. Yes → server rendering (Next.js SSG/SSR), never a client-only SPA for those pages, and write `seo: required` in the project CLAUDE.md. No → `seo: none`.
5. Recommend one option. Then record an ADR (format and numbering in `<kit>/Decisions/README.md`) and tell the owner in one line where it is:
   - **A decision about one project** → that project's repository: `Plan/ADR/NNNN-<slug>.md`, plus its line (number, title, status) in `Plan/ADR/INDEX.md`, so it is handed over with the repository. The kit's own repository is a project like any other.
   - **A decision that holds across projects** (the default stack, a shared package, a contract every new project follows) → the owner's Shared Memory, `/owner/decisions.md`: `memory_read` it, add one `## ADR-NNNN: <title>` section numbered after the last one there, and `memory_write` it back with `if_version`. No `Shared_Memory` connector → `<kit>/Decisions/Global/NNNN-<slug>.md`.

**Not ADR-worthy:** code style, where helper functions live, anything easily reversible.
**Warning:** forcing all eight axes onto a trivial decision is over-engineering. The goal is awareness, not ritual.
