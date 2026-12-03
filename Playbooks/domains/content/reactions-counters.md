# Likes, reactions, votes and view counts

- **Situation:** likes, hearts and emoji reactions on posts or comments, upvotes and downvotes, "who liked this", view counts on articles and videos; "the like count went negative", "double tap liked it twice", "views jumped by 10,000 in an hour", "20 new accounts upvoted their own post to the top".
- **Skip when:** star ratings tied to a purchase (`domains/marketplace/reviews-ratings.md`); counts on internal records such as tickets or orders (`backend/data/denormalised-counters.md`); only the lock mechanics of a hot counter (`quality/performance/hot-rows-contention.md`).
- **Decision:** every like, reaction or vote is one row unique per `(TenantId, TargetType, TargetId, UserId)`, and the public count in `ReactionCounts` moves only by a relative update in the same transaction, driven by the row that actually changed; votes from untrusted accounts are stored with `Counted = false` and never move the public number until the account is trusted; views are never a row or an `UPDATE` per view: they are deduped per viewer per hour in Redis and flushed into `PostStats` every 10 seconds, approximate by contract. Kinds, trust rules, windows and codes are defaults when the project has none; the owner's rules and existing code win. Tenant filter, one row per actor, same-transaction counts and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Likes on one content type, counts shown on lists |
| Standard | Several reaction kinds or up/down votes, view counts, trust rules against fake accounts, reconcile job |
| Advanced | Viral targets above ~100 reactions/s, ranking that pays or promotes ("top", creator payouts), fraud review |

## Rules

### Minimum — always, never cut

- `Reactions(Id, TenantId, TargetType, TargetId, UserId, Kind, Counted, CreatedAt, UpdatedAt)` with a unique index on `(TenantId, TargetType, TargetId, UserId)`: one reaction per user per target; changing the emoji updates the row.
- Reacting requires that the actor can see the target now: same tenant, not hidden by moderation (`domains/content/ugc-moderation.md`), and no block between the actor and the author (`domains/content/report-block-users.md`); otherwise `404 CONTENT_NOT_FOUND`.
- The counter moves only when an insert, update or delete actually changed a row (`RETURNING` or a locked read), never because a request arrived; a repeated "unlike" changes nothing and returns `200`.
- `ReactionCounts(TenantId, TargetType, TargetId, Kind, Count bigint CHECK ("Count" >= 0))`, primary key on the first four; increments are upserts `"Count" + 1`, decrements are `"Count" - 1 WHERE "Count" > 0`, and a decrement that matches no row is logged as drift.
- `Kind` is a fixed enum validated at the edge (`400 VALIDATION_FAILED`); free-text or arbitrary emoji never becomes a counter key.
- List pages read counts and "did I react" for the page's ids in one grouped query each (`inArray`), never per item.

### Standard — adds

- Trust: votes and reactions from accounts younger than 7 days, without a verified phone, or under a fraud flag are stored with `Counted = false`; the user still sees their own reaction highlighted. A daily job promotes accounts that became trusted with `UPDATE "Reactions" SET "Counted" = true … RETURNING` and one grouped increment per target.
- An account flagged for vote manipulation is reversed the same way in reverse: `SET "Counted" = false … RETURNING`, one grouped decrement, an audit row with the reason (`backend/data/audit-log.md`).
- Votes on your own content → `403 SELF_VOTE`; likes on your own content are allowed but never notify.
- Reaction changes are rate-limited per user (default 60 per minute → `429 RATE_LIMITED`, `backend/reliability/rate-limit.md`).
- "X liked your post" notifications go through the outbox with `DedupeKey = Reaction:<TargetType>:<TargetId>:<UserId>`, so like, unlike, like notifies once, ever.
- When two kinds move in one transaction (Like → Love), counter rows are updated in `Kind` order so two parallel switches never deadlock.
- Views follow `quality/performance/hot-rows-contention.md`: counted only after the page loaded the target through the tenant filter, deduped per `(PostId, VisitorId)` for an hour (`VisitorId` = user id, else a signed first-party cookie), authors' own views and known bot user agents skipped, flushed every 10 s into `PostStats`. Up to 10 s of views may be lost on a Redis restart; the UI rounds ("1.2K").
- A nightly reconcile recomputes `ReactionCounts` from `Counted` rows for targets touched in the last day (`quality/reliability/data-integrity-reconcilers.md`) and reports drift.
- Deleting an account deletes its reactions and decrements their counts in one grouped statement in the purge job (`backend/data/data-retention.md`).

