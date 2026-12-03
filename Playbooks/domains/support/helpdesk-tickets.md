# Support tickets (helpdesk)

- **Situation:** customers open support tickets from the web, email or WhatsApp; agents reply, add internal notes, assign, merge duplicates; first-response and resolution SLA; "the customer saw our internal note", "the ticket reopened by itself", "two agents answered the same customer".
- **Skip when:** maintenance tickets tied to units, technicians and costs (`domains/real-estate/maintenance-requests.md`), or a hosted helpdesk owns tickets and we only link to it.
- **Decision:** a ticket is a state machine (`backend/workflows/state-machines.md`) with a per-tenant number from a counter row; every entry on it is a `TicketMessages` row with `Visibility` `Public` or `Internal`, and every customer-facing path (API, email, export) selects `Public` only by a shared query helper; assignment is a guarded claim; SLA due times are stored at creation and on priority change, and only the first public agent reply stops first response. Statuses, windows and codes are defaults when the project has none; the owner's rules and existing code win. Tenant filter, requester ownership in the query and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Web form tickets, a few agents, public replies only |
| Standard | Email and WhatsApp intake, internal notes, assignment, SLA, reopen and merge |
| Advanced | Teams and skills routing, organisations with shared tickets, CSAT, many tenants with their own SLA policies |

## Rules

### Minimum — always, never cut

