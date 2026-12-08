# Polls and voting

- **Situation:** a poll inside a post or group ("which day suits you?"), single or multiple choice, results hidden until you vote or until it closes, a closing time, changing your vote, live polls during a show or a match with thousands of votes a second; "the percentages add up to 101%", "one person voted 300 times", "people voted after it closed", "the creator edited the options after people voted".
- **Skip when:** questionnaires with many questions, conditional logic and exports (`domains/content/surveys-forms.md`); likes and up/down votes on content (`domains/content/reactions-counters.md`); legally binding elections (union, club board, shareholders): they need a dedicated audited system and the owner's lawyer, not a poll feature.
- **Decision:** each voter has one `PollBallots` row unique per `(TenantId, PollId, UserId)` whose upsert serialises that voter's parallel requests, with the chosen options in `PollBallotChoices`; option tallies on `PollOptions.VoteCount` move by the difference between the old and new choices in the same transaction; the open window is checked inside the voting statement (`OpensAt <= now() < ClosesAt`), never by a job; options are frozen once the first ballot exists; results are served by the server only when the poll's visibility rule allows. Defaults, limits and codes apply when the project has none; the owner's rules win. Tenant filter, one ballot per voter, the in-statement window and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Signed-in users, single choice, fixed close time, results after voting |
| Standard | Multiple choice, change of vote, hidden results modes, trust rules, Cairo-day close times |
| Advanced | Live polls above ~100 votes/s, public signed-out voting, fraud review of vote bursts |

## Rules

### Minimum — always, never cut

- Voting requires a signed-in user who can see the poll's parent post (tenant, visibility, blocks) → else `404 POLL_NOT_FOUND`.
- `PollOptions(Id, TenantId, PollId, Label, Position, VoteCount bigint CHECK >= 0)`; votes reference option ids, never labels or positions.
- 2–10 options, each label 1–100 characters; a ballot's option ids must all belong to the poll, be distinct and number at most `MaxChoices` → else `400 VALIDATION_FAILED`.
- The window check is in the SQL of the vote: a vote whose transaction starts at or after `ClosesAt` → `409 POLL_CLOSED`; before `OpensAt` → `409 POLL_NOT_OPEN`.
- Editing options or `MaxChoices` after the first ballot → `409 POLL_HAS_VOTES`; the creator may only close early or extend the close time.
- Results endpoint enforces `ResultsVisibility` (`AfterVote` default, `Always`, `AfterClose`); hidden results return no counts at all, not zeros.

### Standard — adds

- `PollBallots(Id, TenantId, PollId, UserId, Counted, CreatedAt, UpdatedAt)` and `PollBallotChoices(TenantId, BallotId, OptionId)` with primary key `(TenantId, BallotId, OptionId)`; changing a vote is allowed until close unless `AllowChange = false` → `409 ALREADY_VOTED`.
- Tally moves: options removed from the ballot −1, added +1, unchanged untouched; option rows updated in id order; `Polls.BallotCount` +1 only on a new counted ballot.
- Trust: ballots from accounts younger than 7 days or under a fraud flag are stored with `Counted = false` and excluded from tallies, as in `reactions-counters.md`; the voter still sees their own choice; the promotion job adds them later.
- Close times: the creator's local time is converted in the tenant zone (`Africa/Cairo` default, DST-aware, `backend/data/time-zones.md`); "closes end of Thursday" stores the start of Friday from `DayBounds`, never `23:59:59`.
- Percentages are computed on the server with the largest-remainder method so they sum to exactly 100; with zero counted ballots every option shows 0% and no division happens.
- Anonymous by default: the creator sees counts only; a poll with `ShowVoters = true` says so before voting and cannot switch from anonymous to visible once ballots exist (`409 POLL_HAS_VOTES`).
- Closing early sets `ClosesAt = now()` with a guarded update; extending a closed poll is refused (`409 POLL_CLOSED`) so results do not move after people saw them final.
- Rate limit ballot changes per user (default 10 per minute → `429 RATE_LIMITED`).

### Advanced — adds