### Advanced — adds

- A target measured above ~100 reaction changes per second moves its count to 16 slot rows summed on read (`CounterSlots`, hot-rows playbook); the switch is per target, not global.
- Ranking or payouts never read the approximate view counter: they read raw `ViewEvents` (append-only, partitioned by day) that a job dedupes and scores, with velocity rules (one IP or device cluster producing most of a post's votes or views) sending the post to fraud review rather than auto-penalising it.
- Vote counts shown publicly are rounded or delayed for new posts so manipulators cannot measure their effect in real time.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Double tap sends two "Like" requests in parallel | The unique key lets one insert win; the other sees the existing row and does nothing; count +1 |
| Like, unlike, like within one second | Each step moves the count only by the row change it made; final state one row, count +1 from the start, one notification ever |
| Switch Like → Love | One transaction: Like −1, Love +1, rows updated in `Kind` order; total reactions unchanged |
| "Unlike" retried after a timeout when nothing is liked | `200`, no row deleted, count unchanged; never negative (`CHECK`) |
| Attacker: 30 accounts made today upvote one post | Rows stored with `Counted = false`; public score unchanged; accounts that become trusted later are added by the promotion job unless flagged meanwhile |
| Account later flagged for a voting ring | Its counted votes are flipped to `Counted = false` with one grouped decrement per target and an audit row; scores drop at once |
| Author upvotes their own answer | `403 SELF_VOTE`; no row |
| Reaction on another tenant's post, a hidden post, or a post by someone who blocked the actor | `404 CONTENT_NOT_FOUND`; nothing reveals which case it was |
| `Kind = "🍆"` or a 2 KB string | `400 VALIDATION_FAILED` with `Details: [{ Field: "Kind", Code: "invalid_value" }]` (Zod 4) |
| A script sends 1,000 view hits per second for one post from one IP | IP rate limit, and the dedupe key counts that visitor once per hour; forged post ids are dropped by the flush `JOIN "Posts"` |
| Data at 100×: feed page of 50 posts, 200M reaction rows | Two grouped reads: counts by primary key on `ReactionCounts` and "my reactions" by the unique index with `UserId`; no `count(*)` over `Reactions` |
| Twice / parallel: viral post at 2,000 likes per second | Lock waits on its `ReactionCounts` row show in monitoring; that target moves to slot rows (Advanced); unique key still guarantees one like per user |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ReactionInput = z.object({ Kind: z.enum(["Like", "Love", "Laugh", "Sad", "Angry"]).nullable() })
type TKind = NonNullable<z.infer<typeof ReactionInput>["Kind"]>

async function MoveCounts(Tx: TTx, TenantId: string, TargetType: string, TargetId: string, Moves: [TKind, 1 | -1][]) {
  for (const [Kind, Delta] of Moves.toSorted((A, B) => A[0].localeCompare(B[0]))) {
    if (Delta === 1) {
      await Tx.insert(ReactionCounts).values({ TenantId, TargetType, TargetId, Kind, Count: 1 })
        .onConflictDoUpdate({ target: [ReactionCounts.TenantId, ReactionCounts.TargetType, ReactionCounts.TargetId, ReactionCounts.Kind], set: { Count: sql`${ReactionCounts.Count} + 1` } })
      continue
    }
    const Done = await Tx.update(ReactionCounts).set({ Count: sql`${ReactionCounts.Count} - 1` })
      .where(and(eq(ReactionCounts.TenantId, TenantId), eq(ReactionCounts.TargetType, TargetType), eq(ReactionCounts.TargetId, TargetId), eq(ReactionCounts.Kind, Kind), gt(ReactionCounts.Count, 0)))
      .returning({ Count: ReactionCounts.Count })
    if (Done.length === 0) Logger.warn({ TenantId, TargetType, TargetId, Kind }, "reaction count drift")
  }
}

export async function SetReaction(Ctx: TCtx, TargetType: TTargetType, TargetId: string, Input: unknown) {
  const { Kind } = ReactionInput.parse(Input)
  return Db.transaction(async (Tx) => {
    const Target = await LoadVisibleTarget(Tx, Ctx, TargetType, TargetId)
    if (!Target) throw new AppError("CONTENT_NOT_FOUND", 404)
    const Key = and(eq(Reactions.TenantId, Ctx.TenantId), eq(Reactions.TargetType, TargetType), eq(Reactions.TargetId, TargetId), eq(Reactions.UserId, Ctx.UserId))
    if (Kind) {
      const [New] = await Tx.insert(Reactions)
        .values({ TenantId: Ctx.TenantId, TargetType, TargetId, UserId: Ctx.UserId, Kind, Counted: IsTrusted(Ctx) })
        .onConflictDoNothing({ target: [Reactions.TenantId, Reactions.TargetType, Reactions.TargetId, Reactions.UserId] })
        .returning({ Counted: Reactions.Counted })
      if (New) {
        if (New.Counted) await MoveCounts(Tx, Ctx.TenantId, TargetType, TargetId, [[Kind, 1]])
        if (Target.AuthorId !== Ctx.UserId) await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "Notify.Reaction", Data: { TargetType, TargetId, ActorId: Ctx.UserId }, DedupeKey: `Reaction:${TargetType}:${TargetId}:${Ctx.UserId}` }])
        return { Kind }
      }
    }
    const [Old] = await Tx.select({ Kind: Reactions.Kind, Counted: Reactions.Counted }).from(Reactions).where(Key).for("update")
    if (!Old) return { Kind: null }
    if (Old.Kind === Kind) return { Kind }
    if (Kind === null) await Tx.delete(Reactions).where(Key)
    else await Tx.update(Reactions).set({ Kind, UpdatedAt: new Date() }).where(Key)
    if (Old.Counted) await MoveCounts(Tx, Ctx.TenantId, TargetType, TargetId, Kind ? [[Old.Kind, -1], [Kind, 1]] : [[Old.Kind, -1]])
    return { Kind }
  })
}
```

`LoadVisibleTarget` loads the post or comment through the tenant filter, the moderation filter and the block check in one query. The row is locked before the decision, so a parallel request either committed first (and this one sees its result) or waits; when an insert lost the race and the winner's row was then removed, the call returns the current state (`Kind: null`). `IsTrusted` reads account age, phone verification and fraud flags from `Ctx.User`. Votes use the same shape with `Kind` `Up`/`Down`, plus the target's own `Score` column moved in the same transaction when lists sort by score (`domains/content/forums-q-and-a.md`).

Other stacks: Redis sets per target (`SADD`) are a cache of who reacted, never the source of truth; Laravel `firstOrCreate` races without the unique index.

## Verify

- [ ] `[M]` 50 parallel likes from one user leave one row and count +1; 50 parallel likes from 50 users give +50.
- [ ] `[M]` Unliking twice leaves the count at its previous value; it never goes below 0.
- [ ] `[S]` A reaction from a 1-day-old account shows as the user's own but leaves `ReactionCounts` unchanged; the promotion job adds it after trust.
- [ ] `[S]` Like, unlike, like produces exactly one notification.
- [ ] `[S]` The reconcile job run twice in a row reports no drift the second time.
- [ ] `[A]` A load test at 2,000 likes/s on one post after moving it to slot rows shows no lock-wait alerts.

## Pitfalls

- **`SET "Likes" = "Likes" + 1` on every request** → double taps and retries inflate counts → move only on a real row change.
- **Counting `count(*)` from `Reactions` per item on the feed** → the slowest query on the busiest page → stored counts read in one grouped query.
- **`UPDATE "Posts" SET "Views" = "Views" + 1` per view** → every reader waits on one row → Redis buffer plus `PostStats` flush.
- **Deleting fake votes one by one by hand** → counts drift → flip `Counted` with `RETURNING` and one grouped decrement.

## Related

`quality/performance/hot-rows-contention.md` · `backend/data/denormalised-counters.md` · `domains/content/ugc-moderation.md` · `domains/content/report-block-users.md` · `domains/content/forums-q-and-a.md` · `backend/reliability/rate-limit.md` · `security/business-logic-abuse.md` · `frontend/optimistic-ui.md`
