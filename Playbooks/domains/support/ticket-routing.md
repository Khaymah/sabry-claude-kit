# Ticket and chat routing to agents

- **Situation:** "وزع التذاكر على الايجنتس المتاحين", tickets and chats pushed to the next free agent, Arabic tickets to Arabic speakers, billing questions to the billing team, a cap of 3 chats and 25 tickets per agent, "one agent has 40 tickets and another has 2", an agent goes offline holding chats, overflow to a backup team when the queue is long, VIP customers first.
- **Skip when:** the rule engine that picks the team or tags is `backend/workflows/tagging-assignment-rules.md`; agents only pick from a shared queue by hand (the claim in `domains/support/helpdesk-tickets.md` is enough). Sales leads: `domains/crm/lead-assignment.md`.
- **Decision:** routing is two steps: rules set the ticket's team at creation, then a ticket is pushed to one agent of that team who is `Available` (a stored status, not presence), has the required skills and is under their per-channel capacity, chosen least-recently-assigned inside a team-row lock and written with the guarded `"AssigneeId" IS NULL` update; when nobody qualifies the ticket waits in the team queue ordered by priority and SLA due time, and each freed slot pulls the next ticket with `FOR UPDATE SKIP LOCKED`; waiting past a threshold adds the backup team. Names, caps and codes are defaults when the project has none; the owner's rules win. Tenant filter, one assignee per ticket, capacity counted in the database and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One team, round-robin among available agents with a cap |
| Standard | Several teams, skills (language, product), separate chat and ticket capacity, queue pull on free slots, overflow, re-queue on offline |
| Advanced | Many teams and thousands of agents, weighted skills, priority lanes per customer tier, forecasting staffing from queue history |

## Rules

### Minimum — always, never cut

- `AgentStates(TenantId, UserId, Status, StatusChangedAt, LastAssignedAt, MaxTickets, MaxChats)`; `Status` is `Available`, `Busy`, `Away` or `Offline`, set by the agent or by the jobs below; caps are integers 0–200 → else `400 VALIDATION_FAILED`.
- Load is counted in the database from open assigned rows (`Status IN ('New','Open','Pending')` per channel class), never from a counter kept in memory.
- The pick and the write happen in one transaction under a lock on the team row (`SELECT … FROM "Teams" … FOR UPDATE`), then on the chosen agent's `AgentStates` row with a fresh load count (an agent may sit in two teams), and the ticket update is `WHERE "AssigneeId" IS NULL`, so two tickets never take the last slot of one agent and one ticket never gets two agents.
- An agent who is not a member of the ticket's team, is not `Available` or is at the cap is never chosen; no candidate → the ticket stays unassigned in the team queue, visible.
- Team ids in rules and requests belong to the tenant; another tenant's team → `404`.

### Standard — adds

- Skills: `AgentSkills(TenantId, UserId, Skill)` and `TicketSkills(TenantId, TicketId, Skill)` set by rules (language `ar`/`en`, product line); an agent qualifies only with every required skill.
- Capacity per channel class: chats count against `MaxChats` (default 3), tickets (email, form, WhatsApp asynchronous) against `MaxTickets` (default 25); `Pending` tickets count at half weight when the owner wants.
- Push on create and on reopen: a reopened ticket goes back to its previous assignee when they are `Available` and under the cap, otherwise to the queue.
- Pull on a free slot: when an agent becomes `Available`, solves a ticket or ends a chat, a job for that team claims the next queued ticket (`ORDER BY "PriorityRank", "FirstResponseDueAt", "Id" … FOR UPDATE SKIP LOCKED LIMIT 1`) and assigns it to an agent with the same eligibility check.
- Overflow: a ticket unassigned for more than N minutes (default 10 for chats, 60 for tickets) gets the backup team added to its eligible teams once (`OverflowedAt` set by a guarded update), and a manager is notified once.
- Going `Away` or `Offline`: open chats are re-queued at once (a customer is waiting live), each with a history row; tickets stay assigned by default, and a policy can re-queue them after N minutes offline.
- Auto-away: an agent `Available` with no presence heartbeat for 10 minutes (`domains/messaging/presence-typing.md`) is set `Away` by a job, so tickets are not pushed to a closed laptop.
- Manual reassign and "assign to me" remain, through the same guarded update and the `409 TICKET_ALREADY_ASSIGNED` of the helpdesk.
- Every assignment writes `TicketAssignments(TenantId, TicketId, FromUserId, ToUserId, Reason, At)`: `routed`, `pulled`, `overflow`, `requeued_offline`, `manual`.

### Advanced — adds

