# Follows and home feeds

- **Situation:** follow a user, page or topic, followers and following lists and counts, the home feed of posts from people I follow, private accounts with follow requests; "the feed takes 4 seconds for users who follow 2,000 people", "a celebrity posted and the server fell over", "I unfollowed him and still see his posts", fake follower spikes.
- **Skip when:** a workspace activity feed of record changes inside a B2B app (`backend/workflows/activity-feed.md`); "recommended for you" ranking (`ai/recommendations-basic.md`); comments under a post (`domains/content/comment-threads.md`).
- **Decision:** a follow is one row unique per `(TenantId, FollowerId, FolloweeId)` with follower and following counts moved in the same transaction; the home feed is a per-user `FeedItems` table of post pointers filled by background jobs in chunks for authors under a follower threshold (default 10,000), merged at read time with the newest posts of at most 100 followed large accounts, keyset-paged on `(PublishedAt, PostId)`; visibility (deleted, hidden, blocked, unfollowed, private) is checked when the feed is read, so pointers never need rewriting for a post to disappear. Thresholds, caps and codes are defaults when the project has none; the owner's rules win. Tenant filter, read-time visibility, bounded fan-out and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Under ~10k users: follows with counts, feed read directly from `Posts` of followed authors with a cap on followees per query |
| Standard | Public social product: `FeedItems` fan-out on write, large-account pull, private accounts and requests, follow limits |
| Advanced | Millions of users: ranked feed, partitioned `FeedItems`, inactive-user skip with rebuild on return |

## Rules

### Minimum — always, never cut

