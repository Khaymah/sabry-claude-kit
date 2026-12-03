# Backend playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. `planned` = not written yet: work without it and say so.

Read first for any schema or query work: `Stacks/Database.md`. Default stack conventions: `Stacks/Bun-Hono.md`.

## API

| Situation | File | Status |
|---|---|---|
| New endpoint, URL and status-code choices | `api/rest-design.md` | ✅ |
| List endpoint, "load more", infinite scroll | `api/pagination.md` | ✅ |
| Error shape, validation errors, error codes | `api/error-format.md` | ✅ |
| Breaking change to a public or mobile API | `api/versioning.md` | ✅ |
| Writing request schemas: `IsActive=false` returns active rows, a bad id gives a 500, huge arrays or strings, bigint ids changing | `api/request-validation.md` | ✅ |
| An endpoint that takes minutes: return 202, show progress, cancel, download the result later | `api/long-running-operations.md` | ✅ |
| Mobile app re-downloads unchanged records; an API client overwrote someone's change; ETag, 304, If-Match | `api/conditional-requests.md` | ✅ |
| Edit endpoint that changes some fields: clearing a field, PATCH resetting defaults, null vs absent | `api/partial-updates.md` | ✅ |
| Download endpoint that streams a CSV or PDF, Arabic file names, memory spikes, half-downloaded files | `api/file-downloads.md` | ✅ |
| List filters and sortable columns, date ranges, sort injection, sorting by a hidden field | `api/filters-sorting.md` | ✅ |
| The screen should update by itself: SSE or WebSockets, reconnects, several servers | `api/realtime-sse.md` | ✅ |
| Response with related data (customer, lines), `?Include=`, N+1 queries, huge nested responses | `api/related-resources.md` | ✅ |
| Retire an old endpoint or /v1: Deprecation and Sunset headers, who still calls it, notifying partners, 410 after the date | `api/api-deprecation-sunset.md` | ✅ |
| Pickers and dropdowns: the dropdown loads 20,000 customers, saved records show ids, deleted items offered, assign-to shows other branches | `api/autocomplete-lookups.md` | ✅ |
| An integration pushes hundreds of products or customers per call: per-item results, duplicates after a retry, should we build a generic /batch | `api/batch-endpoints.md` | ✅ |
| One endpoint per screen: the home screen makes 12 requests, one slow or failing widget, caching per part, mobile versions | `api/bff-aggregation.md` | ✅ |
| An ERP, app or warehouse pulls "what changed since last sync": missed rows with UpdatedAt, deleted records still in the partner system, cursor expiry | `api/delta-sync-endpoints.md` | ✅ |
| Add, rename or remove a status or enum value on a live system: old apps, Postgres enum vs text, CHECK changes, partial indexes | `api/enum-status-evolution.md` | ✅ |
| Let clients pick fields with ?Fields=: mobile needs 4 of 60 fields, cached narrow responses, a hidden field requested | `api/field-selection-expand.md` | ✅ |
| GraphQL API: nested queries that take the server down, resolvers with N+1, introspection open in production, a field visible to the wrong role | `api/graphql-api.md` | ✅ |
| API answers in Arabic or English: Accept-Language, cached Arabic served to English users, emails in the recipient's language, Arabic digits on the wire | `api/locale-content-negotiation.md` | ✅ |
| Publish API docs to the mobile team or partners: Swagger open in production, admin routes in the docs, real data in examples, Try it hitting production | `api/openapi-docs.md` | ✅ |
| Open the API to partners next to the app's own API: separate router, keys vs sessions, explicit public responses, admin routes | `api/public-vs-internal-api.md` | ✅ |
| Endpoints that do something: approve, cancel, void, send; PATCH Status or POST /approve, double clicks, preview totals before saving | `api/rpc-style-actions.md` | ✅ |
| One search box for customers, orders, invoices and products: order number jumps to the order, per-type permissions, one slow type | `api/search-endpoints.md` | ✅ |
| A partner or bank must sign requests: HMAC canonical string, replayed requests, clock skew, signature fails from their server | `api/signed-requests-hmac-clients.md` | ✅ |
| WebSockets for collaboration, live cursors or device control: auth on upgrade, Origin checks, message validation, many instances, slow clients | `api/websockets.md` | ✅ |