- Priority lanes: VIP and contract tickets have their own queue order and can preempt only free slots, never take an agent's existing work.
- Weighted skills (a level per skill) with a preference for the best match inside the eligible set.
- Staffing view: arrivals per hour versus handled per agent-hour, per team, from assignment history.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two tickets arrive at the same moment, one agent has one slot left (also when they arrive in two teams the agent belongs to) | The team-row lock, then the agent-row lock and recount, serialise them: the first gets the agent, the second waits in the queue |
| Arabic WhatsApp ticket, only English-skilled agents available | Stays queued; after the overflow time the backup team is added; never given to an agent without the skill |
| Agent closes the laptop with 3 open chats | After 10 minutes without heartbeat the job sets `Away`; the 3 chats are re-queued with history rows |
| Agent sets `Available` while 50 tickets wait | The pull job assigns up to the agent's free capacity, highest priority and earliest due first |
| Agent's cap lowered from 25 to 10 while holding 18 | Keeps the 18; receives nothing until below 10 |
| Ticket reopened, previous agent on leave | Goes to the queue and is routed normally; history shows `routed` |
| A rule names a team id from another tenant | `404` at rule save; routing never reads it |
| Caps of `-1` or `100000` | `400 VALIDATION_FAILED` |
| Old tickets assigned to deactivated agents | A one-off job re-queues their open tickets in batches with `requeued_offline` history |
| Data at 100×: 10,000 new tickets an hour, 1,500 agents in 80 teams | One lock per team, not global; load counts read partial index `("TenantId", "AssigneeId", "Channel") WHERE "Status" IN ('New','Open','Pending')`; the queue reads `("TenantId", "TeamId", "PriorityRank", "FirstResponseDueAt") WHERE "AssigneeId" IS NULL` |
| Twice / parallel: two pull jobs run for the same freed agent | `SKIP LOCKED` hands each a different ticket, and the capacity check inside the team lock stops the second if the slot is gone |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function RouteTicket(Tx: TTx, TenantId: string, TicketId: string, TeamId: string, Channel: "Chat" | "Ticket") {
  await Tx.execute(sql`SELECT 1 FROM "Teams" WHERE "TenantId" = ${TenantId} AND "Id" = ${TeamId} FOR UPDATE`)
  const Cap = Channel === "Chat" ? sql`S."MaxChats"` : sql`S."MaxTickets"`
  const ChannelFilter = Channel === "Chat" ? sql`T."Channel" = 'Chat'` : sql`T."Channel" <> 'Chat'`
  const Load = (User: SQL) => sql`(SELECT count(*) FROM "Tickets" T WHERE T."TenantId" = ${TenantId} AND T."AssigneeId" = ${User}
    AND T."Status" IN ('New', 'Open', 'Pending') AND ${ChannelFilter})`
  const Picked = await Tx.execute<{ UserId: string }>(sql`
    SELECT S."UserId" FROM "AgentStates" S
    JOIN "TeamMembers" M ON M."TenantId" = S."TenantId" AND M."UserId" = S."UserId" AND M."TeamId" = ${TeamId}
    WHERE S."TenantId" = ${TenantId} AND S."Status" = 'Available'
      AND NOT EXISTS (
        SELECT 1 FROM "TicketSkills" K WHERE K."TenantId" = ${TenantId} AND K."TicketId" = ${TicketId}
          AND NOT EXISTS (SELECT 1 FROM "AgentSkills" A WHERE A."TenantId" = ${TenantId} AND A."UserId" = S."UserId" AND A."Skill" = K."Skill"))
      AND ${Load(sql`S."UserId"`)} < ${Cap}
    ORDER BY S."LastAssignedAt" NULLS FIRST, S."UserId"
    LIMIT 1`)
  const UserId = Picked[0]?.UserId
  if (!UserId) return null
  await Tx.execute(sql`SELECT 1 FROM "AgentStates" WHERE "TenantId" = ${TenantId} AND "UserId" = ${UserId} FOR UPDATE`)
  const Fresh = await Tx.execute(sql`SELECT 1 FROM "AgentStates" S WHERE S."TenantId" = ${TenantId} AND S."UserId" = ${UserId} AND S."Status" = 'Available' AND ${Load(sql`S."UserId"`)} < ${Cap}`)
  if (Fresh.length === 0) return null
  const [Done] = await Tx.update(Tickets).set({ AssigneeId: UserId })
    .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, TicketId), isNull(Tickets.AssigneeId)))
    .returning({ Id: Tickets.Id })
  if (!Done) return null
  await Tx.update(AgentStates).set({ LastAssignedAt: sql`clock_timestamp()` })
    .where(and(eq(AgentStates.TenantId, TenantId), eq(AgentStates.UserId, UserId)))
  await Tx.insert(TicketAssignments).values({ TenantId, TicketId, FromUserId: null, ToUserId: UserId, Reason: "routed" })
  return UserId
}
```

Every assignment path for the team (push, pull, manual) takes the same team-row lock first, then the chosen agent's `AgentStates` row lock, and re-counts in a new statement (in READ COMMITTED it sees work committed by another team's routing while it waited), because an agent in two teams is not covered by either team lock alone. Locks are always team then agent, so paths cannot deadlock; a `null` leaves the ticket in the queue for the next pull. The count subquery is capped by the partial index; at very large teams a per-agent load row updated in the same transaction replaces it.

## Verify

- [ ] `[M]` 30 tickets routed in parallel to a team of 3 agents with cap 5: each agent gets 5, 15 wait in the queue.
- [ ] `[S]` A ticket requiring `ar` is never assigned to an agent without that skill.
- [ ] `[S]` An agent going `Away` releases their chats to the queue within one job run.
- [ ] `[S]` Solving a ticket pulls the next highest-priority queued ticket to that agent.
- [ ] `[A]` A VIP ticket is assigned before older normal tickets but never takes an agent above cap.

## Pitfalls

- **Load from a counter in memory or Redis without the database** → caps drift after crashes → count open rows under the team lock.
- **Presence (online dot) as availability** → tickets pushed to agents on a break → stored status plus auto-away.
- **Re-queuing tickets the moment an agent drops** → email tickets bounce between agents on every Wi-Fi blip → re-queue chats now, tickets only by policy.

## Related

`domains/support/helpdesk-tickets.md` · `backend/workflows/tagging-assignment-rules.md` · `domains/support/sla-policies.md` · `domains/support/live-chat-widget.md` · `domains/messaging/presence-typing.md` · `backend/data/concurrency.md`
