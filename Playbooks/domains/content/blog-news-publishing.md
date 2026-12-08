# News site publishing

- **Situation:** a news site or magazine on top of the CMS: dated URLs (`/2026/12/05/slug`), "today's news" and day archives, breaking-news push, corrections and "updated at", live blogs during a match or an election, embargoed stories, most-read lists, Google News; "the article published at 00:30 shows yesterday's date", "we fixed a wrong number and nobody can tell", "the embargoed story leaked through the sitemap".
- **Skip when:** drafts, revisions, scheduling, slugs and redirects themselves: `domains/content/cms-publishing.md` (this file only adds what a newsroom needs on top, and reuses its tables and job). A company blog with a few posts a month needs only that file.
- **Decision:** every public surface (page, API, RSS, sitemaps, search, social preview, push) reads articles through one `PublicPost` condition: published revision, `PublishedAt <= now()`, not taken down, tenant matched; dates in URLs, archives and "today" are the tenant-zone (`Africa/Cairo`) date of `PublishedAt`, computed from the time zone database; facts are never silently changed after publishing: corrections are `PostCorrections` rows shown on the article and they move `ModifiedAt`, which feeds `dateModified`, the sitemap and the CDN purge; the slug is frozen at first publish. Names, windows and codes are defaults when the project has none; the owner's editorial policy wins. Tenant filter, the single public condition, sanitised content and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few articles a day: `PublicPost`, Cairo dates, visible corrections |
| Standard | Daily newsroom: desk roles, breaking push, news sitemap, most-read, day archives, takedowns |
| Advanced | High-traffic breaking news: live blogs, CDN purge by key, embargoed partner previews, AMP or app feeds |

## Rules

### Minimum — always, never cut

- One `PublicPost(TenantId)` condition used by pages, API, RSS, sitemaps, search indexing, OG previews and push jobs; no surface writes its own filter.
- The URL date and the archive day come from `PublishedAt` in the tenant zone; a story published at 00:30 Cairo on 5 December lives under `/2026/12/05/`, though it is 22:30 UTC on the 4th.
- "Today", "this week" and day archives use `DayBounds` in the tenant zone (`backend/data/time-zones.md`); a requested archive day is a `YYYY-MM-DD` string validated at the edge (`400 VALIDATION_FAILED`), not in the future and not before the site's first article.
- After first publish the slug is frozen; a headline change keeps the URL unless the editor explicitly changes the slug, which then follows the redirect rules of `cms-publishing.md`.
- A correction appends `PostCorrections(TenantId, PostId, Note, CreatedBy, CreatedAt)` shown under the article and sets `ModifiedAt`; the corrected text is published as a new revision in the same transaction.
- Article bodies, live-blog entries and embedded content follow `security/xss-user-content.md`; embeds are stored provider plus id, rendered by our template.

### Standard — adds