## Auth

| Situation | File | Status |
|---|---|---|
| Sign-in, sign-out, sessions, refresh tokens | `auth/sessions.md` | ✅ |
| Forgot password, reset link, magic link, email verification token | `auth/password-reset.md` | ✅ |
| Roles, permissions, "only the owner can edit" | `auth/rbac.md` | ✅ |
| Sign in with Google / Apple | `auth/oauth.md` | ✅ |
| API keys for customers or integrations | `auth/api-keys.md` | ✅ |
| OTP by SMS or email, 2FA | `auth/otp.md` | ✅ |
| Invite a teammate by email or link, revoke or resend an invite, seat limits | `auth/invitations.md` | ✅ |
| A user should see only their own branch, store or department inside one company | `auth/scoped-access.md` | ✅ |
| Support needs to "login as" a customer to see their problem | `auth/impersonation.md` | ✅ |
| Rules roles can't express: cashier refunds up to 500, only own department or patients, no edits after posting | `auth/abac-policies.md` | ✅ |
| "Delete my account" button in the app, store requirement, user owns a workspace or has a balance, restore within grace | `auth/account-deletion.md` | ✅ |
| User lost the phone with the authenticator or lost access to the email; support asked to turn off 2FA | `auth/account-recovery.md` | ✅ |
| Let an assistant or deputy act on my behalf until a date, with only some of my permissions | `auth/delegated-access.md` | ✅ |
| User changes the sign-in email or phone: verify the new one, notify the old, address already taken | `auth/email-phone-change.md` | ✅ |
| "Recent sign-ins" page in settings with device and city, failed attempts, "this wasn't me" button | `auth/login-history.md` | ✅ |
| Sign in by an emailed link, link opened on another device, mail scanners using up the link | `auth/magic-links.md` | ✅ |
| One user in several companies: switch workspace, different role per company, removed from one company | `auth/multi-org-membership-switching.md` | ✅ |
| Sign in with a passkey, fingerprint or Face ID on the website, security keys, passwordless | `auth/passkeys-webauthn.md` | ✅ |
| A non-human user for an ERP sync or bot; the integration broke when the employee who set it up left | `auth/service-accounts.md` | ✅ |
| Client wants staff to sign in with Microsoft, Okta or Google Workspace: SAML or OIDC per company, force SSO, JIT users | `auth/sso-saml-oidc.md` | ✅ |
| Ask for the password or 2FA again before changing email, payout details, API keys or deleting the account | `auth/step-up-auth.md` | ✅ |
| "Remember this device for 30 days" on 2FA, new-device sign-in emails, list and forget remembered devices | `auth/trusted-devices.md` | ✅ |
| Turn on 2FA with Google Authenticator, QR setup, recovery codes, codes always wrong, force 2FA for admins | `auth/two-factor-totp.md` | ✅ |

## Data

