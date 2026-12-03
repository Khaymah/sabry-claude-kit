# CSAT surveys after support

- **Situation:** "قيم الخدمة" after a ticket is solved or a chat ends, a 1–5 or happy/unhappy rating with a comment, CSAT per agent and team, "the email scanner rated every ticket 5", "the agent asked for a re-rating", a bad rating that was about the price not the agent, "the customer got three surveys today".
- **Skip when:** relationship NPS sent to customers periodically (`domains/crm/nps-feedback.md`, which defines the shared `SurveySends` and `SurveyResponses` tables used here), or a long survey built by admins (`domains/content/surveys-forms.md`).
- **Decision:** one CSAT request per ticket solve cycle (unique on ticket and cycle), sent by a delayed job that re-checks the ticket is still solved and the requester was not surveyed recently, carrying the solving agent and team frozen at send time; ratings come through a token link that records only on `POST`, through the chat widget with the visitor token, or through WhatsApp buttons on the verified webhook; a rating can be changed until the request expires, low ratings create one follow-up for the team lead, and a manager can exclude a rating from the agent's score (kept in company CSAT) only with a recorded reason. Names, windows and codes are defaults when the project has none; the owner's rules win. Token hashing, one response per request, attribution frozen at send and tenant from the request row are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Email survey after `Solved`, one rating per ticket, CSAT per month |
| Standard | Chat and WhatsApp ratings, throttling, agent and team scores, low-rating follow-up, exclusions with reason |
| Advanced | Sampling for very high volume, rating dimensions (speed, knowledge), comment themes, CSAT goals per team |

## Rules

### Minimum — always, never cut

- Uses `SurveySends` (`Kind = 'CSAT'`, `SubjectType = 'Ticket'`, `SubjectId`, plus `Cycle`, `AgentId`, `TeamId`) and `SurveyResponses` from `domains/crm/nps-feedback.md`; unique `(TenantId, SubjectType, SubjectId, Cycle)` on sends and `(TenantId, SendId)` on responses; the survey goes to the ticket's CRM contact (`Tickets.ContactId`, see `omnichannel-inbox.md`).
- Score is an integer 1–5 (or 1–2 for a two-option scale, set per tenant); comment at most 1,000 characters, plain text → else `400 VALIDATION_FAILED`.
- Token links: 32 random bytes, only the SHA-256 stored, tenant from the send row; unknown token → `404 SURVEY_NOT_FOUND`; `GET` renders the form (a rating in the link only pre-selects), `POST` records, because mail scanners open every link.
- `AgentId` and `TeamId` are copied from the ticket's assignee when the request is created; later reassignment never moves a rating.

### Standard — adds

- On `Solved`, enqueue `Csat.Send` with a delay (default 60 minutes) and `DedupeKey = Csat:<TicketId>:<Cycle>` (`backend/reliability/background-jobs.md`); the handler reloads the ticket and sends only if it is still `Solved` or `Closed` in the same cycle, not spam or merged, and the requester has no CSAT request in the last 7 days (default) and no feedback opt-out (`domains/crm/consent-unsubscribes.md`).
- Channel: the channel of the ticket's last public customer message; email carries the 5 rating links, WhatsApp uses an approved utility template with quick-reply buttons whose replies arrive on the verified webhook, the chat widget asks inside the conversation with the visitor's token.
- A response may change until `ExpiresAt` (default 7 days): upsert on `(TenantId, SendId)`, keeping the first `RespondedAt` and recording the change.
- Score 1–2 (or "unhappy") creates one task for the team lead, unique per response, and an internal note on the ticket; it never reopens the ticket by itself (a customer reply does that).
- Exclusion: a manager with `Csat.Exclude` marks a response `ExcludedFromAgent` with a reason from a list (product or price, policy, wrong ticket); the agent concerned cannot exclude their own ratings (`403 CSAT_SELF_EXCLUSION`); exclusions are audited and still count in company CSAT.
- Scores: CSAT = responses with 4–5 over all responses, in basis points, by `RespondedAt` day in the tenant zone; per agent and team from the frozen columns; minimum 20 responses (default) before a score is shown for one agent.
- Agents see their own ratings and comments but cannot edit or delete them; the customer's comment is plain text everywhere it is shown.
- Public endpoint rate limit per IP (default 30 a minute) → `429 RATE_LIMITED`.

### Advanced — adds

