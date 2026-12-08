# Blog and CMS publishing

- **Situation:** articles, blog posts, news, help-center pages written in an admin panel: drafts, preview, publish now or at a date, unpublish, slugs in Arabic and English, "I edited the live article and half-written text went public", "the scheduled post didn't go out", "the old link is 404".
- **Skip when:** a headless CMS (Strapi, Sanity, Contentful) owns content and we only render it; product names and catalog translations (`backend/data/i18n-content.md`).
- **Decision:** each post has one editable draft and immutable published revisions: publishing copies the draft into `PostRevisions` and points `PublishedRevisionId` to it, the public site reads only that revision, scheduling stores a `PublishAt` instant plus the revision id approved at scheduling time and a minute job publishes it with a guarded update, and slugs are unique per `(TenantId, Language)` with every old slug kept in `SlugRedirects` for a single-hop `301`. Names, limits and codes are defaults when the project has none; the owner's rules and existing code win. Tenant filter, HTML sanitising, draft invisibility and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One language, publish now, a handful of editors |
| Standard | Drafts and revisions, scheduled publishing, Arabic and English slugs, preview links, redirects |
| Advanced | Editorial workflow with review, many tenants or sites, CDN purge, 100k+ posts |

## Rules

### Minimum — always, never cut

- Tables: `Posts (TenantId, Id, Language, Slug, Title, Status, AuthorId, Version, PublishedRevisionId null, PublishedAt, PublishAt null)` holding the draft, and insert-only `PostRevisions (TenantId, Id, PostId, Title, BodyHtml, CreatedBy, CreatedAt)`. Other content files read these names and add their own `Posts` columns: `TakenDownAt`, `ModifiedAt` (`blog-news-publishing.md`), `AccessLevel` (`paywall-content.md`), `TranslationGroupId`, `TranslationStatus`, `IsPrimaryLanguage`, `SourceRevisionId` (`translation-workflow.md`), `CommentsCount`, `CommentsMode` (`comment-threads.md`), `HiddenAt` (`ugc-moderation.md`).
- Public queries select only rows with a `PublishedRevisionId` and `Status = 'Published'`; drafts are never reachable by a public URL or API.
- Rich-text HTML is sanitised on save by the one sanitiser of `security/xss-user-content.md` (allowlist, no `script`, `on*` attributes or `javascript:` URLs; embeds only as a stored provider + video id rendered by our own template); render the sanitised copy.
- Slugs: Unicode NFC, Arabic diacritics and tatweel removed, every run of non-letters/digits becomes `-`, trimmed, at most 80 characters; an empty result falls back to `post-<first 8 of Id>`.
- Slug unique index `(TenantId, Language, Slug)`; a conflict appends `-2`, `-3` in a retry loop (at most 20 tries, then `-<first 8 of Id>`), never a check-then-insert.
- Admin routes load posts through the tenant filter; another tenant's post id → `404`.

### Standard — adds

- Draft saves carry `Version` (`backend/data/concurrency.md`); a stale tab gets `409 EDIT_CONFLICT` with the current draft.
- Publish: guarded transaction that inserts the revision, sets `PublishedRevisionId`, and sets `PublishedAt` only the first time (republishing keeps the original date unless the editor asks).
- Scheduling: the editor's local time is converted in the tenant zone (`Africa/Cairo` default, DST-aware) to a UTC instant; the snapshot revision is what goes live, and later draft edits need a new schedule.
- A minute job (`backend/workflows/scheduled-jobs.md`) publishes rows with `PublishAt <= now()` using `FOR UPDATE SKIP LOCKED`; overdue posts after downtime publish once on the next run with `PublishedAt = PublishAt`.
- Changing a published slug writes the old slug to `SlugRedirects(TenantId, Language, OldSlug, PostId)`, unique on the first three; the redirect target is built from the post's current slug, never a stored URL, so it can never point off-site (`security/open-redirect.md`); existing redirects to the old slug are repointed to the new one, so chains never exceed one hop; a new post taking an old slug deletes that redirect.
- Unpublish clears `PublishedRevisionId`; the public URL returns `404`, the sitemap and cache are refreshed (`frontend/seo-technical.md`).
- Preview links carry a signed token (post id, revision, expiry 1 hour) and send `noindex`.

### Advanced — adds