- `Follows(TenantId, FollowerId, FolloweeId, CreatedAt)` unique on the first three, `CHECK ("FollowerId" <> "FolloweeId")`, plus an index `(TenantId, FolloweeId, CreatedAt DESC, FollowerId)` for the followers list.
- Follow, unfollow and block lock the two `Profiles` rows in user-id order first, then check `NotBlocked` (`domains/content/report-block-users.md`) and change the follow; counters move only by the row change (`RETURNING`), so double clicks and retries never double count.
- Every feed and follower list is keyset-paged (`backend/api/pagination.md`), `Limit` 1–50; no endpoint returns all followers.
- The feed query applies, at read time: post published and not hidden, author not banned, no block in either direction, the viewer still follows the author (or the item is the viewer's own), and the author's privacy allows the viewer.
- Minimum level reads `Posts` of followed authors directly, with followees per feed query capped (default 500 most recently active); above that it moves to Standard.

### Standard — adds

- Fan-out on write: publishing enqueues `Feed.FanOut` (outbox, `backend/reliability/background-jobs.md`); the job walks followers in `FollowerId` order, 1,000 per batch, inserting `FeedItems(TenantId, UserId, PostId, AuthorId, PublishedAt)` with `ON CONFLICT DO NOTHING` on `(TenantId, UserId, PostId)`, and stores its last follower id so a retry resumes.
- Authors with `FollowersCount >= 10,000` are `IsLarge` (set by a job with hysteresis: off again below 8,000, which then fans out that author's last 30 days) and are never fanned out while large; the feed pulls their newest posts with `LATERAL … LIMIT` for at most 100 followed large accounts ordered by `LastPostAt`.
- Index `FeedItems(TenantId, UserId, PublishedAt DESC, PostId DESC)`; items older than 30 days or beyond the newest 800 per user are trimmed by a nightly chunked job; scrolling past them falls back to the direct `Posts` query.
- Unfollow and block take effect through the read-time follow check at once; a job then deletes that author's `FeedItems` for the user.
- Private accounts: a follow creates `FollowRequests` (unique `(TenantId, FollowerId, FolloweeId)`, `Pending | Approved | Declined`); approve inserts the follow and deletes the request in one transaction; declined requests are not revealed as declined.
- Follow limits: 30 follows per hour and 400 per day per user, lower for accounts younger than 7 days → `429 RATE_LIMITED`; following at most 5,000 accounts → `409 FOLLOW_LIMIT_REACHED`.
- "X followed you" uses `DedupeKey = Follow:<FollowerId>:<FolloweeId>` once ever, so follow-unfollow churn never spams.
- A nightly reconcile recomputes follower counts for profiles touched that day (`backend/data/denormalised-counters.md`); banning an account removes its follows with grouped decrements.

### Advanced — adds

- Inactive users (no visit in 30 days) are skipped by fan-out; on return, a job rebuilds the last 3 days from followees before the first feed page, which meanwhile uses the direct query.
- Ranked feed: candidates from the same sources, scored by a versioned function (recency, engagement, affinity); the cursor carries the score version and the candidate snapshot id.
- Monthly partitions on `FeedItems.PublishedAt` (`backend/data/partitioning-time-series.md`); a partitioned table's unique key must hold the partition column, so the conflict key becomes `(TenantId, UserId, PostId, PublishedAt)` (a post's `PublishedAt` is copied unchanged into every row); trimming drops whole partitions.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Follow clicked twice in parallel | Unique key: one row; `FollowersCount` +1 once; one notification |
| Follow, unfollow, follow within a minute | Counts end at +1; still one "followed you" notification ever |
| Follow yourself | `400 VALIDATION_FAILED` (`Code: "self_follow"`) |
| Follow a user who blocked you, or a user id from another tenant | `404 USER_NOT_FOUND`, the same answer for both |
| Unfollow, then refresh the feed | The author's posts are gone at once by the read-time follow check; the cleanup job deletes the pointers later |
| Author deletes or moderation hides a post that was fanned out to 9,000 feeds | Gone from every feed on the next read; no pointer rewritten |
| Large account (2M followers) publishes | No fan-out job; followers see the post through the pull merge on their next feed request |
| Fan-out job crashes after 4,000 of 9,000 followers | Retry resumes from the stored last follower id; `ON CONFLICT DO NOTHING` absorbs any repeated batch |
| Attacker: a bot follows 5,000 accounts in an hour to farm follow-backs | Stopped at 30 per hour with `429`; new accounts lower; the pattern queues the account for review |
| Private account: a pending requester's comments | Requester sees nothing until approval; approval inserts the follow and counters in one transaction |
| Data at 100×: a user follows 5,000 accounts, 300 of them large | Feed = indexed `FeedItems` range (51 rows) plus `LATERAL` on 100 large accounts × 51 rows, merged and cut to 51; no query over all 5,000 followees |
| Twice / parallel: user follows while the author blocks them | Both lock the two profile rows in id order; the follow either sees the block (`404`) or is deleted by it; never left behind |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function FollowUser(Ctx: TCtx, FolloweeId: string) {
  if (FolloweeId === Ctx.UserId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "UserId", Code: "self_follow" }])
  return Db.transaction(async (Tx) => {
    const Pair = await Tx.select({ UserId: Profiles.UserId, IsPrivate: Profiles.IsPrivate, FollowingCount: Profiles.FollowingCount }).from(Profiles)
      .where(and(eq(Profiles.TenantId, Ctx.TenantId), inArray(Profiles.UserId, [Ctx.UserId, FolloweeId])))
      .orderBy(Profiles.UserId).for("update")
    const Target = Pair.find((P) => P.UserId === FolloweeId)
    const Me = Pair.find((P) => P.UserId === Ctx.UserId)
    const [Open] = await Tx.select({ Ok: sql<boolean>`true` }).from(Profiles)
      .where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, FolloweeId), NotBlocked(Ctx.TenantId, Ctx.UserId, Profiles.UserId)))
    if (!Target || !Me || !Open) throw new AppError("USER_NOT_FOUND", 404)
    if (Target.IsPrivate) {
      await Tx.insert(FollowRequests).values({ TenantId: Ctx.TenantId, FollowerId: Ctx.UserId, FolloweeId, Status: "Pending" }).onConflictDoNothing()
      return { State: "Requested" as const }
    }
    if (Me.FollowingCount >= 5_000) throw new AppError("FOLLOW_LIMIT_REACHED", 409)
    const [Row] = await Tx.insert(Follows).values({ TenantId: Ctx.TenantId, FollowerId: Ctx.UserId, FolloweeId })
      .onConflictDoNothing({ target: [Follows.TenantId, Follows.FollowerId, Follows.FolloweeId] }).returning({ Id: Follows.FolloweeId })
    if (!Row) return { State: "Following" as const }
    await Tx.update(Profiles).set({ FollowingCount: sql`${Profiles.FollowingCount} + 1` }).where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, Ctx.UserId)))
    await Tx.update(Profiles).set({ FollowersCount: sql`${Profiles.FollowersCount} + 1` }).where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, FolloweeId)))
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Notify.Followed", Data: { FollowerId: Ctx.UserId, FolloweeId }, DedupeKey: `Follow:${Ctx.UserId}:${FolloweeId}` }])
    return { State: "Following" as const }
  })
}

