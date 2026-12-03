# Forums and Q&A

- **Situation:** a community forum with categories and topics, or a Stack Overflow-style Q&A: ask a question, answers, up and down votes, accept an answer, reputation points and badges unlocking privileges, close as duplicate, lock a heated thread, private member-only sections; "he voted up every post of his friend", "reputation jumped by 2,000 overnight", "the accepted answer changed and the points stayed".
- **Skip when:** comments under an article (`domains/content/comment-threads.md`); a support helpdesk where staff answer customers (`domains/support/helpdesk-tickets.md`); badges and streaks without Q&A (`domains/growth/gamification-badges.md`).
- **Decision:** questions and answers are separate tables with stored `Score` moved by the vote rows of `domains/content/reactions-counters.md`; the accepted answer is one column on the question changed by its author under a row lock; reputation is an append-only `ReputationEvents` ledger unique per `(TenantId, SourceType, SourceId, UserId)` whose inserts and deletes move a cached `Reputation` on the profile in the same transaction, so every grant has exactly one reversal path; privileges are thresholds read from `SystemSettings`. Points, thresholds, caps and codes are defaults when the project has none; the owner's rules win. Tenant filter, section permissions on every read, atomic counters and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Categories, topics and replies, newest activity first, moderators lock and move |
| Standard | Q&A with votes, accepted answers, reputation and privileges, duplicates, private sections |
| Advanced | Large public community: serial-vote reversal, community editing with review queues, bounties |

## Rules

### Minimum — always, never cut

- Every read of a section, question or answer filters by the sections the viewer may read (`Visibility = Public`, or membership for private sections); a private section's question id → `404 QUESTION_NOT_FOUND`, also in search, sitemaps and notifications.
- Title 15–150 characters, body 30–30,000, tags 1–5 from the tag list (`domains/content/tags-content-search.md`) → else `400 VALIDATION_FAILED`; bodies sanitised on the server (`security/xss-user-content.md`).
- Locked topics refuse new answers, votes and edits with `409 QUESTION_LOCKED`; content stays readable.
- Topic lists are keyset-paged on `(LastActivityAt DESC, Id DESC)` per section, with `LastActivityAt` moved by `GREATEST` on each new visible answer.
- Moderator actions (lock, move, close, delete) write `ModerationActions` with a reason (`domains/content/ugc-moderation.md`).

### Standard — adds

- Votes: `Up`/`Down` rows as in `reactions-counters.md` with `Score` on the question or answer moved in the same transaction; votes on your own post → `403 SELF_VOTE`; downvoting needs the `DownVote` privilege (default 125 reputation) → `403 PRIVILEGE_REQUIRED`.
- Reputation defaults: answer upvote +10, question upvote +5, downvote received −2, accepted answer +15 to the answerer and +2 to the asker; uncounted votes (new or flagged accounts) grant nothing.
- Each grant is a `ReputationEvents` row keyed by its source (`Vote:<VoteRowId>`, `Accept:<QuestionId>`); removing the vote or changing the acceptance deletes that row with `RETURNING` and moves `Profiles.Reputation` back by exactly its points.
- Vote reputation is capped at 200 per user per Cairo day (`DayBounds` in the tenant zone, `backend/data/time-zones.md`); points over the cap are stored with `Points = 0` so reversal never subtracts what was never added.
- Accepting: only the question's author, any time, one accepted answer; accepting your own answer grants no reputation.
- Answer order: accepted first, then `Score DESC`, then `CreatedAt`, `Id`; the client may switch to newest.
- Close as duplicate: needs a target question that is open and visible to everyone who can see the source; the closed question shows the link and stays indexable only if it has an upvoted answer, else `noindex`.
- A question with an upvoted or accepted answer cannot be deleted by its author → `409 QUESTION_HAS_ANSWERS`; moderators can.
- Edits keep revisions (`backend/data/versioned-records-history.md`) with `Version` checks (`409 EDIT_CONFLICT`).
- "Similar questions" while typing a title: full-text search on the folded title (`backend/data/full-text-search-postgres.md`), top 5, debounced, rate-limited.