- Review workflow `Draft → InReview → Approved → Scheduled/Published` via `backend/workflows/state-machines.md`; only `Approved` can be scheduled.
- CDN purge by surrogate key per post after publish and unpublish, from the outbox.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic title "كيف تختار لابتوبك؟ دليل ٢٠٢٦" | Slug `كيف-تختار-لابتوبك-دليل-٢٠٢٦`; URL percent-encoded on the wire, matched after decoding to NFC |
| Title with diacritics "مُراجَعة" and one without | Both slug to `مراجعة`; the second gets `مراجعة-2` |
| Title made only of emoji | Slug `post-1a2b3c4d`; never an empty slug |
| Editor fixes a typo in a live post and saves the draft | The public page is unchanged until Publish; no half-written text goes live |
| Post scheduled for 2026-12-05 09:00 Cairo, then edited on 12-04 | The scheduled snapshot goes live at 09:00; the editor sees "draft differs from scheduled version" |
| Job server down from 08:55 to 09:20 | At 09:20 the job publishes it once; `PublishedAt` shows 09:00 |
| Slug changed A → B, later B → C | `/A` and `/B` both `301` straight to `/C`; no chain |
| Preview token reused after 1 hour, or for another post id | `404`; the token's post id and revision are checked, not just its signature |
| Body with `<img src=x onerror=alert(1)>` | `onerror` stripped on save; the image tag kept |
| Admin opens `/admin/posts/<other tenant's id>` | `404`; nothing about the post leaks |
| Data at 100×: 100k posts, category page sorted by date | Index `(TenantId, Language, Status, PublishedAt DESC, Id)`; keyset paging; lists select title, slug, excerpt only, never the body |
| Twice / parallel: editor clicks Publish while the scheduler publishes the same post | The editor's publish holds the row lock, so the scheduler skips it (`SKIP LOCKED`); manual publish sets `Status = 'Published'` and clears `ScheduledRevisionId`, so the next run finds nothing; one revision live, one after-publish job |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function Slugify(Title: string, Id: string) {
  const Slug = Title.normalize("NFC")
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "")
  return Slug || `post-${Id.slice(0, 8)}`
}

export async function PublishDueScheduled() {
  await Db.transaction(async (Tx) => {
    const Published = await Tx.execute<{ Id: string; TenantId: string; RevisionId: string }>(sql`
      UPDATE "Posts" P SET "Status" = 'Published', "PublishedRevisionId" = P."ScheduledRevisionId",
        "PublishedAt" = COALESCE(P."PublishedAt", P."PublishAt"), "ScheduledRevisionId" = NULL
      FROM (SELECT "Id" FROM "Posts" WHERE "Status" = 'Scheduled' AND "PublishAt" <= now()
            ORDER BY "PublishAt" LIMIT 200 FOR UPDATE SKIP LOCKED) D
      WHERE P."Id" = D."Id" AND P."Status" = 'Scheduled'
      RETURNING P."Id", P."TenantId", P."PublishedRevisionId" AS "RevisionId"`)
    const ByTenant = new Map<string, typeof Published[number][]>()
    for (const P of Published) ByTenant.set(P.TenantId, [...(ByTenant.get(P.TenantId) ?? []), P])
    for (const [TenantId, Rows] of ByTenant)
      await EnqueueMany(Tx, TenantId, Rows.map((P) => ({ Name: "Post.AfterPublish", Data: { PostId: P.Id, RevisionId: P.RevisionId } })))
  })
}
```

The scheduler is a system job over all tenants: one set-based `UPDATE` picks due rows by a partial index `(PublishAt) WHERE "Status" = 'Scheduled'`, and the outbox rows are written with one `EnqueueMany` per tenant in the batch (`backend/reliability/background-jobs.md`), never a statement per post. 200 posts per run keeps the transaction short; the next minute takes the rest. The job handler purges caches and rebuilds the sitemap.

Other stacks: Next.js ISR revalidation by tag after the outbox event; WordPress-style `post_status = 'future'` follows the same guard.

## Verify

- [ ] `[M]` Fetching a draft-only post by slug on the public API returns `404`.
- [ ] `[M]` `Slugify("مُراجَعة لابتوب؟")` equals `مراجعة-لابتوب`.
- [ ] `[S]` Stopping the job across a scheduled time, then starting it, publishes the post once.
- [ ] `[S]` Changing a slug twice leaves both old URLs as one-hop `301`s.
- [ ] `[A]` A post in `InReview` cannot be scheduled (`409 INVALID_TRANSITION`).

## Pitfalls

- **Editing the live row directly** → unfinished text goes public on every autosave → draft plus published revision.
- **`setTimeout` until `PublishAt`** → lost on restart → stored instant plus minute job.
- **Slug uniqueness checked with a `SELECT` first** → duplicates under parallel saves → unique index and retry.
- **Stripping all non-ASCII from slugs** → Arabic titles become `-` or empty → Unicode letters allowed.

## Related

`frontend/seo-technical.md` · `backend/data/i18n-content.md` · `backend/workflows/scheduled-jobs.md` · `backend/workflows/drafts-autosave.md` · `backend/data/time-zones.md` · `security/injection.md`
