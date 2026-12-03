# Public comment threads

- **Situation:** comments under articles, videos or community posts that anyone signed in can read and reply to: replies to replies, "newest" and "top" sorting, "show more replies", pinned comment, closing comments on an old article, the post author hiding comments on their own post; "the thread takes 3 seconds with 8,000 comments", "replies show under the wrong comment", "deleted comment broke the thread".
- **Skip when:** internal comments on tasks, tickets or orders inside a B2B app (`backend/workflows/comments-mentions.md` owns mentions, edits and notifications there; this file reuses them); reports, auto-hide and bans (`domains/content/ugc-moderation.md`); the comment box UI (`frontend/comments-ui.md`).
- **Decision:** comments are rows with `RootId` (the top-level comment) and `ReplyToId` (the comment answered), displayed two levels deep: deeper replies join the root's reply list with a "replying to @name" reference; bodies are sanitised once on the server into stored `BodyHtml` (`security/xss-user-content.md`); top-level comments are keyset-paged by the chosen sort and each page's first 3 replies come from one `LATERAL` query; `CommentsCount` on the post and `ReplyCount` on the root move only with visible rows in the same transaction; blocked, hidden and held content is filtered in SQL at read time. Depth, limits and codes are defaults when the project has none; the owner's rules win. Tenant filter, server-side sanitising, read-time visibility and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Flat comments under one content type, newest first |
| Standard | Replies, top sort with votes, pinned and closed threads, creator hiding, held comments for new accounts |
| Advanced | Threads above ~10k comments, live updates, comment ranking against brigading |

## Rules

### Minimum — always, never cut

- `Comments(Id, TenantId, PostId, RootId, ReplyToId, AuthorId, BodySource, BodyHtml, SanitizerVersion, Status, Score, ReplyCount, Version, RequestId, CreatedAt, EditedAt)`; `Status` is `Visible | Held | Hidden | Deleted`.
- Commenting requires that the actor can see the post now (published, not hidden, no block with its author) → else `404 POST_NOT_FOUND`; replying requires that the parent is visible to the actor → else `404 COMMENT_NOT_FOUND`.
- `ReplyToId` must belong to the same post and tenant; the server derives `RootId` from it, never from the client.
- Body 1–5,000 characters after trim → else `400 VALIDATION_FAILED`; rendered from the stored sanitised HTML only; links get `rel="nofollow ugc"`.
- `RequestId` unique per `(TenantId, AuthorId, RequestId)`: a double submit returns the first comment.
- Reads filter in SQL: `Visible`, or `Held` when the viewer is the author; author not banned; `NotBlocked` (`domains/content/report-block-users.md`).

### Standard — adds

- Two display levels: a reply to a reply stores the real `ReplyToId` and the root's `RootId`, and renders in the root's list with "replying to @name" resolved at read time.
- Sorts: `New` keyset on `(CreatedAt DESC, Id DESC)`; `Top` keyset on `(Score DESC, Id DESC)` where `Score` moves with votes (`domains/content/reactions-counters.md`); a comment whose score changes while paging may appear twice or be skipped, so the client dedupes by `Id`.
- Each top-level page returns up to 3 oldest replies per root via one `LATERAL` query; "more replies" pages a root's replies by `(CreatedAt, Id)` ascending.
- Counters: only `Visible` rows count; hold → release, hide → restore and delete each move `Posts.CommentsCount` and the root's `ReplyCount` by the row change (`backend/data/denormalised-counters.md`).
- Deleting a comment with visible replies keeps a "deleted comment" placeholder (no body, no author) so replies keep their place; without replies it disappears.
- Thread settings per post: `CommentsMode = Open | FollowersOnly | Closed`; `Closed` → `409 COMMENTS_CLOSED` on new comments and keeps existing ones visible; the owner may auto-close after N days (default off).
- One pinned comment per post (partial unique index on `(TenantId, PostId) WHERE "IsPinned"`), pinned by the post author or a moderator, shown first on every sort.
- The post author may hide comments on their own post (`ModerationActions` row with the author as actor, `ugc-moderation.md`); the commenter still sees it as hidden; moderators can override.
- Rate limit per user: 1 comment per 10 seconds and 60 per hour (`429 RATE_LIMITED`); new accounts with links or phone numbers are `Held` (`ugc-moderation.md`).
- Edits keep revisions and set `EditedAt`; an edit after a reply exists is shown as "edited" with history visible to moderators.
- Notifications: the parent's author and the post's author, once per comment (`DedupeKey = Comment:<Id>:Notify:<UserId>`), never to the commenter or to blocked users; mentions per `comments-mentions.md`.

### Advanced — adds