| Situation | File | Status |
|---|---|---|
| Prices, balances, invoices, discounts, currency | `data/money.md` | ✅ |
| Schema change on a live database | `data/migrations.md` | ✅ |
| Delete, archive, restore, "trash" | `data/soft-delete.md` | ✅ |
| Reports per day are off, "today" is wrong, dates shift, storing and comparing times and zones | `data/time-zones.md` | ✅ |
| Add a search box, Arabic search misses results, search is slow, "do we need Elasticsearch" | `data/search.md` | ✅ |
| User asks to delete their data, how long to keep records, purge old data | `data/data-retention.md` | ✅ |
| Seed the database, demo data, default data for each new client on signup | `data/seeding.md` | ✅ |
| Several companies or stores in one app (SaaS) | `data/multi-tenancy.md` | ✅ |
| Stock, seats, coupons, anything two users can grab at once | `data/concurrency.md` | ✅ |
| Who changed what, history, audit log | `data/audit-log.md` | ✅ |
| One request changes many rows: order or invoice lines, stocktake, bulk edits | `data/batch-edits.md` | ✅ |
| Product or category names in Arabic and English, fallback, search and sort per language | `data/i18n-content.md` | ✅ |
| Category trees or org charts: move a subtree, prevent loops, depth limits | `data/hierarchies-trees.md` | ✅ |
| Choosing ids, order numbers like ORD-2026-000123, short codes, public tracking links, offline client ids | `data/ids-and-numbers.md` | ✅ |
| No duplicates allowed: unique email or phone per tenant, case or space twins, soft-deleted rows blocking reuse | `data/unique-business-keys.md` | ✅ |
| Storing JSON: custom fields, product attributes, settings, slow JSON filters, old JSON shapes breaking | `data/jsonb-columns.md` | ✅ |
| Only one of these may run at a time and there is no row to lock: per-tenant recompute, sync, cap check, leader among servers | `data/advisory-locks.md` | ✅ |
| Old closed records slow the app: move them to an archive but keep them readable, archived search, restore, export to files | `data/archiving-cold-data.md` | ✅ |
| Files attached to orders, tickets or contracts: required documents, limits, replace, who may download | `data/attachments-model.md` | ✅ |
| Load or sync tens of thousands to millions of rows: COPY or INSERT, upsert errors, rewriting unchanged rows | `data/bulk-upsert-copy.md` | ✅ |
| Bad data got in through a script or old endpoint; enforce rules with CHECK constraints and map violations to clean errors | `data/check-constraints-validation.md` | ✅ |
| Each client adds its own fields (text, number, date, dropdown): rename, required fields, retired options, filter and export | `data/custom-fields.md` | ✅ |
| Fill a new column or fix wrong data in production: dry run, batches, resume after a crash, no emails sent, undo the fix | `data/data-backfills.md` | ✅ |
| Give developers or staging a copy of production data without real personal data, secrets or outbound destinations | `data/data-masking-nonprod.md` | ✅ |
| Counts or totals stored on the parent (orders count, open tickets): keep them right on deletes, moves and imports, fix drift | `data/denormalised-counters.md` | ✅ |
| A price, salary or rate that changes on a date: schedule it ahead, value as of a date, no overlapping periods, retroactive changes | `data/effective-dating.md` | ✅ |
| Search long text (articles, tickets with comments, notes): title first, phrase search, highlighted snippets, one box over several types | `data/full-text-search-postgres.md` | ✅ |
| A value computed from the same row (key, line total, JSON field): generated column, expression index or app-written column | `data/generated-columns.md` | ✅ |
| Draw or upload service areas and zones, point inside an area, overlapping zones, map screens with thousands of pins | `data/geo-postgis.md` | ✅ |
| Schema change on a table with millions of rows: the migration locked the site, int id near overflow, add FK or NOT NULL online | `data/large-table-migrations.md` | ✅ |
| Statuses and dropdown lists: enum or table, admins adding reasons without a deploy, Arabic and English labels, retiring a used value | `data/lookup-tables-enums.md` | ✅ |
| Drag-and-drop ordering of menu items, kanban cards or form questions; order jumps back; two users reordering; moving between lists | `data/manual-ordering-positions.md` | ✅ |
| Filters hide rows with NULL, report shows blank instead of 0, new column default marked old rows wrong, should this column allow NULL | `data/null-defaults-semantics.md` | ✅ |
| Employee leaves and their records move to someone else; transfer a record or the account owner role safely | `data/ownership-transfer.md` | ✅ |
| A huge events, logs or movements table: partition by month, drop old months fast, inserts failing on missing partitions | `data/partitioning-time-series.md` | ✅ |
| Comments, attachments or notes that belong to orders, customers or tickets: one table or many, foreign keys, access checks, mixed feeds | `data/polymorphic-associations.md` | ✅ |
| Rows that are the work (sync to ERP, e-invoice queue) split between workers without double processing or stuck rows | `data/queue-tables-skip-locked.md` | ✅ |
| I saved it and the screen still shows the old value; new record missing from the list; job finds no row | `data/read-your-writes.md` | ✅ |
| The same product, supplier or account exists twice: merge them, move orders and links, unique conflicts, undo, old ids and integrations | `data/record-merge-dedup.md` | ✅ |
| Balance or stock as of a past date, slow as-of queries, backdated entries, old invoices changing after master data edits | `data/snapshots-point-in-time.md` | ✅ |
| Building the SystemSettings machinery: changes not reaching all servers, secrets in the admin API, restoring a value | `data/system-settings-table.md` | ✅ |
| Tags or colored labels on customers, orders or tickets: filter by any or all tags, rename or merge tags, duplicate tag names | `data/tags-labels.md` | ✅ |
| Buy in cartons, sell in pieces or by weight; price per kilo; quantities without float errors; factor changes | `data/units-of-measure.md` | ✅ |
| Keep versions of a contract, quote, menu or policy: view or restore an old version, compare, invoices pointing at the version they used | `data/versioned-records-history.md` | ✅ |
| Due in N working days, Friday/Saturday off, Egyptian official and lunar holidays, holidays moved by decree | `data/working-days-holidays-calendar.md` | ✅ |

