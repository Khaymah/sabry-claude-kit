# Ticket escalations (tiers and teams)

- **Situation:** "حول التذكرة للمستوى التاني", first-line agents escalating to tier 2 specialists, to another team (billing, technical), to engineering as a bug, to a supervisor when the customer asks for a manager; "the specialist asked the customer the same questions again", tickets bouncing between teams, one bug affecting 300 customers, "who escalated this and why".
- **Skip when:** time-based escalation of overdue items ("notify the team lead after 4 hours") is `backend/workflows/reminders-escalations.md`; formal complaints are `domains/crm/complaints.md`; picking the agent inside the new team is `domains/support/ticket-routing.md`.
- **Decision:** an escalation is an explicit agent action that moves a ticket to a higher tier or another team along an allowed path, done by one guarded update on the ticket (`Version` and open status in the `WHERE`) that sets `Tier` and `TeamId`, clears the assignee for routing and writes a `TicketEscalations` row with a reason and a required handover note in the same transaction; the escalating agent stays as a follower, SLA clocks keep running, and engineering escalations link tickets to one external issue whose verified status webhooks add internal notes but never answer the customer. Names, tiers and codes are defaults when the project has none; the owner's paths win. Tenant filter, guarded update, allowed paths and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two tiers, escalate with a reason, history visible |
| Standard | Several teams with allowed paths, handover note, followers, de-escalation, customer-requested escalation, transfer counts |
| Advanced | Engineering issue links shared by many tickets, incident-wide customer updates, escalation analytics per reason and team |

## Rules

### Minimum — always, never cut

