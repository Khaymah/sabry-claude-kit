# Technical blueprint — TBD (project name)

> Template for `Plan/Project/05-blueprint.md`. Closes gate G3. Sources: Roles/CTO.md, skills/architecture-decision/SKILL.md, Playbooks/architecture/contract-first.md, Playbooks/security/threat-modelling.md, Playbooks/devops/staging-environment.md.
> Write it in the owner's language, headings and labels too; ids, status words, `TBD`, `Open:` and `N/A:` stay as written. Replace every `TBD`. A part that does not apply says `N/A: <reason>` once, a table in one row. Keep the order of the headings.
> Delete this note when the document is written.

## Architecture overview

| Piece | Job | Talks to | How |
|---|---|---|---|
| TBD (web, API, database, worker) | TBD (what it does) | TBD (other pieces) | TBD (HTTP, SQL, queue) |

- Request path: TBD (from the user's click to the database and back)
- Not allowed: TBD (what must never talk to what)

## Data model

| Entity | Purpose | Relations | SCOPE lines |
|---|---|---|---|
| TBD (entity name) | TBD (what it holds) | TBD (links and cardinality) | TBD (ids from 01-scope.md) |

- Biggest table: TBD (which one and why)
- Expected growth: TBD (rows at launch and after one year)
- Plan for that growth: TBD (indexes, pagination, archiving)

## API contracts

- Where they live: TBD (repo path of the schemas)
- Consumers: TBD (web, mobile, third parties)
- Error format: TBD (response shape and where the codes are listed)
- Versioning: TBD (how a breaking change ships)

Rules: Playbooks/architecture/contract-first.md

## Authentication and authorization

- Sign-in method: TBD (password, OTP, provider)
- Sessions: TBD (how kept, lifetime, how revoked)
- Roles and permissions: TBD (where defined and where the server checks them)
- Data isolation: TBD (how one user or tenant is kept from another's records)

## Integrations

| Integration | Used for | If it is down or slow | If a call repeats |
|---|---|---|---|
| TBD (provider) | TBD (purpose) | TBD (timeout, retry, what the user sees) | TBD (how duplicates are stopped) |

## ADR index

| Decision | Choice | ADR link |
|---|---|---|
| Stack | TBD (what was chosen) | TBD (path under `Plan/ADR/`) |
| Database | TBD (what was chosen) | TBD (path under `Plan/ADR/`) |
| Auth | TBD (what was chosen) | TBD (path under `Plan/ADR/`) |
| Integrations | TBD (what was chosen) | TBD (path under `Plan/ADR/`) |

Rules: skills/architecture-decision/SKILL.md

## Threat model summary

- Required because: TBD (sign-in, money, personal data; or N/A with the reason)
- Full models: TBD (paths under Plan/Threats/)

| Threat | Impact | Decision | Mitigation and test |
|---|---|---|---|
| TBD (the attack) | TBD (high, medium or low) | TBD (fix, accept or transfer) | TBD (what stops it and the test name) |

Rules: Playbooks/security/threat-modelling.md

## Environments and deployment

- Environments: TBD (local, staging, production and where each runs; see 07-release.md)
- Deployment: TBD (what is built, how it reaches the VPS behind Nginx; see 07-release.md)
- Rollback: TBD (how to return to the last release; see 07-release.md)

Rules: Playbooks/devops/staging-environment.md