- Threads above ~10k comments: `Top` pages served from a per-post ranking snapshot refreshed every minute, so paging is stable.
- Live new-comment hints over SSE (`backend/api/realtime-sse.md`) as `{ Type, EntityId, Version }`; the client fetches through the same filtered query.
- Brigading signals (a burst of votes from accounts with no history on the site) freeze `Top` ranking for that post and alert moderators.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Reply to a reply to a reply | Stored with the real `ReplyToId` and the root's `RootId`; shown in the root's list as "replying to @Omar" |
| Attacker: `ReplyToId` of a comment on another post or another tenant | `404 COMMENT_NOT_FOUND`; nothing written |
| Parent deleted while the user types a reply | `404 COMMENT_NOT_FOUND`; the draft text stays in the client |
| Comment with 40 replies is deleted | Placeholder kept, body and author removed from responses; `CommentsCount` −1, replies untouched |
| Post closed while a user submits | `409 COMMENTS_CLOSED`; existing comments stay visible |
| Submit clicked twice | Same `RequestId`: one comment; the second call returns it with `200` |
| New account posts "كلمني واتساب ٠١٠…" | Stored `Held`, visible to the author only, counters unchanged until a moderator releases it |
| Body `<img src=x onerror=…>` or `[x](javascript:…)` | Sanitised on save; stored `BodyHtml` has no handler and no `href` |
| Viewer blocked the commenter | That comment is omitted, or a placeholder if it has visible replies |
| Data at 100×: post with 80,000 comments, page of 20 roots plus 3 replies each | Index `(TenantId, PostId, CreatedAt DESC, Id DESC) WHERE "RootId" IS NULL` for roots, `(TenantId, RootId, CreatedAt, Id)` for replies; two queries per page, no `count(*)` |
| Twice / parallel: two replies to the same root at once | Both inserts commit; the root's `ReplyCount` +2 by relative updates under its row lock |

## Example — Standard, Bun + Hono + Drizzle

```ts
const CommentInput = z.object({ Body: z.string().trim().min(1).max(5_000), ReplyToId: z.uuid().nullable(), RequestId: z.uuid() })

export async function CreateComment(Ctx: TCtx, PostId: string, Input: unknown) {
  const { Body, ReplyToId, RequestId } = CommentInput.parse(Input)
  return Db.transaction(async (Tx) => {
    const [Post] = await Tx.select({ AuthorId: Posts.AuthorId, Mode: Posts.CommentsMode }).from(Posts)
      .where(and(eq(Posts.TenantId, Ctx.TenantId), eq(Posts.Id, PostId), eq(Posts.Status, "Published"), isNull(Posts.HiddenAt), NotBlocked(Ctx.TenantId, Ctx.UserId, Posts.AuthorId)))
    if (!Post) throw new AppError("POST_NOT_FOUND", 404)
    if (Post.Mode === "Closed") throw new AppError("COMMENTS_CLOSED", 409)
    if (Post.Mode === "FollowersOnly" && Post.AuthorId !== Ctx.UserId && !(await IsFollower(Tx, Ctx, Post.AuthorId))) throw new AppError("COMMENTS_FOLLOWERS_ONLY", 403)
    let RootId: string | null = null
    let ParentAuthorId: string | null = null
    if (ReplyToId) {
      const [Parent] = await Tx.select({ Id: Comments.Id, RootId: Comments.RootId, AuthorId: Comments.AuthorId }).from(Comments)
        .where(and(eq(Comments.TenantId, Ctx.TenantId), eq(Comments.PostId, PostId), eq(Comments.Id, ReplyToId), eq(Comments.Status, "Visible"), NotBlocked(Ctx.TenantId, Ctx.UserId, Comments.AuthorId)))
      if (!Parent) throw new AppError("COMMENT_NOT_FOUND", 404)
      RootId = Parent.RootId ?? Parent.Id
      ParentAuthorId = Parent.AuthorId
    }
    const [Row] = await Tx.insert(Comments).values({
      TenantId: Ctx.TenantId, PostId, RootId, ReplyToId, AuthorId: Ctx.UserId, RequestId,
      BodySource: Body, BodyHtml: RenderUserMarkdown(Body), SanitizerVersion: SANITIZER_VERSION,
      Status: NeedsHold(Ctx, Body) ? "Held" : "Visible",
    }).onConflictDoNothing({ target: [Comments.TenantId, Comments.AuthorId, Comments.RequestId] })
      .returning({ Id: Comments.Id, Status: Comments.Status })
    if (!Row) return GetCommentByRequest(Tx, Ctx, RequestId)
    if (Row.Status !== "Visible") return Row
    await Tx.update(Posts).set({ CommentsCount: sql`${Posts.CommentsCount} + 1` }).where(and(eq(Posts.TenantId, Ctx.TenantId), eq(Posts.Id, PostId)))
    if (RootId) await Tx.update(Comments).set({ ReplyCount: sql`${Comments.ReplyCount} + 1` }).where(and(eq(Comments.TenantId, Ctx.TenantId), eq(Comments.Id, RootId)))
    const Notify = [...new Set([ParentAuthorId, Post.AuthorId])].filter((U): U is string => !!U && U !== Ctx.UserId)
    await EnqueueMany(Tx, Ctx.TenantId, Notify.map((UserId) => ({ Name: "Notify.Comment", Data: { CommentId: Row.Id, UserId }, DedupeKey: `Comment:${Row.Id}:Notify:${UserId}` })))
    return Row
  })
}

export const RootsWithReplies = (Ctx: TCtx, PostId: string, Cursor: { At: string; Id: string } | null, Limit: number) => Db.execute(sql`
  SELECT R."Id", R."BodyHtml", R."AuthorId", R."ReplyCount", R."CreatedAt", X."Replies" FROM (
    SELECT C."Id", C."BodyHtml", C."AuthorId", C."ReplyCount", C."CreatedAt" FROM "Comments" C
    WHERE C."TenantId" = ${Ctx.TenantId} AND C."PostId" = ${PostId} AND C."RootId" IS NULL
      AND (C."Status" = 'Visible' OR (C."Status" = 'Held' AND C."AuthorId" = ${Ctx.UserId}))
      AND ${NotBlocked(Ctx.TenantId, Ctx.UserId, sql`C."AuthorId"`)}
      ${Cursor ? sql`AND (C."CreatedAt", C."Id") < (${Cursor.At}::timestamptz, ${Cursor.Id}::uuid)` : sql``}
    ORDER BY C."CreatedAt" DESC, C."Id" DESC LIMIT ${Math.min(Math.max(Limit, 1), 50) + 1}) R
  CROSS JOIN LATERAL (SELECT coalesce(json_agg(Y ORDER BY Y."CreatedAt", Y."Id"), '[]') AS "Replies" FROM (
    SELECT P."Id", P."BodyHtml", P."AuthorId", P."ReplyToId", P."CreatedAt" FROM "Comments" P
    WHERE P."TenantId" = ${Ctx.TenantId} AND P."RootId" = R."Id" AND P."Status" = 'Visible'
      AND ${NotBlocked(Ctx.TenantId, Ctx.UserId, sql`P."AuthorId"`)}
    ORDER BY P."CreatedAt", P."Id" LIMIT 3) Y) X
  ORDER BY R."CreatedAt" DESC, R."Id" DESC`)
```