export function HomeFeedIds(Ctx: TCtx, Cursor: { At: string; Id: string } | null, Limit: number) {
  const Take = Math.min(Math.max(Limit, 1), 50) + 1
  const Before = (At: AnyColumn | SQL, Id: AnyColumn | SQL) => (Cursor ? sql`AND (${At}, ${Id}) < (${Cursor.At}::timestamptz, ${Cursor.Id}::uuid)` : sql``)
  const Visible = sql`P."Status" = 'Published' AND P."HiddenAt" IS NULL AND ${NotBlocked(Ctx.TenantId, Ctx.UserId, sql`P."AuthorId"`)}`
  return Db.execute<{ PostId: string; PublishedAt: string }>(sql`
    (SELECT F."PostId", F."PublishedAt" FROM "FeedItems" F
      JOIN "Posts" P ON P."TenantId" = F."TenantId" AND P."Id" = F."PostId"
      WHERE F."TenantId" = ${Ctx.TenantId} AND F."UserId" = ${Ctx.UserId} AND ${Visible} ${Before(sql`F."PublishedAt"`, sql`F."PostId"`)}
        AND EXISTS (SELECT 1 FROM "Follows" W WHERE W."TenantId" = F."TenantId" AND W."FollowerId" = F."UserId" AND W."FolloweeId" = F."AuthorId")
      ORDER BY F."PublishedAt" DESC, F."PostId" DESC LIMIT ${Take})
    UNION
    (SELECT X."PostId", X."PublishedAt" FROM (
        SELECT W."FolloweeId" FROM "Follows" W JOIN "Profiles" R ON R."TenantId" = W."TenantId" AND R."UserId" = W."FolloweeId"
        WHERE W."TenantId" = ${Ctx.TenantId} AND W."FollowerId" = ${Ctx.UserId} AND R."IsLarge"
        ORDER BY R."LastPostAt" DESC NULLS LAST LIMIT 100) A
      CROSS JOIN LATERAL (SELECT P."Id" AS "PostId", P."PublishedAt" FROM "Posts" P
        WHERE P."TenantId" = ${Ctx.TenantId} AND P."AuthorId" = A."FolloweeId" AND ${Visible} ${Before(sql`P."PublishedAt"`, sql`P."Id"`)}
        ORDER BY P."PublishedAt" DESC, P."Id" DESC LIMIT ${Take}) X)
    ORDER BY "PublishedAt" DESC, "PostId" DESC LIMIT ${Take}`)
}
```

`NotBlocked` is the condition from `report-block-users.md`. The block check runs as a second statement after the profile locks, so at `READ COMMITTED` it sees a block committed while this request waited for the lock; putting it in the locking `WHERE` would re-check with the old snapshot and let the follow through. The last of the `Take` rows only tells `HasMore`; the cursor is the `(PublishedAt, PostId)` of the last row returned, encoded opaquely; `At` is the ISO string cast to `timestamptz`, because a JS `Date` inside a raw `sql` template makes the postgres driver throw. Posts are hydrated for the page in one query. `UNION`, not `UNION ALL`: an author who became large still has older posts in `FeedItems`, so both branches can return the same post.

Other stacks: Stream or Redis sorted sets per user can replace `FeedItems`; the read-time visibility check against Postgres still applies before anything is returned.

## Verify

- [ ] `[M]` 20 parallel follows of one account by one user give one row and `FollowersCount` +1.
- [ ] `[M]` After unfollow or block, the next feed page contains none of that author's posts.
- [ ] `[S]` A post by an author with 50k followers creates no `FeedItems` rows and still appears in a follower's feed.
- [ ] `[S]` Killing the fan-out job mid-way and retrying leaves exactly one `FeedItems` row per follower.
- [ ] `[S]` `EXPLAIN` of the feed for a user following 5,000 accounts shows index scans on `FeedItems` and `Posts (TenantId, AuthorId, PublishedAt)`, under 50 ms.
- [ ] `[A]` A user returning after 60 days gets a non-empty first page while the rebuild runs.

## Pitfalls

- **Feed as `WHERE "AuthorId" IN (all followees)` with no cap** → seconds per request for heavy followers → `FeedItems` plus a capped pull.
- **Fanning out a celebrity's post to millions in one job** → queue backlog and write storm → large-account pull.
- **Deleting a post from every fanned-out feed** → millions of deletes and stale reads meanwhile → read-time visibility check.
- **`OFFSET` paging on the feed** → duplicates as new posts arrive → keyset on `(PublishedAt, PostId)`.

## Related

`domains/content/report-block-users.md` · `domains/content/profiles-privacy.md` · `domains/content/reactions-counters.md` · `backend/workflows/activity-feed.md` · `backend/api/pagination.md` · `backend/data/denormalised-counters.md` · `frontend/infinite-lists.md` · `domains/messaging/notifications.md`
