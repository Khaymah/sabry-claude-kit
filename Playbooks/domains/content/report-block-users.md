# Blocking, muting and reporting users

- **Situation:** "block this user", mute, "he keeps replying to everything I post", harassment from a new account after a ban, someone posted my phone number or home address (doxxing), impersonation, reporting a profile rather than one post; "I blocked him and still see his comments", "he can still message me".
- **Skip when:** reports on one piece of content, weights, auto-hide, bans and appeals: `domains/content/ugc-moderation.md` (this file adds the user-to-user layer on top). Staff disabling an account for security: `security/account-takeover-signals.md`.
- **Decision:** a block is one `UserBlocks` row unique per `(TenantId, BlockerId, BlockedId)` that takes effect in the same request: both users disappear from each other's feeds, comments, search, mentions and messages through one `NotBlocked` condition in every read query, and follows between them are deleted in the same transaction; the blocked user is never told, and any action toward the blocker answers like missing content (`404`). Reports against a user reuse the moderation case of `ugc-moderation.md` with `ContentType = 'User'`; doxxing and child-safety reasons skip the weight threshold and go to a priority queue, with content that contains a detected phone or national id hidden on the first report. Reasons, limits and codes are defaults when the project has none; the owner's policy wins. Tenant filter, immediate effect, the reporter's anonymity and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any product where users see each other's posts or can message: block, report a user, staff review |
| Standard | Public community: mutes, block applied to feeds, search, mentions and DMs, doxxing fast path, repeat-offender limits |
| Advanced | Large or high-risk community (minors, politics, dating): ban-evasion links between accounts, impersonation checks, legal escalation |

## Rules

### Minimum — always, never cut

- `UserBlocks(TenantId, BlockerId, BlockedId, CreatedAt)` with unique `(TenantId, BlockerId, BlockedId)`, `CHECK ("BlockerId" <> "BlockedId")`, and a second index `(TenantId, BlockedId, BlockerId)` for the reverse probe.
- Every read that returns another user's content or profile to a signed-in viewer carries `NotBlocked(Viewer, AuthorColumn)`: no block row in either direction. It is a SQL condition, never a filter after fetching a page (pages would come back short and counts would leak).
- An action toward someone who blocked you (reply, mention, follow, message, reaction) gets the same `404` as missing content; the blocked user sees no "you are blocked" message.
- Blocking or reporting never reveals the reporter: the reported user's view, notifications and data export never contain the reporter's id or name.
- A user can always report a user they blocked, and content they received from them before the block; the block does not hide that content from the report form.
- Report reasons are an enum (`Harassment`, `Doxxing`, `Impersonation`, `Spam`, `HateSpeech`, `ChildSafety`, `SelfHarm`, `Other`) with an optional note of at most 1,000 characters; anything else → `400 VALIDATION_FAILED`.

### Standard — adds

- Blocking deletes follows in both directions and decrements both users' `FollowersCount` / `FollowingCount` by `RETURNING` (`domains/content/social-follow-feeds.md`); unblocking restores nothing.
- Cached feeds and SSE streams filter at read time, and the block bumps both users' `BlockVersion`, which is part of every per-viewer cache key (`backend/reliability/caching.md`), so nothing stale shows on the next request.
- A hidden comment that has visible replies renders as a collapsed "comment from a blocked user" placeholder so the thread keeps its shape; without replies it is omitted.
- Mutes are one-way (`UserMutes`, same shape): they hide the muted user from the muter's feeds and notifications only, change nothing for the muted user, and never affect permissions.
- Blocks per user are capped (default 10,000) and rate-limited (default 100 per hour → `429 RATE_LIMITED`).
- `Doxxing` and `ChildSafety` reports open the case at priority 1 with a 1-hour review target; if the reported content matches a valid phone number (`NormalizePhone`, `domains/egypt/phone-numbers.md`) or a 14-digit national id (`domains/egypt/national-id.md`), it is hidden on the first report pending review, and restored if the moderator clears it.
- `SelfHarm` reports route to the owner's support procedure with helpline text the owner confirmed; they never auto-ban.
- Repeat behaviour: a user blocked by 10 distinct users in 24 hours, or with 3 upheld harassment reports in 30 days, is rate-limited on replies and mentions and queued for review; never auto-banned by block counts alone.
- The reporter receives "we reviewed your report" with the outcome category, never the action taken on the other account.

### Advanced — adds

