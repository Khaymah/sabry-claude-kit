# Follow-ups for the review phase (found by writers, existing files not yet edited)

## Bugs in existing files
- `mobile/offline-sync.md`: pull cursor uses `ChangeSeq` alone with `TxId < xmin`; a late-committing older transaction can be skipped forever (reproduced on PG16). Fix: `(TxId, ChangeSeq)` cursor as in `backend/api/delta-sync-endpoints.md`.
- `backend/api/versioning.md`: `Deprecation: true` is the pre-RFC form; RFC 9745 uses `@<unix seconds>`. Align with `api-deprecation-sunset.md`.
- `backend/data/i18n-content.md`: `ResolveLocale` ignores q-values in `Accept-Language`. Align with `locale-content-negotiation.md`.
- `Stacks/GraphQL.md`: DataLoader example has no tenant filter.
- `domains/crm/contacts-dedup.md` returns `422 INVALID_MERGE` for self-merge; `record-merge-dedup.md` returns `400 VALIDATION_FAILED`. Unify.
- `security/INDEX.md` formula-injection row should point to `security/csv-formula-injection.md`.

## Designs to unify
- Auth: new fields on `RefreshTokens` (`AuthTime`, `Amr`, `ActiveTenantId`), claims `Sid`/`Tid`, `SubjectUserId` on security events, event `Auth.ContactChanged`: add to `backend/auth/sessions.md` and `security/security-events.md`.
- `SlaClocks` (`workflows/sla-timers.md`) vs `real-estate/maintenance-requests.md` column layout.
- Event names: `<Module>.<PastTenseFact>` (`architecture/domain-events-catalog.md`) vs mixed topic names in older files.
- New error codes to register in `error-format.md`: `STREAM_CONFLICT`, `STREAM_NOT_FOUND`, `EXTENSION_ALREADY_INSTALLED`, `TENANT_MIGRATING`, `FIELD_OWNED_EXTERNALLY`.
- `architecture/monorepo-structure.md` uses lowercase `apps/` `packages/` (Bun `--filter` failed with PascalCase once): confirm and state the exception.
- Inbox reuses `ProcessedWebhooks` with added columns; `Leases` table shared by locks and leader.

## Claims to verify against real versions
- PostgreSQL: `DETACH PARTITION CONCURRENTLY` with a DEFAULT partition; PG18 `VIRTUAL` generated columns default; PG17 failover slots.
- postgres.js: listener after reconnect; `COPY ... .writable()` inside a transaction.
- `re2` under Bun; fast-xml-parser v4 option names; Turnstile siteverify fields; Zod 4 `abort`; Hono `app.routes`; `hono/bun` vs `@hono/bun`.
- pg-boss `offWork` and concurrency; csv-parse `info.error`; ClamAV socket path; GS1 prefixes (Egypt 622).
- Metabase/Superset embedding tokens; Debezium settings; mustache.js parse tokens.
- `@simplewebauthn/server` v11, `openid-client` v6, `@node-saml/node-saml` v5; GeoLite2 licence.