- Live polls above ~100 votes/s on one option: tallies move to 16 slot rows per option or a Redis buffer flushed every few seconds (`quality/performance/hot-rows-contention.md`); ballots stay rows with the unique key, so the exact count can always be recomputed.
- Signed-out voting (embedded public polls): one ballot per signed device cookie plus per-IP limits, results labelled "unverified"; never used for anything with a prize.
- Vote bursts from one network or a cluster of new devices are flagged for review and can be excluded by flipping `Counted` with a grouped decrement and an audit row.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same user taps an option twice quickly | The ballot upsert serialises both; one ballot, the option +1 once |
| User changes from A to B, then B to A | Each change moves only the difference; A and B end where they started +1 for A |
| Multi-choice poll with `MaxChoices = 2` and 3 ids sent, or a duplicated id | Duplicates removed first; 3 distinct ids → `400 VALIDATION_FAILED` (`Code: "too_big"` on `OptionIds`) |
| Option id from another poll or another tenant | `400 VALIDATION_FAILED` (`Code: "invalid_option"`); no tally moves |
| Vote sent at 20:00:00.200 Cairo for a poll closing at 20:00 | Transaction started after `ClosesAt` → `409 POLL_CLOSED` |
| Poll set to close "end of 2026-10-29" on the night Cairo leaves summer time | `ClosesAt` = start of 2026-10-30 in `Africa/Cairo` from the time zone database, never a fixed +03:00 |
| Creator edits an option label after 40 votes | `409 POLL_HAS_VOTES` |
| Three options at 1/3 each | Shown 34%, 33%, 33% (largest remainder, ties by position); sum 100 |
| Attacker requests results of an `AfterClose` poll before closing | Response has the poll and the user's own choice, no counts |
| Attacker: 300 new accounts vote for one option | Stored with `Counted = false`; tallies unchanged; promoted later only if not flagged |
| Data at 100×: live poll, 5,000 votes/s | Ballot rows by unique key; tallies in slot rows or buffered; results read in one statement over the option slots |
| Twice / parallel: creator closes the poll while 200 votes are in flight | Votes whose statement ran before the close committed count; later ones get `409 POLL_CLOSED`; tallies equal the counted ballots |

## Example — Standard, Bun + Hono + Drizzle