### Advanced — adds

- Serial voting: a nightly job finds voters with 10+ votes on one author's posts in 24 hours, flips those votes to `Counted = false` and deletes their reputation events, with an audit row; never instant, so a genuine fan reading a profile is reviewed, not punished at once.
- Community edits by users below the edit privilege enter a review queue claimed by guarded updates.
- Bounties: reputation is escrowed as a negative `ReputationEvents` row at start and awarded or refunded once by the bounty's state machine.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Asker accepts answer A, then switches to B | A's `Accept` events are deleted with `RETURNING` (A's author −15, asker −2), B's inserted (+15, +2); net reputation exact |
| Asker accepts their own answer | Accepted and shown first; no reputation event |
| Answer upvoted and the vote removed 20 times | Each removal deletes the `Vote:<Id>` event; reputation ends where it started |
| User already at today's 200 vote points gets another upvote at 23:50 Cairo | Event stored with `Points = 0`; at 00:00 Cairo the cap resets; removing that vote subtracts 0 |
| User with 40 reputation tries to downvote | `403 PRIVILEGE_REQUIRED`; no row |
| Question in a private section linked as a duplicate target from a public question | `409 DUPLICATE_TARGET_INVALID`; private content never leaks through the duplicate link |
| Attacker opens `/questions/<id>` from a private section or another tenant | `404 QUESTION_NOT_FOUND`; not in search results or the sitemap |
| Answer posted to a locked question | `409 QUESTION_LOCKED` |
| Attacker: 5 sockpuppets upvote one user's 30 answers | New accounts' votes are uncounted and grant nothing; older linked accounts are reversed by the serial-vote job with an audit row |
| Data at 100×: 2M questions, section list sorted by activity | Index `(TenantId, SectionId, LastActivityAt DESC, Id DESC)`; answers by `(TenantId, QuestionId, Score DESC, Id)`; no `count(*)` on lists |
| Twice / parallel: asker clicks accept on A and B in two tabs | The question row is locked; the second accept sees the first's result and moves the events once more; one accepted answer, reputation consistent |
| Twice / parallel: answer upvoted by 100 users at once | 100 vote rows, `Score` +100, 100 events; the author's profile lock serialises the cap check, so reputation rises by exactly 200 (the cap) and the rest are `Points = 0` |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TGrant = { UserId: string; Points: number }

async function GrantReputation(Tx: TTx, TenantId: string, SourceType: string, SourceId: string, Grants: TGrant[]) {
  const Rows = Grants.length === 0 ? [] : await Tx.insert(ReputationEvents)
    .values(Grants.map((G) => ({ TenantId, SourceType, SourceId, UserId: G.UserId, Points: G.Points })))
    .onConflictDoNothing({ target: [ReputationEvents.TenantId, ReputationEvents.SourceType, ReputationEvents.SourceId, ReputationEvents.UserId] })
    .returning({ UserId: ReputationEvents.UserId, Points: ReputationEvents.Points })
  await MoveReputation(Tx, TenantId, Rows, 1)
}

async function ReverseReputation(Tx: TTx, TenantId: string, SourceType: string, SourceId: string) {
  const Rows = await Tx.delete(ReputationEvents)
    .where(and(eq(ReputationEvents.TenantId, TenantId), eq(ReputationEvents.SourceType, SourceType), eq(ReputationEvents.SourceId, SourceId)))
    .returning({ UserId: ReputationEvents.UserId, Points: ReputationEvents.Points })
  await MoveReputation(Tx, TenantId, Rows, -1)
}

async function MoveReputation(Tx: TTx, TenantId: string, Rows: TGrant[], Sign: 1 | -1) {
  for (const R of Rows.toSorted((A, B) => A.UserId.localeCompare(B.UserId))) {
    if (R.Points === 0) continue
    await Tx.update(Profiles).set({ Reputation: sql`${Profiles.Reputation} + ${Sign * R.Points}` })
      .where(and(eq(Profiles.TenantId, TenantId), eq(Profiles.UserId, R.UserId)))
  }
}

export async function AcceptAnswer(Ctx: TCtx, QuestionId: string, AnswerId: string) {
  return Db.transaction(async (Tx) => {
    const [Q] = await Tx.select({ AuthorId: Questions.AuthorId, AcceptedAnswerId: Questions.AcceptedAnswerId, Locked: Questions.IsLocked })
      .from(Questions).where(and(eq(Questions.TenantId, Ctx.TenantId), eq(Questions.Id, QuestionId), ReadableSections(Ctx, Questions.SectionId))).for("update")
    if (!Q) throw new AppError("QUESTION_NOT_FOUND", 404)
    if (Q.AuthorId !== Ctx.UserId) throw new AppError("NOT_QUESTION_AUTHOR", 403)
    if (Q.Locked) throw new AppError("QUESTION_LOCKED", 409)
    const [A] = await Tx.select({ AuthorId: Answers.AuthorId }).from(Answers)
      .where(and(eq(Answers.TenantId, Ctx.TenantId), eq(Answers.QuestionId, QuestionId), eq(Answers.Id, AnswerId), eq(Answers.Status, "Visible")))
    if (!A) throw new AppError("ANSWER_NOT_FOUND", 404)
    if (Q.AcceptedAnswerId === AnswerId) return { AcceptedAnswerId: AnswerId }
    await ReverseReputation(Tx, Ctx.TenantId, "Accept", QuestionId)
    await Tx.update(Questions).set({ AcceptedAnswerId: AnswerId })
      .where(and(eq(Questions.TenantId, Ctx.TenantId), eq(Questions.Id, QuestionId)))
    if (A.AuthorId !== Ctx.UserId) await GrantReputation(Tx, Ctx.TenantId, "Accept", QuestionId, [{ UserId: A.AuthorId, Points: 15 }, { UserId: Ctx.UserId, Points: 2 }])
    return { AcceptedAnswerId: AnswerId }
  })
}
```

`ReadableSections` adds the section-permission condition used by every read. Profiles are updated in user-id order so two transactions touching the same two users never deadlock. Vote grants call `GrantReputation` with `SourceType = "Vote"` and the vote row's id inside the vote's transaction, with points already reduced to fit the Cairo-day cap: the recipient's `Profiles` row is locked first, then today's vote points are summed from `ReputationEvents` by `(TenantId, UserId, CreatedAt)` inside `DayBounds`; deleting the vote calls `ReverseReputation` for that id. A nightly reconcile compares `Profiles.Reputation` with `SUM("Points")` per user.

Other stacks: Discourse or Flarum hosted forums bring trust levels and moderation; integrate by SSO rather than rebuilding them unless Q&A is the product.

## Verify

- [ ] `[M]` A question in a private section returns `404` to a non-member through the API, search and sitemap.
- [ ] `[S]` Accept A, accept B, un-accept: every user's reputation equals `SUM` of their events and matches the start plus the final state.
- [ ] `[S]` 100 parallel upvotes on one answer give `Score` +100 and the author exactly +200 (the default daily cap), with the other 80 events stored as `Points = 0`.
- [ ] `[S]` Points over the daily cap are stored as 0 and reversing them leaves reputation unchanged.
- [ ] `[A]` The serial-vote job reverses a synthetic ring and writes an audit row per reversal.

## Pitfalls

- **`Reputation = Reputation + 10` with no event row** → un-voting cannot reverse exactly and drift is unexplainable → ledger rows, cached sum.
- **Accepted answer as a flag on each answer** → two accepted answers after parallel clicks → one column on the locked question.
- **Daily cap by UTC date** → resets at 02:00 Cairo time (03:00 in summer) → `DayBounds` in the tenant zone.
- **Private sections filtered only in the list UI** → questions readable by id and in search → section filter in every query.

## Related

`domains/content/reactions-counters.md` · `domains/content/comment-threads.md` · `domains/content/tags-content-search.md` · `domains/content/ugc-moderation.md` · `domains/growth/gamification-badges.md` · `backend/data/full-text-search-postgres.md` · `backend/data/time-zones.md` · `backend/data/system-settings-table.md`