- `Tickets` adds `Tier smallint` (1–3) and `Version`; `TicketEscalations(TenantId, Id, TicketId, Kind, FromTier, ToTier, FromTeamId, ToTeamId, ReasonCode, Note, EscalatedBy, ClientRequestId, At)` with unique `(TenantId, EscalatedBy, ClientRequestId)`.
- Escalate = `UPDATE "Tickets" SET "Tier" = $to, "TeamId" = $team, "AssigneeId" = NULL, "Version" = "Version" + 1 WHERE "Id" = $1 AND "TenantId" = $t AND "Version" = $v AND "Status" IN ('New', 'Open', 'Pending') RETURNING`; stale → `409 EDIT_CONFLICT` with the current team and tier; closed or merged → `409 INVALID_TRANSITION`.
- The target team belongs to the tenant (another tenant's → `404`) and the move is on an allowed path `EscalationPaths(TenantId, FromTeamId, ToTeamId)` → else `422 ESCALATION_PATH_NOT_ALLOWED`.
- `ReasonCode` from a tenant list and a handover note of 20–5,000 characters (what was tried, what the customer said, what is needed) → else `400 VALIDATION_FAILED`; the note is saved as an `Internal` message on the ticket.
- The customer sees no internal reason or note; an optional public message from a template ("your request was passed to our specialist team") is sent only if the agent chooses it.

### Standard — adds

- In the same transaction: the escalation row, the internal note, the escalating agent added to `TicketFollowers`, the routing job enqueued (`domains/support/ticket-routing.md`), and a realtime hint to the target team.
- SLA clocks continue unchanged; escalation never restarts or pauses them. A different policy applies only through the audited "re-evaluate SLA" of `domains/support/sla-policies.md`.
- De-escalation (back to a lower tier or the original team) is the same function with `Kind = 'Deescalation'` and its own reason list; it needs the same note.
- Transfers per ticket are counted from escalation rows; above 3 (default) the team lead is notified once, which catches tickets bouncing between teams.
- Customer-requested escalation ("I want a manager"): a portal button or an agent marks `EscalationRequestedAt` once per ticket per 24 hours (`429` above), which routes the ticket to the supervisor queue named by the policy and records `Kind = 'CustomerRequested'`.
- Engineering escalation: creates or links an `ExternalIssues(TenantId, Provider, ExternalKey, Status)` row; the issue is created in Jira or GitHub by a job after commit (`backend/reliability/outbound-calls.md`); many tickets may link one issue through `TicketIssueLinks` unique `(TenantId, TicketId, IssueId)`.
- Issue status webhooks are verified (`security/incoming-webhook-verification.md`) and add an internal note to each linked open ticket; when the issue is resolved, assignees are notified to reply; nothing is sent to customers automatically.
- Permissions: escalating is allowed to the assignee and team leads; moving to a team outside the paths needs `Tickets.EscalateAnywhere`, audited (`backend/auth/rbac.md`).

### Advanced — adds

- Incident updates: an agent sends one approved public update to all open tickets linked to an issue, through a bulk job with a dedupe key per `(TenantId, TicketId, UpdateId)`.
- Escalation analytics: rate per team and reason, time to escalate, and share resolved without returning to tier 1.
- Swarming: a ticket can ask a second team for help as followers without moving ownership.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two agents escalate the same ticket to different teams at once | The first update wins; the second gets `409 EDIT_CONFLICT` with the new team and tier |
| Agent double-clicks "Escalate" | Same `ClientRequestId`: a second call after the first committed returns the first escalation; two at once → the second gets `409 EDIT_CONFLICT` and its retry returns the first; one row, one note |
| Escalating a `Closed` or `Merged` ticket | `409 INVALID_TRANSITION`; nothing written |
| Escalation to a team not on the allowed paths | `422 ESCALATION_PATH_NOT_ALLOWED`; with `Tickets.EscalateAnywhere` it is allowed and audited |
| Escalation with an empty or 5-character handover note | `400 VALIDATION_FAILED` on `Note` |
| Tier 2 team has no available agent | Ticket waits in that team's queue; overflow and manager notice follow `ticket-routing.md`; the first-response clock keeps running |
| Customer presses "talk to a manager" 10 times | First press recorded and routed; the rest within 24 hours → `429 RATE_LIMITED` |
| Forged issue-tracker webhook claiming the bug is fixed | `401`; no notes added |
| Agent posts another tenant's team id as the target | `404` |
| Old tickets with no tier | Migration sets `Tier = 1`; their history shows no escalations, never invented ones |
| Data at 100×: one bug linked to 3,000 open tickets, then resolved | The webhook records once and enqueues; a job adds notes in batches of 500 with `(TenantId, TicketId, IssueEventId)` dedupe; assignees get one digest each, not 3,000 notifications |
| Twice / parallel: the issue webhook is delivered twice | `ProcessedWebhooks` unique key: one set of notes |

## Example — Standard, Bun + Hono + Drizzle

```ts
const EscalateBody = z.object({
  ClientRequestId: z.string().uuid(), Version: z.number().int().min(1),
  ToTeamId: z.string().uuid(), ToTier: z.number().int().min(1).max(3),
  ReasonCode: z.string().min(1).max(50), Note: z.string().trim().min(20).max(5000),
})

export async function EscalateTicket(Ctx: TCtx, TicketId: string, Input: unknown) {
  const B = EscalateBody.parse(Input)
  return db.transaction(async (Tx) => {
    const [Done] = await Tx.select().from(TicketEscalations)
      .where(and(eq(TicketEscalations.TenantId, Ctx.TenantId), eq(TicketEscalations.EscalatedBy, Ctx.UserId), eq(TicketEscalations.ClientRequestId, B.ClientRequestId)))
    if (Done) return Done
    const [Before] = await Tx.select({ TeamId: Tickets.TeamId, Tier: Tickets.Tier }).from(Tickets)
      .where(and(eq(Tickets.TenantId, Ctx.TenantId), eq(Tickets.Id, TicketId), InAgentScope(Tickets, Ctx)))
    if (!Before) throw new AppError("TICKET_NOT_FOUND", 404)
    await AssertEscalationPath(Tx, Ctx, Before.TeamId, B.ToTeamId)
    const [After] = await Tx.update(Tickets)
      .set({ Tier: B.ToTier, TeamId: B.ToTeamId, AssigneeId: null, Version: sql`${Tickets.Version} + 1` })
      .where(and(eq(Tickets.TenantId, Ctx.TenantId), eq(Tickets.Id, TicketId), eq(Tickets.Version, B.Version), inArray(Tickets.Status, ["New", "Open", "Pending"])))
      .returning({ Id: Tickets.Id })
    if (!After) {
      const [Now] = await Tx.select({ Status: Tickets.Status, TeamId: Tickets.TeamId, Tier: Tickets.Tier }).from(Tickets)
        .where(and(eq(Tickets.TenantId, Ctx.TenantId), eq(Tickets.Id, TicketId)))
      if (Now && ["Closed", "Merged", "Solved"].includes(Now.Status)) throw new AppError("INVALID_TRANSITION", 409, { Status: Now.Status })
      throw new AppError("EDIT_CONFLICT", 409, Now)
    }
    const [Row] = await Tx.insert(TicketEscalations).values({
      TenantId: Ctx.TenantId, TicketId, Kind: "Tier", FromTier: Before.Tier, ToTier: B.ToTier, FromTeamId: Before.TeamId, ToTeamId: B.ToTeamId,
      ReasonCode: B.ReasonCode, Note: B.Note, EscalatedBy: Ctx.UserId, ClientRequestId: B.ClientRequestId,
    }).returning()
    await Tx.insert(TicketMessages).values({ TenantId: Ctx.TenantId, TicketId, AuthorId: Ctx.UserId, AuthorKind: "Agent", Visibility: "Internal", Body: B.Note, ClientRequestId: B.ClientRequestId })
    await Tx.insert(TicketFollowers).values({ TenantId: Ctx.TenantId, TicketId, UserId: Ctx.UserId }).onConflictDoNothing()
    await Enqueue(Tx, Ctx.TenantId, "Tickets.Route", { TicketId })
    return Row
  })
}
```

`AssertEscalationPath` loads the target team with the tenant filter (`404` when missing) and checks `EscalationPaths` or the `Tickets.EscalateAnywhere` permission (`422 ESCALATION_PATH_NOT_ALLOWED`). For a parallel double click, the second call fails the `Version` guard with `409 EDIT_CONFLICT` and writes nothing; the client's retry with the same `ClientRequestId` returns the first row. The unique `(TenantId, EscalatedBy, ClientRequestId)` index is the final guard. `InAgentScope` is the helpdesk's team filter for agents.

## Verify

- [ ] `[M]` Parallel escalations of one ticket: one succeeds, the other gets `409 EDIT_CONFLICT`.
- [ ] `[M]` Escalating without a handover note returns `400` and leaves the ticket unchanged.
- [ ] `[S]` After escalation, the first-response and resolution `DueAt` are unchanged.
- [ ] `[S]` A fourth transfer of one ticket notifies the team lead once.
- [ ] `[A]` Resolving a linked issue adds one note per linked ticket and sends nothing to customers.

## Pitfalls

- **Escalation as a plain edit of `TeamId`** → no reason, no note, no history, and a race with the other team → guarded update plus escalation row.
- **No handover note** → the specialist re-asks the customer everything → required internal note.
- **Restarting SLA on escalation** → breaches hidden by moving tickets → clocks keep running.
- **Issue-tracker updates sent to customers automatically** → internal engineering text reaches customers → internal notes, agent replies.

## Related

`domains/support/helpdesk-tickets.md` · `domains/support/ticket-routing.md` · `domains/support/sla-policies.md` · `backend/workflows/reminders-escalations.md` · `domains/crm/complaints.md` · `backend/auth/rbac.md`