```ts
const BallotInput = z.object({ OptionIds: z.array(z.uuid()).min(1).max(10) })

export async function CastBallot(Ctx: TCtx, PollId: string, Input: unknown) {
  const Wanted = [...new Set(BallotInput.parse(Input).OptionIds)].toSorted()
  return Db.transaction(async (Tx) => {
    const [Poll] = await Tx.select({ MaxChoices: Polls.MaxChoices, AllowChange: Polls.AllowChange, Open: sql<boolean>`${Polls.OpensAt} <= now() AND now() < ${Polls.ClosesAt}`, Early: sql<boolean>`now() < ${Polls.OpensAt}` })
      .from(Polls).where(and(eq(Polls.TenantId, Ctx.TenantId), eq(Polls.Id, PollId), VisiblePoll(Ctx)))
    if (!Poll) throw new AppError("POLL_NOT_FOUND", 404)
    if (!Poll.Open) throw new AppError(Poll.Early ? "POLL_NOT_OPEN" : "POLL_CLOSED", 409)
    if (Wanted.length > Poll.MaxChoices) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OptionIds", Code: "too_big", Params: { Max: Poll.MaxChoices } }])
    const Valid = await Tx.select({ Id: PollOptions.Id }).from(PollOptions)
      .where(and(eq(PollOptions.TenantId, Ctx.TenantId), eq(PollOptions.PollId, PollId), inArray(PollOptions.Id, Wanted)))
    if (Valid.length !== Wanted.length) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "OptionIds", Code: "invalid_option" }])
    const [Ballot] = await Tx.insert(PollBallots).values({ TenantId: Ctx.TenantId, PollId, UserId: Ctx.UserId, Counted: IsTrusted(Ctx) })
      .onConflictDoUpdate({ target: [PollBallots.TenantId, PollBallots.PollId, PollBallots.UserId], set: { UpdatedAt: sql`now()` } })
      .returning({ Id: PollBallots.Id, Counted: PollBallots.Counted, Inserted: sql<boolean>`xmax = 0` })
    if (!Ballot.Inserted && !Poll.AllowChange) throw new AppError("ALREADY_VOTED", 409)
    const Old = (await Tx.delete(PollBallotChoices).where(and(eq(PollBallotChoices.TenantId, Ctx.TenantId), eq(PollBallotChoices.BallotId, Ballot.Id))).returning({ OptionId: PollBallotChoices.OptionId })).map((R) => R.OptionId)
    await Tx.insert(PollBallotChoices).values(Wanted.map((OptionId) => ({ TenantId: Ctx.TenantId, BallotId: Ballot.Id, OptionId })))
    if (!Ballot.Counted) return { OptionIds: Wanted }
    const Moves = [...Old.filter((Id) => !Wanted.includes(Id)).map((Id) => [Id, -1] as const), ...Wanted.filter((Id) => !Old.includes(Id)).map((Id) => [Id, 1] as const)]
    for (const [OptionId, Delta] of Moves.toSorted((A, B) => A[0].localeCompare(B[0])))
      await Tx.update(PollOptions).set({ VoteCount: sql`${PollOptions.VoteCount} + ${Delta}` })
        .where(and(eq(PollOptions.TenantId, Ctx.TenantId), eq(PollOptions.Id, OptionId)))
    if (Ballot.Inserted) await Tx.update(Polls).set({ BallotCount: sql`${Polls.BallotCount} + 1` }).where(and(eq(Polls.TenantId, Ctx.TenantId), eq(Polls.Id, PollId)))
    return { OptionIds: Wanted }
  })
}

export function Percentages(Counts: number[]) {
  const Total = Counts.reduce((S, C) => S + C, 0)
  if (Total === 0) return Counts.map(() => 0)
  const Raw = Counts.map((C, I) => ({ I, Floor: Math.floor((C * 100) / Total), Rest: (C * 100) % Total }))
  let Left = 100 - Raw.reduce((S, R) => S + R.Floor, 0)
  for (const R of Raw.toSorted((A, B) => B.Rest - A.Rest || A.I - B.I)) if (Left-- > 0) R.Floor += 1
  return Raw.map((R) => R.Floor)
}
```

The ballot upsert takes the row lock for this voter, so their parallel requests run one after another and the second sees the first's choices in `Old`. `xmax = 0` is true only for a fresh insert. A throw after the upsert rolls the `UpdatedAt` touch back. `VisiblePoll` adds the parent-post visibility and block conditions. The window uses `now()`, the transaction start, so the decision is the database clock's, never the client's.

Other stacks: a poll widget from a SaaS keeps its own tallies; still enforce sign-in and the close time on our side if results matter.

## Verify

- [ ] `[M]` 50 parallel ballots from one user leave one ballot and each option's `VoteCount` equal to its counted choices.
- [ ] `[M]` A vote after `ClosesAt` returns `409 POLL_CLOSED`; an option id from another poll returns `400`.
- [ ] `[S]` `Percentages([1, 1, 1])` is `[34, 33, 33]`; `Percentages([0, 0])` is `[0, 0]`.
- [ ] `[S]` Changing A → B → A leaves tallies equal to `SELECT count(*)` over counted choices.
- [ ] `[S]` A poll closing "end of the day" on a DST change date closes at local midnight.
- [ ] `[A]` A load test at 5,000 votes/s on one option shows no lock-wait alerts and exact recomputed totals.

## Pitfalls

- **One vote row per click with no unique ballot** → ballot stuffing by double clicks and scripts → unique ballot per voter.
- **A cron job that flips polls to closed** → votes accepted until it runs → window checked in the vote statement.
- **Rounding each percentage on its own** → 101% or 99% → largest remainder.
- **Editable options after votes** → votes counted for a different answer → freeze at the first ballot.

## Related

`domains/content/reactions-counters.md` · `domains/content/surveys-forms.md` · `quality/performance/hot-rows-contention.md` · `backend/data/time-zones.md` · `backend/data/concurrency.md` · `domains/content/report-block-users.md` · `security/business-logic-abuse.md`