## Reliability

| Situation | File | Status |
|---|---|---|
| Payments, webhooks, any write the client or a provider may retry | `reliability/idempotency.md` | ✅ |
| Emails, reports, imports, anything slow or scheduled | `reliability/background-jobs.md` | ✅ |
| Calling a third-party API | `reliability/outbound-calls.md` | ✅ |
| Abuse limits, brute force, quotas | `reliability/rate-limit.md` | ✅ |
| Caching reads, Redis, invalidation | `reliability/caching.md` | ✅ |
| We send webhooks to customers' systems: signing, retries, a customer endpoint that keeps failing | `reliability/webhooks-outgoing.md` | ✅ |
| Warn the tenant at 80% of their plan, allow a little burst, storage quota during uploads | `reliability/quotas-soft-limits.md` | ✅ |
| Jobs that keep failing: dead letters, poison messages, replay after a fix | `reliability/retries-dead-letters.md` | ✅ |
| One action calls several outside systems (stock, payment, courier) and must undo the earlier steps when a later one fails | `reliability/sagas-compensation.md` | ✅ |
| Servers or phones disagree on the time: links expiring early, tokens not yet valid, back-dated check-ins, negative durations | `reliability/clock-skew.md` | ✅ |
| Only one sync per integration at a time, a lock left held after a crash, advisory locks through PgBouncer, a paused process still thinking it holds the lock | `reliability/distributed-locks.md` | ✅ |
| Consuming provider or broker events: an order marked paid twice, stock moved twice, refund arriving before payment, crash before acknowledging | `reliability/inbox-exactly-once-consumers.md` | ✅ |
| OTP or reset emails stuck behind a campaign or import; making some jobs urgent without starving the rest | `reliability/job-priorities.md` | ✅ |
| Stop SMS, a payment gateway or a queue right now without a deploy during an incident, then resume without losing work | `reliability/kill-switches.md` | ✅ |
| A job that runs minutes or hours: restarted from zero after a deploy, applied twice, progress stuck, cancel midway | `reliability/long-jobs-progress-resume.md` | ✅ |
| Put the site in maintenance or read-only while upgrading the database or repairing data, without losing webhooks or SEO | `reliability/maintenance-mode.md` | ✅ |
| A loop or provider connection that must run on one server only, two pollers after a deploy, takeover when that server dies | `reliability/single-runner-leader.md` | ✅ |
| One client's big import or campaign makes every other client wait; a heavy tenant hogging the database or the queue | `reliability/tenant-fairness-noisy-neighbour.md` | ✅ |

## Files