## TRAPS.md candidates
- Postgres rejects a parameterised expression repeated in `SELECT` and `GROUP BY` (use a subquery).
- (test) Cairo DST dates in `clock-time-tests.md` (2026-04-24 23 h, 2026-10-29 25 h): confirm with `zdump`. `/ready` returning the release SHA is not defined in `health-checks.md`. Drizzle migrator single transaction vs `CREATE INDEX CONCURRENTLY`: state the answer in `migrations.md`.
- (sec2) Law 151/2020 deadlines and sensitive-data list in `security/privacy-law-egypt.md`, `breach-response-runbook.md`: dated rows, counsel to confirm. Gmail/Yahoo bulk-sender thresholds. Microsoft `xms_edov`, Apple `email_verified` as string in `oauth-flow-attacks.md`.
- (devops1) Drizzle migrator: one transaction for all pending migrations; an older-timestamp migration is silently skipped (re-check on Drizzle v1). Vector config, needrestart `override_rc`, PgBouncer userlist script written from memory: test on staging. `os-patching.md` holds Postgres/PgBouncer packages out of unattended-upgrades; `postgres-ops.md` says minor updates come through them: unify.
- (fe2) Tenant switch across tabs: one cookie, backend file assumes a token per tab: needs a server-side decision (`multi-org-membership-switching.md`). "Select all matching" exclusions: `bulk-operations.md` has none, `tables-large-data.md` mentions them. `Stacks/NextJS.md` theme in `localStorage` with self-referencing `@theme` variable vs cookie in `theming-dark-mode.md`. Unverified: dnd-kit, react-map-gl/maplibre, tailwind-merge v3, Tailwind v4 `--color-*: initial`, TanStack Query v5 mutation `scope`.
- (fe1) Verify: Next.js middleware runtime (Edge before 15.5, Node for Next 16 `proxy.ts`); TipTap 3 package layout; CVE-2024-4367 fixed in pdfjs-dist 4.2.67.
- (perf1) Verify: `transaction_timeout` (PG17) ends the whole session; advisory locks on a hot standby; `show_trgm` with Arabic under `LC_CTYPE=C`. pg-boss names checked against 12.40.1 types only.
- (perf2) Verify Next.js option names for React Compiler and `next/font`; PCI DSS v4 rules on payment-page scripts; Ramadan quiet hours default (owner). Bun `pipeline()` into a file stream hung in a test (Bun 1.4.4): candidate for TRAPS.md. `mobile-app-performance.md` should link mob1's list and image files.
- (devops2) `postgres-pitr.md` gives pgBackRest read+delete on its bucket (exception to the write-only bucket rule of `backups-restore.md`): confirm and state in both. `backups-restore.md` uses a crontab line while `cron-systemd-timers.md` forbids crontabs. `/health` runs `SELECT 1` in `deploy-zero-downtime.md` but `health-checks.md` says it touches nothing. Verify: pgBackRest `--archive-mode=off`, healthchecks.io ping paths, Next.js shutdown and ISR cache.
- **HIGH (obsrel): Drizzle 0.45 `DrizzleQueryError` message contains the SQL and every bound parameter (emails, phones, hashes).** `quality/observability/logging.md` and `quality/reliability/error-handling.md` log the error object as is: change them to log code, constraint and table only (as `maintainability/error-messages.md`), and add a TRAPS.md row.
- (obsrel) typescript-eslint 8.74 throws on TypeScript 7: `typescript-strictness.md` keeps `typescript@6` for the linter; re-check. `/health` DB touch: `monitoring-logs.md` vs `health-checks.md`. Queue age targets differ between `queue-monitoring.md` and `queue-throughput.md`. `Provider` column on `PaymentAttempts` assumed by `business-metrics-monitoring.md`, not in `gateway-checkout.md`.
- **HIGH (fe3): `@sentry/nextjs` 11 replaced `sendDefaultPii` with `dataCollection` (defaults collect user info, cookies, headers, bodies, query params).** `quality/observability/error-tracking.md` still uses `sendDefaultPii`: update it to turn each off explicitly.
- (fe3) Zod 4 built-in Arabic messages are machine text: any file relying on the `ar` locale should point to `frontend/validation-messages-arabic.md`. Backend fields named as defaults with no backend definition: `BeforeSeq` (chat history), `UpTo` (mark all read), cart price-at-add flag, import statuses `Applied`/`Failed`. `analytics-tracking-client.md` should link `cookie-consent-ui.md` once it exists.
- (pract) Owner to confirm defaults in `maintenance-contracts-sla.md`, `solo-on-call.md`, `estimation.md` (coverage hours, response times, out-of-hours premium, 60-day warranty). `license-checker` flags and the profiling SQL in `legacy-data-migration.md` not run.
- (ai1) Reviewer loads the `claude-api` reference and confirms: citations block shapes, beta names for compaction / context editing, audio input support, tool-name charset (API also accepts `-`).
- (mob2) Verify: HMS Push Kit result codes, Play Integrity digest format and quota, Maestro Arabic typing on Android, Hermes `ar-EG-u-nu-latn` and `Intl.PluralRules` on a release build. Size budgets (30 MB Android, 60 MB iOS, 2 MB OTA) are writer defaults. Flutter example not compiled.
- (hr) Labour Law 14/2025 replacing 12/2003: every value is a dated `LabourRules` row for the lawyer; existing HR files that cite Law 12/2003 need the same treatment. New tables `CompensationItems`/`CompensationChanges`, `LabourRules`; new `PayrollAdjustments` columns `SourceType`, `SourceId`, `SourcePeriod` not in `payroll-runs.md` (which uses `Amount`): unify in `payroll-runs.md`. HR examples not compiled.
- (ai2) `ai/llm-calls.md` adapter returns `LLM_UNAVAILABLE` for 400s too: split a never-retried code (`LLM_REQUEST_REJECTED`) so `provider-fallback.md` works. Verify: MCP Streamable HTTP transport on Bun/Hono; batch limits; WhatsApp text limit. Owner defaults in `egyptian-dialect.md` (00:00–04:00 "بكرة" window, day-part hours, explicit-yes words).
- (integ1) Unconfirmed, hedged in the files: Aramex ClientInfo field names, DHL tracking auth header, Bosta lookup by businessReference, PayTabs IPN retries, Shopify throttle error code, Paymob regional hosts, Zapier 410 behaviour, Odoo RPC removal version, Teams connector retirement. Egyptian SMS provider APIs not publicly checkable: `sms-providers-egypt.md` names no endpoint.
- (integ2) Unconfirmed, hedged: TikTok `Access-Token` header and `CompletePayment` event; ZKTeco push paths and "OK" reply; talabat details (from Delivery Hero POS docs); noon and Jumia APIs (no endpoints named); 180-day chargeback window in `provider-switching.md`. `Connections` table is defined in `integrations/per-tenant-connections-credentials.md`: every other file with per-tenant credentials should link it.
- (fe4) `frontend/file-previewers.md` tells readers to pass `isEvalSupported`, removed in pdfjs-dist 6.x: say it only exists in 4.x/5.x. `frontend/forms.md` reads `ApiError.Fields` but `error-format.md` names it `Details`: align. No backend playbook defines an idle session timeout: `session-expiry-ui.md` sets a default contract (`GET /api/session`, keep-alive, `X-Background: 1`); add it to `backend/auth/sessions.md`. Lawyer: e-signature Law 15/2004, `Sec-GPC` handling. Next.js `next.config` `env` keys are all inlined into the browser bundle: TRAPS.md candidate.