- Desk roles: `Writer` drafts, `Editor` edits and publishes, `Publisher` sends breaking push and takes down (`backend/auth/rbac.md`); a writer publishing → `403 FORBIDDEN`.
- Breaking push: an explicit editor action, at most one push per article (`DedupeKey = Push:Post:<Id>`), per-user cap from preferences (default 3 per day, quiet hours in the user's zone), sent by jobs in batches (`domains/messaging/push.md`); the push links to our route, which re-checks `PublicPost`.
- News sitemap: articles from the last 48 hours, at most 1,000 URLs, `publication_date` with the zone offset; the regular sitemap carries `lastmod = ModifiedAt` (`frontend/seo-technical.md`).
- `NewsArticle` JSON-LD with `datePublished` and `dateModified` as ISO strings with the Cairo offset of that instant, authors as `Person` with author page URLs, matching the visible byline.
- Most-read: views are flushed per hour into `PostViewsHourly(TenantId, PostId, Hour, Views)` (the buffer of `quality/performance/hot-rows-contention.md`); the top 10 over 24 hours is computed every 5 minutes and cached; taken-down or unpublished articles are excluded at read.
- Takedown (legal, error, court order): `TakenDownAt` and a reason; the URL answers `410`, the article leaves every list and sitemap, CDN purged through the outbox; the record and its revisions stay for the audit (`backend/data/audit-log.md`).
- Multiple bylines in order (`PostAuthors(PostId, AuthorId, Position)`); author pages are keyset-paged lists of `PublicPost` rows.

### Advanced — adds

- Live blogs: `LiveEntries(PostId, Id, Body, PostedAt, IsPinned)` appended by editors; clients get `{ Type, EntityId, Version }` over SSE (`backend/api/realtime-sse.md`) and fetch new entries by keyset; `LiveBlogPosting` JSON-LD with `coverageStartTime`/`coverageEndTime`.
- Embargoed partner previews: signed preview tokens per partner with expiry at the embargo time (`cms-publishing.md` preview rules); nothing reaches a public surface before `PublishAt`.
- Surrogate-key purge per article, per author page and per section after publish, correction and takedown, from the outbox.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Story scheduled for 00:00 Cairo on 2026-12-05 | Stored `PublishAt` 2026-12-04 22:00 UTC; URL `/2026/12/05/…`; it appears in the 5 December archive, not the 4th |
| Story scheduled for 00:30 on the last Friday of April (Cairo summer time starts at midnight, confirm in tzdata) | That local time does not exist; the editor UI shows the instant the zone database gives (01:30 summer time) before saving, never a silent hour shift |
| "Today's news" requested at 01:00 Cairo | `DayBounds(today, Africa/Cairo)`: only stories since local midnight, not since 00:00 UTC |
| Editor fixes a wrong casualty number | New revision plus a visible correction note; `dateModified` and sitemap `lastmod` move; the change is in the revision history |
| Headline rewritten an hour after publication | URL unchanged; share previews refresh after the CDN purge |
| Embargoed story, `PublishAt` tomorrow 10:00 | Absent from the page (`404`), API, RSS, both sitemaps, search and OG preview until then |
| Court orders a takedown | `410` at the URL, removed from lists, sitemaps, most-read and search; push links answer `410` |
| Archive request `/2031/01/01` or `/2026/13/45` | `400 VALIDATION_FAILED`, or `404` with no query when the date is outside the site's range |
| Attacker requests another tenant's article id through the API, or a draft by guessed slug | `404`; `PublicPost` carries the tenant and status |
| Data at 100×: 2M articles, home page and day archives under breaking-news traffic | Index `(TenantId, Language, Status, PublishedAt DESC, Id DESC)`; pages cached at the CDN for 60 s with purge on publish (`quality/performance/cdn-static-assets.md`); most-read from the 5-minute cached result, never from raw view rows per request |
| Twice / parallel: two editors press "send breaking push" | `DedupeKey = Push:Post:<Id>`: one outbox row, one push |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const PublicPost = (TenantId: string) => and(
  eq(Posts.TenantId, TenantId), eq(Posts.Status, "Published"), isNotNull(Posts.PublishedRevisionId),
  lte(Posts.PublishedAt, sql`now()`), isNull(Posts.TakenDownAt))

const DateParts = (At: Date, Zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(At)

export const PostPath = (A: { Language: string; Slug: string; PublishedAt: Date }, Zone: string) =>
  `/${A.Language}/${DateParts(A.PublishedAt, Zone).replaceAll("-", "/")}/${encodeURIComponent(A.Slug)}`

const ArchiveDay = z.iso.date()

export async function DayArchive(TenantId: string, Zone: string, Language: "ar" | "en", DayInput: string, Cursor: { At: string; Id: string } | null) {
  const Day = ArchiveDay.parse(DayInput)
  if (Day > DateParts(new Date(), Zone)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Day", Code: "too_big" }])
  const { Start, End } = DayBounds(Day, Zone)
  return Db.select({ Id: Posts.Id, Title: Posts.Title, Slug: Posts.Slug, Language: Posts.Language, PublishedAt: Posts.PublishedAt })
    .from(Posts)
    .where(and(PublicPost(TenantId), eq(Posts.Language, Language), gte(Posts.PublishedAt, Start), lt(Posts.PublishedAt, End),
      Cursor ? sql`(${Posts.PublishedAt}, ${Posts.Id}) < (${Cursor.At}::timestamptz, ${Cursor.Id}::uuid)` : undefined))
    .orderBy(desc(Posts.PublishedAt), desc(Posts.Id)).limit(51)
}

export async function AddCorrection(Ctx: TCtx, PostId: string, Note: string, RevisionId: string) {
  const Clean = z.string().trim().min(10).max(1_000).parse(Note)
  return Db.transaction(async (Tx) => {
    const [Row] = await Tx.update(Posts).set({ PublishedRevisionId: RevisionId, ModifiedAt: sql`now()` })
      .where(and(eq(Posts.TenantId, Ctx.TenantId), eq(Posts.Id, PostId), eq(Posts.Status, "Published"),
        sql`EXISTS (SELECT 1 FROM "PostRevisions" R WHERE R."TenantId" = ${Ctx.TenantId} AND R."Id" = ${RevisionId} AND R."PostId" = ${Posts.Id})`))
      .returning({ Id: Posts.Id })
    if (!Row) throw new AppError("POST_NOT_FOUND", 404)
    await Tx.insert(PostCorrections).values({ TenantId: Ctx.TenantId, PostId, Note: Clean, CreatedBy: Ctx.UserId })
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Post.Purge", Data: { PostId } }])
  })
}
```

`DayBounds` is the helper of `backend/data/time-zones.md`; `en-CA` formats as `YYYY-MM-DD` in any zone, so string comparison of days works. `RevisionId` is a revision the editor created through the `cms-publishing.md` publish path in the same request; the `EXISTS` refuses a revision of another post or tenant (`404`). The cursor is the last row's `PublishedAt` as an ISO string cast to `timestamptz`: a JS `Date` inside a raw `sql` template makes the postgres driver throw. Taking `limit(51)` returns 50 rows plus one that only sets `HasMore`.

Other stacks: WordPress newsrooms use `post_date` in the site zone and `post_date_gmt`; the same rule applies: URLs from the local date, queries on the GMT column.

## Verify

- [ ] `[M]` An article published at 2026-12-04T22:30Z has a URL with `/2026/12/05/` and appears in the 5 December archive.
- [ ] `[M]` A scheduled or taken-down article is absent from the page, API, RSS, both sitemaps and the OG endpoint.
- [ ] `[M]` A correction shows on the article and changes `dateModified` in the JSON-LD.
- [ ] `[S]` Two parallel breaking-push clicks create one outbox row.
- [ ] `[S]` The news sitemap lists only the last 48 hours, at most 1,000 URLs, with `+02:00` or `+03:00` offsets as the date requires.
- [ ] `[A]` A live-blog entry reaches an open page within 5 seconds and the page fetches it through the keyset endpoint.

## Pitfalls

- **Dates formatted with `toISOString().slice(0, 10)`** → stories after local midnight land on yesterday → tenant-zone date.
- **Each surface with its own "published" filter** → the sitemap or RSS leaks embargoed or taken-down stories → one `PublicPost`.
- **Silent edits to facts** → readers and other outlets cannot see what changed → correction rows and `dateModified`.
- **Slug regenerated from every headline change** → broken shares and redirect chains → freeze at first publish.

## Related

`domains/content/cms-publishing.md` · `frontend/seo-technical.md` · `backend/data/time-zones.md` · `domains/messaging/push.md` · `quality/performance/hot-rows-contention.md` · `quality/performance/cdn-static-assets.md` · `backend/api/realtime-sse.md` · `domains/content/paywall-content.md`