`RenderUserMarkdown` and `SANITIZER_VERSION` are the server pipeline of `security/xss-user-content.md`; `NeedsHold` applies the trust rules of `ugc-moderation.md`. The root's counter update locks only that root row for the rest of the short transaction. Deleted roots with visible replies are added by the same query with `Status = 'Deleted' AND "ReplyCount" > 0`, returning a placeholder without body or author (omitted here). Authors' names are resolved for the page in one query. The cursor's `At` is an ISO string cast to `timestamptz`; a JS `Date` in a raw `sql` template makes the postgres driver throw.

Other stacks: hosted comments (Disqus, Commento) keep their own data; check that they honour `nofollow ugc` and do not block the page render.

## Verify

- [ ] `[M]` A reply with a `ReplyToId` from another post returns `404` and writes nothing.
- [ ] `[M]` The XSS payloads in `security/xss-user-content.md` saved as comments run no script.
- [ ] `[S]` A thread page of 20 roots with replies runs exactly two SQL statements (roots with replies, author names).
- [ ] `[S]` Holding, releasing, hiding, restoring and deleting a comment leave `CommentsCount` equal to the count of visible rows.
- [ ] `[S]` A closed post returns `409 COMMENTS_CLOSED` and still lists its comments.
- [ ] `[A]` Paging `Top` on a post with 20k comments while votes arrive shows no duplicates after the snapshot change.

## Pitfalls

- **Unlimited nesting rendered recursively** → unreadable mobile threads and recursive queries → two display levels with `ReplyToId`.
- **Loading replies per root in a loop** → N+1 on every page → one `LATERAL` query.
- **Hard-deleting a comment with replies** → orphaned replies and a broken thread → placeholder.
- **Counting held or hidden comments** → "12 comments" over 9 visible → count `Visible` only, moved on each status change.

## Related

`backend/workflows/comments-mentions.md` · `frontend/comments-ui.md` · `domains/content/ugc-moderation.md` · `domains/content/reactions-counters.md` · `domains/content/report-block-users.md` · `security/xss-user-content.md` · `backend/data/denormalised-counters.md` · `backend/api/pagination.md`
