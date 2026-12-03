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

## Files

| Situation | File | Status |
|---|---|---|
| User uploads: images, documents, avatars | `files/uploads.md` | ✅ |
| CSV / Excel import and export | `files/import-export.md` | ✅ |
| Serving private files and download links: short-lived URLs, tenant paths, links in emails | `files/signed-urls-storage.md` | ✅ |
| Same import file uploaded twice, import crashed halfway, keep the valid rows or none, revert | `files/idempotent-imports.md` | ✅ |
| Invoices or reports as PDF with Arabic RTL text, fonts, generated in the background | `files/pdf-generation.md` | ✅ |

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