| Situation | File | Status |
|---|---|---|
| User uploads: images, documents, avatars | `files/uploads.md` | ✅ |
| CSV / Excel import and export | `files/import-export.md` | ✅ |
| Serving private files and download links: short-lived URLs, tenant paths, links in emails | `files/signed-urls-storage.md` | ✅ |
| Same import file uploaded twice, import crashed halfway, keep the valid rows or none, revert | `files/idempotent-imports.md` | ✅ |
| Invoices or reports as PDF with Arabic RTL text, fonts, generated in the background | `files/pdf-generation.md` | ✅ |
| Print product labels with barcodes or put QR codes on tickets, invoices and delivery notes; scanners failing; safe QR content | `files/barcode-qr-generation.md` | ✅ |
| A CSV import that breaks on some files: commas or line breaks in cells, semicolons, broken Arabic encoding, header mismatches, mangled numbers | `files/csv-edge-cases.md` | ✅ |
| Contracts or files uploaded again and again: keep old versions, restore one, two people uploading at once, protect the signed version | `files/document-versions.md` | ✅ |
| Download a formatted Excel statement or report: amounts that sum, correct local dates, Arabic RTL sheets, leading zeros, sheet names | `files/excel-generation.md` | ✅ |
| Thumbnails and previews for images, PDFs and videos; a new size for old images; private previews; HEIC and transparent PNGs | `files/image-thumbnails.md` | ✅ |
| Users upload videos or voice notes: large uploads on mobile, playback on every device, server freezing while converting | `files/video-audio-uploads.md` | ✅ |
| Scanning uploaded documents for viruses before others can download them; ClamAV setup; scanner down; password-protected zips | `files/virus-scanning.md` | ✅ |

## Workflows

| Situation | File | Status |
|---|---|---|
| An action needs manager approval above an amount, several levels, an approver on leave delegates | `workflows/approvals.md` | ✅ |
| Statuses on tickets, requests or contracts: allowed transitions, history, auto-expiry | `workflows/state-machines.md` | ✅ |
| Select many rows and archive, delete or assign them; some fail; "select all 12,000" | `workflows/bulk-operations.md` | ✅ |
| Daily or monthly job at a Cairo time, missed while the server was down, ran twice, overlaps itself | `workflows/scheduled-jobs.md` | ✅ |
| Comments with @mentions, notifying mentioned users, edits, deleted users | `workflows/comments-mentions.md` | ✅ |
| Multi-step form saved as a draft, autosave, the same draft open in two tabs | `workflows/drafts-autosave.md` | ✅ |
| Notification settings screen: per type and channel, mandatory messages, unsubscribe link | `workflows/notification-preferences.md` | ✅ |
| A project or record activity feed ("Ahmed moved X to Done"), unread since last visit, hiding activity after access is removed | `workflows/activity-feed.md` | ✅ |
| Show an announcement or maintenance banner to all users, a tenant, a role or branch, with a time window, dismiss or must-acknowledge | `workflows/announcements-broadcasts.md` | ✅ |
| Tasks with checklist items or subtasks, progress like 3/7, required items blocking completion, checklist templates | `workflows/checklists-tasks.md` | ✅ |
| Tenant-edited contract, letter or certificate templates with merge fields; old documents must not change; amounts in words | `workflows/document-templates-merge.md` | ✅ |
| An applicant submits a long application, a reviewer comments on fields and returns it for changes, resubmission and approval of the right revision | `workflows/multi-step-submissions-review.md` | ✅ |
| A user on leave hands approvals, tickets or tasks to a delegate for a period; routing new work while away; ending on time | `workflows/out-of-office-delegation.md` | ✅ |
| Show who is editing and stop others from editing a record for a while; locks left by closed tabs; admin unlock; file check-out | `workflows/record-locking-checkout.md` | ✅ |
| Tasks that repeat on a schedule or N days after the last completion, month-end dates, no duplicates after downtime | `workflows/recurring-tasks.md` | ✅ |
| Remind the assignee before the due date and escalate to the lead or manager when nobody acts; reminders after closing or in bursts | `workflows/reminders-escalations.md` | ✅ |
| Save a list filter as a view, share it with the team, a default view, relative dates, counts on tabs, permission-safe sharing | `workflows/saved-filters-views.md` | ✅ |
| SLA due times in working hours: Friday and holidays skipped, pause while waiting on the customer, priority changes, breach marking | `workflows/sla-timers.md` | ✅ |
| Tags on tickets or leads without duplicates, filtering by tags, admin-defined rules that tag and assign automatically | `workflows/tagging-assignment-rules.md` | ✅ |
| Undo after delete, a Trash screen, restoring a record with exactly the children deleted with it, purge after N days | `workflows/trash-undo-restore.md` | ✅ |
| The user's settings screen: language, time zone, theme, default branch, tenant defaults, settings synced across devices | `workflows/user-preferences-settings.md` | ✅ |