- `Tickets` carry `RequesterId` (the portal login, null for a ticket opened by an agent or a channel) and `ContactId` (the CRM contact every channel resolves to, `domains/crm/contacts-dedup.md`; a portal user is linked to one contact), as in `domains/support/omnichannel-inbox.md`; agent and CRM views read by `ContactId`.
- Customer reads use `WHERE "RequesterId" = $me` (or the requester's organisation when the tenant enables shared tickets) inside the query; a foreign ticket number or id is `404`.
- Ticket numbers come from the per-tenant counter row of `backend/data/ids-and-numbers.md` (`NextNumber(Tx, TenantId, "Ticket", Year)` on `DocumentCounters`) in the ticket's transaction; unique `(TenantId, Number)`. Gaps after a rollback are accepted; the number is never `MAX()+1`.
- Status changes only through `Transition()` with the allowed-from guard; a generic edit never touches `Status`.
- Message bodies are 1–20,000 characters, HTML sanitised by `security/xss-user-content.md`; attachments via `backend/files/uploads.md`.

### Standard — adds

- `Internal` messages are excluded by one helper `CustomerVisible(TicketMessages)` used by the customer API, email templates, the customer export and the AI summary; a test asserts an internal note never appears in any of them.
- Claim: `UPDATE … SET "AssigneeId" = $me WHERE "Id" = $1 AND "TenantId" = $tenant AND "AssigneeId" IS NULL AND "Status" IN ('New', 'Open', 'Pending')` → no row → `409 TICKET_ALREADY_ASSIGNED`; reassign is a separate permission (`backend/auth/rbac.md`).
- Statuses default to `New → Open → Pending (waiting on customer) → Solved → Closed`; `Pending` pauses the resolution SLA; a customer reply moves `Pending` or `Solved` back to `Open`.
- First response: `FirstRespondedAt` is set once by the first `Public` message from an agent (`WHERE "FirstRespondedAt" IS NULL`); auto-acknowledgements and internal notes never count.
- SLA deadlines in business hours of the tenant zone (`Africa/Cairo` default) are the shared `SlaClocks` rows of `backend/workflows/sla-timers.md` (metrics `FirstResponse` and `Resolution`, paused in `Pending`); its breach job sets `BreachedAt` once.
- Reopen window: a reply to a `Solved` ticket within 7 days reopens it; to a `Closed` one or later creates a follow-up ticket linked by `FollowUpOfId`.
- Email intake and replies use `domains/messaging/inbound-email.md` (reply token per ticket); WhatsApp intake uses `domains/messaging/whatsapp.md`.
- Merge: the source ticket becomes `Merged` with `MergedIntoId`; its messages stay where they are and are shown on the target; replies to the source's token route to the target.

### Advanced — adds

- Routing by team and skill, round-robin among online agents with a cap of open tickets per agent.
- CSAT survey after `Solved`, one answer per ticket (`domains/content/surveys-forms.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer requests `/tickets/1043` that belongs to another customer or tenant | `404`; same body as a number that never existed |
| Agent adds an internal note, then the ticket emails the customer | Email renders `Public` messages only; the note is absent from the email, the customer API and the export |
| Two agents press "Assign to me" at the same time | One guarded update wins; the other gets `409 TICKET_ALREADY_ASSIGNED` with the current assignee |
| Two agents reply to the same ticket within seconds | Both replies are stored and sent; the second agent's composer showed a "someone is replying" warning (`domains/messaging/presence-typing.md`) |
| Two tickets created at the same moment in one tenant | Counter row lock gives 1043 and 1044; never the same number |
| Customer replies 3 days after `Solved` | Ticket back to `Open`; resolution SLA restarts from the stored policy |
| Customer replies to a ticket closed 30 days ago | New ticket with `FollowUpOfId`; the closed ticket stays closed |
| Merge A into B, then someone tries to merge B into A | `409 TICKET_MERGED`: A is already merged, so no merge target can be a merged ticket and no cycle can form |
| Auto-acknowledgement email is sent on creation | `FirstRespondedAt` stays null; only the first public agent reply sets it |
| Customer opens 30 tickets in a minute from the web form | Rate limit per requester and IP → `429`; a duplicate body within 2 minutes returns the existing ticket |
| Data at 100×: 2M tickets, agent view "my open tickets by due time" | `ResolveDueAt` on the ticket is a copy of its `Resolution` clock's `DueAt`, written in the same transaction as every clock change, so the list reads one stored value; partial index `(TenantId, AssigneeId, ResolveDueAt) WHERE "Status" IN ('New','Open','Pending')`; keyset paging; bodies not selected in lists |
| Twice / parallel: web form submitted twice | Unique `(TenantId, RequesterId, ClientRequestId)` → second returns the first ticket with `200` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const CustomerVisible = (T: typeof TicketMessages) => eq(T.Visibility, "Public")

export async function AgentReply(Ctx: TCtx, TicketId: string, Input: unknown) {
  const { Body, Visibility, ClientRequestId } = ReplySchema.parse(Input)
  return Db.transaction(async (Tx) => {
    const [Ticket] = await Tx.select({ Id: Tickets.Id, Status: Tickets.Status }).from(Tickets)
      .where(and(eq(Tickets.Id, TicketId), ForTenant(Tickets))).for("update")
    if (!Ticket) throw new AppError("TICKET_NOT_FOUND", 404)
    if (Ticket.Status === "Merged" || Ticket.Status === "Closed") throw new AppError("INVALID_TRANSITION", 409, { Status: Ticket.Status })
    const [Message] = await Tx.insert(TicketMessages)
      .values({ TenantId: Ctx.TenantId, TicketId, AuthorId: Ctx.UserId, AuthorKind: "Agent", Visibility, Body, ClientRequestId })
      .onConflictDoNothing({ target: [TicketMessages.TenantId, TicketMessages.AuthorId, TicketMessages.ClientRequestId] })
      .returning()
    if (!Message) return { Created: false }
    if (Visibility === "Public") {
      await Tx.update(Tickets).set({ FirstRespondedAt: sql`now()` })
        .where(and(eq(Tickets.Id, TicketId), ForTenant(Tickets), isNull(Tickets.FirstRespondedAt)))
      await Enqueue(Tx, Ctx.TenantId, "Ticket.SendPublicReply", { MessageId: Message.Id })
    }
    return { Created: true, Message }
  })
}

export const CustomerThread = (Ctx: TCtx, TicketId: string, Limit: number) =>
  Db.select({ Id: TicketMessages.Id, Body: TicketMessages.Body, AuthorKind: TicketMessages.AuthorKind, CreatedAt: TicketMessages.CreatedAt })
    .from(TicketMessages)
    .innerJoin(Tickets, and(eq(Tickets.Id, TicketMessages.TicketId), eq(Tickets.TenantId, TicketMessages.TenantId)))
    .where(and(ForTenant(TicketMessages), eq(Tickets.Id, TicketId), eq(Tickets.RequesterId, Ctx.UserId), CustomerVisible(TicketMessages)))
    .orderBy(TicketMessages.CreatedAt, TicketMessages.Id)
    .limit(Limit)
```

The route validates `Limit` at the edge (`z.coerce.number().int().min(1).max(100).default(100)`) and first loads the ticket with the same `RequesterId` filter, so a foreign or unknown id is `404 TICKET_NOT_FOUND`, never an empty list. Older messages page by keyset on `(CreatedAt, Id)`. The ticket row is locked before the status read, so a concurrent close cannot slip between check and insert. The job, enqueued through the outbox helper of `backend/reliability/background-jobs.md`, sends the email from `Public` messages only.

Other stacks: Laravel/Prisma keep the same `Visibility` helper as a global scope for customer queries.

## Verify

- [ ] `[M]` Customer A fetching customer B's ticket gets `404`; a test covers another tenant's number.
- [ ] `[M]` Parallel creation of 50 tickets yields 50 distinct numbers.
- [ ] `[S]` An internal note is absent from the customer API, the notification email and the export.
- [ ] `[S]` Two parallel claims: one `200`, one `409 TICKET_ALREADY_ASSIGNED`.
- [ ] `[A]` Round-robin never gives an agent more than the cap of open tickets.

## Pitfalls

- **Internal notes filtered only in the customer UI** → visible through the API or the email → server-side helper on every customer path.
- **`MAX("Number") + 1`** → duplicate numbers under load → counter row.
- **SLA computed on read from `CreatedAt`** → breaches change when the calendar changes → stored due times.
- **Merging by moving messages** → broken links and audit → `MergedIntoId` and display-time union.

## Related

`backend/workflows/state-machines.md` · `domains/real-estate/maintenance-requests.md` · `domains/messaging/inbound-email.md` · `backend/workflows/comments-mentions.md` · `backend/auth/rbac.md` · `ai/chatbots.md`
