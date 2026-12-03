# Brief v4: write new sabry-kit playbooks (expansion wave)

Read `/home/user/sabry-claude-kit/.agents/scratch/playbook-brief-v31.md` first: every rule in it applies in full (worktree, forbidden paths, read-first list, size, edge rows, precedence wording, security and performance bar, lessons). This file adds what changed since.

## Your assignment
Your group line in `/home/user/sabry-claude-kit/.agents/scratch/v4-groups.txt` is `group | folder(s) | topics`. Each topic is a file slug (`folder/slug.md` under `Playbooks/`); text in parentheses is a scope hint, not part of the name. Write every topic unless an existing playbook already covers it (then skip it and say so). Create only your own files; never edit an existing file, an INDEX or routes.json. Other writers are creating files in other folders at the same time: ignore files that are not yours.
A topic that is not software behaviour (process, checklist, runbook) still follows the template: the Decision is the rule of thumb, and edge rows are the situations where people get it wrong.
Domain files (insurance, manufacturing, hotels, ...) must encode the real business rules a senior practitioner knows (how the money, stock, dates and approvals actually behave), not a generic CRUD description. If you are not sure of a legal or regulatory fact, write it as "confirm with the owner's accountant/lawyer" and keep the value in a dated table row.

## Cross-kit decisions (use these exact names; never invent a parallel design)
- Outbox: columns `TenantId`, `AggregateId`, `Topic`, nullable `DedupeKey` (unique on `(TenantId, DedupeKey) WHERE DedupeKey IS NOT NULL`); enqueue with `Enqueue` / `EnqueueMany(Tx, TenantId, Jobs)` from `backend/reliability/background-jobs.md`; schema in `architecture/events-side-effects.md`. Provider/network calls never run inside a DB transaction: write the Outbox row in the transaction, call after commit.
- Errors (`backend/api/error-format.md`): `400 VALIDATION_FAILED` with `Details` (too-long fields too); `413` only for a raw body over the limit; `409` for state conflicts; `503 OVERLOADED` with `Retry-After`; another tenant's id is `404`.
- Numbering: `DocumentCounters` / `NextNumber` (`backend/data/ids-and-numbers.md`), taken last in the transaction.
- Money: integer minor units (`backend/data/money.md`). Time: UTC in the DB, tenant zone via `DayBounds` (`backend/data/time-zones.md`), date ranges at most 366 days.
- Arabic text: one fold function `NameKeyV2` (`domains/egypt/arabic-text-search.md`); phones via `NormalizePhone` (`domains/egypt/phone-numbers.md`).
- Realtime: `backend/api/realtime-sse.md` is the only design (`{ Type, EntityId, Version }` events).
- Webhooks in: `ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)` (`security/incoming-webhook-verification.md`).
- RLS: `(SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid)`.
- Hono route label: `routePath(c, -1)` from `hono/route`.
- Hosting default: VPS + Nginx + systemd, no Docker unless the client asks. Runtime config in a `SystemSettings` table.
- Links must point to files that exist now (check with `ls`), never to planned files.

## Report
Write `/home/user/sabry-claude-kit/.agents/scratch/v4-reports/<group>.json`:
`{"files":[{"path":"<relative to Playbooks>","lines":N,"keywords":[8-14 keywords per the v3.1 brief rule],"situation":"<INDEX row text in requester words>"}],"skipped":[{"topic":"...","why":"..."}],"unsure":["..."]}`
Then reply in at most 6 lines: files written, skipped, anything unsure. Do not paste the JSON in the reply.