- Ban evasion: new accounts sharing a verified phone, device id or payment fingerprint with a banned account start held (`ugc-moderation.md` trust level 0) until reviewed.
- Impersonation reports compare against verified profiles; a profile copying a verified one's display name and photo exactly has both hidden at once, pending review.
- Legal requests (court orders, police) follow a written procedure with the owner's lawyer; evidence rows are kept under legal hold, not purged by retention.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Ahmed blocks Omar while Omar's comment page is open | Ahmed's next request no longer returns Omar's comments; Omar's next comment on Ahmed's post → `404 POST_NOT_FOUND`, a reaction → `404 CONTENT_NOT_FOUND` |
| Block request sent twice in parallel | Unique key: one row; follows deleted once; counters decremented once by `RETURNING` |
| User blocks themselves | `400 VALIDATION_FAILED` (`Code: "self_block"`); the `CHECK` backs it |
| Omar mentions `@Ahmed` after the block | Stored as plain text, no notification; Omar is not told |
| Blocked user opens the blocker's public profile signed out | Public content is public: shown as to any visitor; signed in, the profile is `404` |
| Ahmed reports Omar after blocking him, including a DM from last week | Allowed: the report form loads Omar's messages to Ahmed despite the block |
| Post contains "رقمه ٠١٠١٢٣٤٥٦٧٨" reported as `Doxxing` | `NormalizePhone` finds a valid mobile: content hidden on the first report, case priority 1; restored if the moderator clears it |
| Attacker: 20 fresh accounts report a critic for `Doxxing` with no personal data in the post | No pattern match: the post stays visible; priority review only; the new-account weight cap still applies |
| Attacker blocks a user id from another tenant or a random uuid | `404 USER_NOT_FOUND`; no row; existence not revealed |
| Thread where the blocked user's comment has 12 replies from others | Placeholder "comment from a blocked user" with the 12 replies visible |
| Data at 100×: 2M block rows, feed page of 50 posts | `NOT EXISTS` probes two indexed pairs per row inside the feed query; no block list loaded into memory; feed p95 unchanged |
| Twice / parallel: Ahmed blocks Omar while Omar follows Ahmed | Both lock the two profile rows in id order first; the follow then sees the block (`404`) or the block sees the follow and deletes it; never a follow left behind |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const NotBlocked = (TenantId: string, ViewerId: string, AuthorId: AnyColumn | SQL) => sql`NOT EXISTS (
  SELECT 1 FROM "UserBlocks" B WHERE B."TenantId" = ${TenantId}
    AND ((B."BlockerId" = ${ViewerId} AND B."BlockedId" = ${AuthorId})
      OR (B."BlockerId" = ${AuthorId} AND B."BlockedId" = ${ViewerId})))`

export async function BlockUser(Ctx: TCtx, BlockedId: string) {
  if (BlockedId === Ctx.UserId) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "UserId", Code: "self_block" }])
  return Db.transaction(async (Tx) => {
    const Users = [Ctx.UserId, BlockedId].toSorted()
    const Locked = await Tx.select({ Id: Profiles.UserId }).from(Profiles)
      .where(and(eq(Profiles.TenantId, Ctx.TenantId), inArray(Profiles.UserId, Users))).orderBy(Profiles.UserId).for("update")
    if (Locked.length !== 2) throw new AppError("USER_NOT_FOUND", 404)
    const [Row] = await Tx.insert(UserBlocks).values({ TenantId: Ctx.TenantId, BlockerId: Ctx.UserId, BlockedId })
      .onConflictDoNothing({ target: [UserBlocks.TenantId, UserBlocks.BlockerId, UserBlocks.BlockedId] })
      .returning({ BlockedId: UserBlocks.BlockedId })
    if (!Row) return { Blocked: true }
    const Gone = await Tx.delete(Follows).where(and(eq(Follows.TenantId, Ctx.TenantId), or(
      and(eq(Follows.FollowerId, Ctx.UserId), eq(Follows.FolloweeId, BlockedId)),
      and(eq(Follows.FollowerId, BlockedId), eq(Follows.FolloweeId, Ctx.UserId)))))
      .returning({ FollowerId: Follows.FollowerId, FolloweeId: Follows.FolloweeId })
    for (const UserId of Users) {
      const Following = Gone.filter((F) => F.FollowerId === UserId).length
      const Followers = Gone.filter((F) => F.FolloweeId === UserId).length
      await Tx.update(Profiles).set({
        FollowingCount: sql`GREATEST(${Profiles.FollowingCount} - ${Following}, 0)`,
        FollowersCount: sql`GREATEST(${Profiles.FollowersCount} - ${Followers}, 0)`,
        BlockVersion: sql`${Profiles.BlockVersion} + 1`,
      }).where(and(eq(Profiles.TenantId, Ctx.TenantId), eq(Profiles.UserId, UserId)))
    }
    return { Blocked: true }
  })
}
```

`NotBlocked` takes the author column of the query it is used in (`Comments.AuthorId`, `Posts.AuthorId`), so the two probes hit `(TenantId, BlockerId, BlockedId)` and `(TenantId, BlockedId, BlockerId)`. Both profiles are locked first, in sorted id order, which is also the existence check; `FollowUser` in `social-follow-feeds.md` locks the same two profile rows in the same order before its `NotBlocked` check, so a follow racing a block is serialised behind it and cannot survive, and two users blocking each other at once cannot deadlock. `BlockVersion` changes on both users because both lose each other from their cached feeds; the nightly follow-count reconcile catches any clamp by `GREATEST`.

Other stacks: on a separate search engine (Meilisearch, OpenSearch) pass the viewer's block list as a filter (it is capped at the block limit); the database query stays the source of truth for counts.

## Verify

- [ ] `[M]` After a block, every list endpoint (feed, comments, search, followers, mention autocomplete) returns none of the other user's items for either user.
- [ ] `[M]` A reply, follow, reaction or message toward a blocker returns `404`, identical to a random id.
- [ ] `[M]` The reported user's data export and notifications contain no reporter identity.
- [ ] `[S]` A `Doxxing` report on a post with a valid Egyptian mobile hides it at once; on a post without one, it only queues.
- [ ] `[S]` Blocking a mutual follower lowers both users' follower and following counts by exactly one.
- [ ] `[A]` A new account with the verified phone of a banned account starts held.

## Pitfalls

- **Filtering blocked authors in JS after the query** → short pages, leaked counts, blocked content in caches → `NotBlocked` inside the SQL.
- **Telling the blocked user "you are blocked"** → harassers escalate or open new accounts → behave like missing content.
- **The block hides content from the report form** → victims cannot report what they received → reports bypass the block.
- **Auto-ban on N blocks** → brigades silence critics → rate-limit and review.

## Related

`domains/content/ugc-moderation.md` · `domains/content/social-follow-feeds.md` · `domains/content/profiles-privacy.md` · `domains/messaging/in-app-chat.md` · `domains/egypt/phone-numbers.md` · `domains/egypt/national-id.md` · `security/personal-data.md` · `backend/reliability/caching.md`