## Reporting

| Situation | File | Status |
|---|---|---|
| A report or KPI shows a different number than another screen, or the total doesn't match the rows | `reporting/report-definitions.md` | ✅ |
| Send yesterday's sales report every morning; daily, weekly or monthly report emails | `reporting/scheduled-reports.md` | ✅ |
| Dashboard tiles are slow or stale; sales today and this month; "vs last week" | `reporting/dashboards-kpis.md` | ✅ |
| Export hundreds of thousands of rows to Excel or CSV; export timeouts; who can download | `reporting/large-exports.md` | ✅ |
| Retention by month, cohorts, churn, LTV, numbers changing after late orders | `reporting/cohorts-metrics.md` | ✅ |
| Branch managers see only their numbers; hide cost or salary; totals that reveal hidden values | `reporting/report-permissions.md` | ✅ |
| Move reports to a replica or warehouse; replica lag; sync for BI tools | `reporting/read-replicas-warehouse.md` | ✅ |
| How old is it: stock aging, open tickets by age, overdue items in 0–30/31–60/90+ buckets as of a date | `reporting/aging-buckets.md` | ✅ |
| Stream database changes to a warehouse or search index in near real time; replication slot filling the disk; missed deletes | `reporting/change-data-capture.md` | ✅ |
| The report says zero sales but we had sales; check reporting data (freshness, duplicates, reconciliation) before reports go out | `reporting/data-quality-checks.md` | ✅ |
| Click a number in a report or chart and see the rows behind it; the list doesn't add up to the number | `reporting/drill-down.md` | ✅ |
| Embed Metabase, Superset or Power BI dashboards for each client inside our app without leaking other tenants | `reporting/embedded-analytics.md` | ✅ |
| Pull data every night from a POS, ERP, Shopify or marketplace API into our reports; the sync duplicated or missed rows | `reporting/etl-pipelines.md` | ✅ |
| Track what users do (page views, clicks, add to cart) in our own events table; offline mobile events, duplicates, no personal data | `reporting/event-tracking.md` | ✅ |
| Reports by fiscal year, quarter or period; our year starts in July; 4-4-5 calendars; changing the fiscal year start | `reporting/fiscal-calendars.md` | ✅ |
| Where do users drop off: visit → cart → checkout → paid, step conversion and time to convert | `reporting/funnels.md` | ✅ |
| A list of our KPIs with definitions, units, owners and targets; on-track status for month-to-date against a monthly target | `reporting/kpi-catalog.md` | ✅ |
| Alert me when sales drop suddenly or no orders arrive; no false alarms on Fridays, Eid, or when a job is stuck | `reporting/metric-anomaly-alerts.md` | ✅ |
| Compare with last month or last year, month-to-date vs last month, growth % with zero or negative bases, Ramadan shifts | `reporting/period-comparisons.md` | ✅ |
| Users build their own pivot (rows, columns, values) with subtotals; subtotals not matching, huge pivots freezing the page | `reporting/pivot-tables.md` | ✅ |
| Freeze last month's report as published; the number in the sent PDF changed; corrections as revisions | `reporting/report-snapshots.md` | ✅ |
| Counts or readings over time: hourly, daily, monthly rollups, raw table too big, wrong averages, gaps in charts | `reporting/time-series-rollups.md` | ✅ |