- Sampling: at very high volume, send to a deterministic share of solved tickets (hash of the ticket id), the same share for every agent.
- Extra dimensions (speed, knowledge, tone) as separate optional scores.
- Comment themes by an LLM job, shown as suggestions (`ai/classification-tagging.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The customer's mail scanner opens all five rating links | `GET` only; nothing recorded; the customer's own click and submit records once |
| Ticket solved, then reopened 20 minutes later | The delayed job finds `Open` and sends nothing; the next solve is cycle 2 |
| Customer rates cycle 1, the ticket reopens and is solved again | Cycle 1 rating stays with cycle 1's agent; cycle 2 gets a request only if the 7-day throttle allows |
| Ticket reassigned from Mona to Karim after the request was sent | The rating stays on Mona, the solver at send time |
| Customer rates 1, then 4 an hour later | One response, score 4; the lead's task stays and is marked "score changed" |
| Agent tries to exclude their own 1-star rating | `403 CSAT_SELF_EXCLUSION` |
| Rating link used 10 days later | `410 SURVEY_EXPIRED` |
| Score `6` or `"5;DROP"` | `400 VALIDATION_FAILED` |
| Another tenant's survey token, or a guessed token | `404 SURVEY_NOT_FOUND`, same body |
| Old tickets solved before CSAT existed | No requests are sent retroactively; reports start at the go-live date |
| Data at 100×: 300k solved tickets a month | Delayed jobs, not a sweep of all tickets; `TokenHash` unique index; scores from one grouped query on `(TenantId, RespondedAt)` joined to sends, cached per scope |
| Twice / parallel: the `Solved` transition fires the job twice, or the customer double-submits | Unique `(TenantId, SubjectType, SubjectId, Cycle)` → one request; upsert on `(TenantId, SendId)` → one response |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SendCsat(Job: { data: { TenantId: string; TicketId: string; Cycle: number } }, Now: Date) {
  const { TenantId, TicketId, Cycle } = Job.data
  const Token = randomBytes(32).toString("base64url")
  const Created = await db.transaction(async (Tx) => {
    const [T] = await Tx.select({ Status: Tickets.Status, Cycle: Tickets.SolveCycle, AssigneeId: Tickets.AssigneeId, TeamId: Tickets.TeamId, ContactId: Tickets.ContactId, Channel: Tickets.LastCustomerChannel })
      .from(Tickets).where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, TicketId))).for("update")
    if (!T || T.Cycle !== Cycle || (T.Status !== "Solved" && T.Status !== "Closed")) return null
    const Recent = await Tx.select({ Id: SurveySends.Id }).from(SurveySends)
      .where(and(eq(SurveySends.TenantId, TenantId), eq(SurveySends.Kind, "CSAT"), eq(SurveySends.ContactId, T.ContactId), gt(SurveySends.SentAt, new Date(Now.getTime() - 7 * 86_400_000))))
      .limit(1)
    if (Recent.length) return null
    const [Send] = await Tx.insert(SurveySends).values({
      TenantId, Kind: "CSAT", ContactId: T.ContactId, Channel: T.Channel, TokenHash: createHash("sha256").update(Token).digest("hex"),
      SentAt: Now, ExpiresAt: new Date(Now.getTime() + 7 * 86_400_000), SubjectType: "Ticket", SubjectId: TicketId, Cycle,
      AgentId: T.AssigneeId, TeamId: T.TeamId,
    }).onConflictDoNothing({ target: [SurveySends.TenantId, SurveySends.SubjectType, SurveySends.SubjectId, SurveySends.Cycle] }).returning({ Id: SurveySends.Id })
    if (Send) await Enqueue(Tx, TenantId, "Csat.Deliver", { SendId: Send.Id, TokenEnc: EncryptForJob(Token) })
    return Send ?? null
  })
  return Created
}
```

The 7-day check reads the index `(TenantId, ContactId, Kind, SentAt)`; two tickets of one customer solved in the same second can both pass it, which is accepted (the unique key still allows one request per ticket cycle); where the throttle must be strict, claim a `LastCsatAt` column on the contact with a conditional update, as NPS does. The raw token leaves the transaction only encrypted inside the job payload and is cleared when delivered; consent for feedback is checked in `Csat.Deliver` just before the provider call. The response endpoint is the one of `nps-feedback.md`; for `Kind = 'CSAT'` it creates the low-rating task instead of the detractor task.

## Verify

- [ ] `[M]` `GET` on a rating link records nothing; `POST` records once.
- [ ] `[S]` A ticket reopened before the delay ends receives no survey.
- [ ] `[S]` Reassigning a ticket after the survey keeps the rating on the solver.
- [ ] `[S]` An agent cannot exclude their own rating; a manager's exclusion is audited and leaves company CSAT unchanged.
- [ ] `[A]` The sampled share is the same for every agent within ±2 points over a month.

## Pitfalls

- **Recording the rating on the link click** → scanners rate every ticket → render on `GET`, record on `POST`.
- **Attributing the rating to the current assignee** → scores move with reassignments → freeze agent and team at send.
- **Deleting "unfair" bad ratings** → gamed scores and lost signal → exclusion with reason, kept in company CSAT.

## Related

`domains/crm/nps-feedback.md` · `domains/support/helpdesk-tickets.md` · `domains/support/live-chat-widget.md` · `domains/messaging/whatsapp.md` · `domains/crm/consent-unsubscribes.md` · `backend/reliability/background-jobs.md`
