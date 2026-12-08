# Omnichannel support inbox

- **Situation:** "كل الرسايل في مكان واحد": email, WhatsApp, Facebook Messenger, Instagram DMs, live chat, web forms and calls landing in one agent inbox; replying on the channel the customer used; one customer writing on WhatsApp and email about the same problem; "the reply went by email but the customer only uses WhatsApp"; a disconnected Facebook page; recognising the customer across channels.
- **Skip when:** one channel only (use its playbook with `domains/support/helpdesk-tickets.md`). Sales chats owned by reps: `domains/crm/whatsapp-sales-inbox.md`. Transport details per channel: `domains/messaging/whatsapp.md`, `domains/messaging/inbound-email.md`, `domains/support/live-chat-widget.md`.
- **Decision:** every channel is a `Channels` row (kind, our connection, team) and every inbound message goes through a channel adapter into one normalised shape, deduped on `(TenantId, ChannelId, ExternalMessageId)`, attached to the open ticket for that channel's thread or a new one; the customer is resolved through `ContactIdentifiers` (E.164 phone, normalised email, page-scoped social ids) and never across tenants; replies leave on the ticket's reply channel by default and every send re-checks that channel's own rules (24-hour windows, templates, email threading) at send time; tickets from different channels for one contact are suggested for merge, never merged automatically. Names and defaults apply when the project has none; the owner's channel list wins. Tenant from our channel row, dedupe, send-time channel rules and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Email plus one chat channel into the helpdesk |
| Standard | WhatsApp, Messenger, Instagram, chat, forms and calls; contact matching; channel switching; channel health |
| Advanced | Many pages and numbers per tenant, brand-specific channels, channel-level SLAs and staffing, bots per channel |

## Rules

### Minimum — always, never cut

- `Channels(TenantId, Id, Kind, ConnectionId, ExternalAddress, TeamId, Status)`; the tenant of an inbound event comes from matching `ExternalAddress` (email domain address, `phone_number_id`, page id) to this table, never from the payload (`integrations/per-tenant-connections-credentials.md`).
- Each webhook is verified by its provider's rule and recorded in `ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)` before processing (`security/incoming-webhook-verification.md`); messages are unique on `(TenantId, ChannelId, ExternalMessageId)`.
- Tickets carry `ChannelId`, `ExternalThreadKey`, `ContactId` and `ReplyChannelId`; `ContactId` is the CRM contact every channel resolves to, while `RequesterId` of `helpdesk-tickets.md` stays the portal login (a portal user is linked to one contact), so customer reads keep filtering by `RequesterId`; one open ticket per `(TenantId, ChannelId, ExternalThreadKey)` (partial unique on open statuses).
- All inbound text is stored as plain text or sanitised HTML (`security/xss-user-content.md`); attachments are copied to our storage and scanned before agents open them.
- Agents see tickets of their teams only; another team's or tenant's ticket id → `404`.

### Standard — adds

- Normalised inbound: `{ ChannelId, ExternalMessageId, ExternalThreadKey, Sender: { Kind, Value }, Body, Attachments, SentAt }`. Thread keys: email uses the reply token, then `In-Reply-To` (`domains/messaging/inbound-email.md`); WhatsApp the sender's phone; Messenger and Instagram the page-scoped sender id; chat the conversation id.
- Contact resolution: phone through `NormalizePhone`, email lower-cased, Messenger and Instagram ids stored as `<PageId>:<Id>` because they are page-scoped. One match links; none creates a contact with that identifier; several (a shared number) links none and asks the agent.
- Identity strength: a social id or a chat visitor is "unverified" until linked by the customer's own verified action; an email whose SPF/DKIM/DMARC result (from the inbound provider) failed is linked but flagged, since `From` is forgeable (`security/email-spoofing-spf-dkim-dmarc.md`). Agents see the flag and do not share account details on unverified identities.
- Reply channel = the channel of the customer's last public message. An agent may choose another channel the contact has an identifier on; the send then follows that channel's rules: WhatsApp outside 24 hours needs an approved template (`409 WHATSAPP_WINDOW_CLOSED` for free text); Messenger and Instagram allow standard replies within 24 hours and later only under Meta's human-agent policy (confirm the current window and tag rules); email always allowed.
- Sends are rows queued in the reply transaction and delivered by jobs after commit; the job claims a row with `UPDATE … SET "Status" = 'Sending' WHERE "Status" = 'Queued'` before the provider call (WhatsApp and Meta APIs have no idempotency key; email passes the message id where the provider accepts one), so a retried job never sends twice; status updates (`sent`, `delivered`, `read`, `failed`) only move forward; a `failed` send shows on the message with the reason.
- Same contact, open tickets on two channels within 24 hours: the inbox shows "possible duplicate" on both; an agent merges with the helpdesk merge (`MergedIntoId`), and replies then go to the target ticket's reply channel.
- Channel health: an auth error from a provider sets the channel `NeedsAttention`, notifies admins once, keeps outbound rows queued, and shows a banner on its tickets; reconnecting resumes sending, and channels with a backfill API fetch what was missed.
- Routing uses the channel's team and channel class (live chat versus asynchronous) from `domains/support/ticket-routing.md`.

### Advanced — adds

- Per-channel SLA targets through policy conditions on `Channel` (`domains/support/sla-policies.md`).
- Brand-specific channels: several Facebook pages and WhatsApp numbers per tenant, each with its own signature and templates.
- Bot first per channel with handover that keeps the thread (`ai/chatbots.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The same WhatsApp message delivered 3 times | One `ProcessedWebhooks` row and one message; the ticket is not touched twice |
| Customer writes on WhatsApp, then emails about the same order an hour later | Two tickets on one contact, both flagged "possible duplicate"; an agent merges; no automatic merge |
| Messenger sender id `123` on page A and `123` on page B | Different identifiers (`A:123`, `B:123`); never treated as the same person |
| Email claims to be from a known customer but DMARC fails | Linked to the contact with an "unverified sender" flag; the agent sees the warning |
| Agent replies on WhatsApp 30 hours after the customer's last message | `409 WHATSAPP_WINDOW_CLOSED`; templates offered; email reply still possible if the contact has one |
| Facebook page token revoked while 40 replies are queued | Channel `NeedsAttention`, replies stay queued, admins notified once; after reconnect they send in order |
| Inbound event for a page or number no tenant has connected | `200` to the provider, anomaly logged, no ticket |
| An agent opens a ticket id of another team or tenant | `404` |
| Old tickets imported from a previous helpdesk with no channel | `ChannelId` set to an `Imported` channel; replies are allowed only by email, if the contact has one |
| Data at 100×: 200k inbound messages a day across 50 channels | Webhook path is verify, one insert, one job; ticket lookup by the partial unique thread index; contact lookup by unique identifier index; inbox lists read `(TenantId, TeamId, Status, LastMessageAt)` with keyset paging |
| Twice / parallel: two messages from a new customer arrive in the same second | The partial unique open-ticket index lets one insert win; the other finds that ticket and appends; the contact insert is guarded by the identifier unique index the same way |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TInbound = { ChannelId: string; ExternalMessageId: string; ExternalThreadKey: string; Sender: { Kind: string; Value: string }; Body: string; SentAt: Date }

export async function IngestInbound(TenantId: string, M: TInbound) {
  return db.transaction(async (Tx) => {
    const ContactId = await ResolveContact(Tx, TenantId, M.Sender)
    const OpenThread = and(eq(Tickets.TenantId, TenantId), eq(Tickets.ChannelId, M.ChannelId), eq(Tickets.ExternalThreadKey, M.ExternalThreadKey), inArray(Tickets.Status, ["New", "Open", "Pending", "Solved"]))
    const FindOpen = () => Tx.select({ Id: Tickets.Id }).from(Tickets).where(OpenThread).for("update")
    let [Ticket] = await FindOpen()
    if (!Ticket) {
      const TicketNo = await NextNumber(Tx, TenantId, "Ticket", M.SentAt.getUTCFullYear())
      await Tx.insert(Tickets).values({
        TenantId, ChannelId: M.ChannelId, ExternalThreadKey: M.ExternalThreadKey, ReplyChannelId: M.ChannelId, ContactId, Status: "New", Number: TicketNo,
      }).onConflictDoNothing({ target: [Tickets.TenantId, Tickets.ChannelId, Tickets.ExternalThreadKey], where: sql`"Status" IN ('New', 'Open', 'Pending', 'Solved')` })
      ;[Ticket] = await FindOpen()
    }
    const [Msg] = await Tx.insert(TicketMessages).values({
      TenantId, TicketId: Ticket.Id, ChannelId: M.ChannelId, ExternalMessageId: M.ExternalMessageId,
      AuthorKind: "Customer", Visibility: "Public", Body: M.Body.slice(0, 20_000), SentAt: M.SentAt,
    }).onConflictDoNothing({ target: [TicketMessages.TenantId, TicketMessages.ChannelId, TicketMessages.ExternalMessageId] }).returning({ Id: TicketMessages.Id })
    if (!Msg) return null
    await Tx.update(Tickets).set({ ReplyChannelId: M.ChannelId, LastMessageAt: M.SentAt, Status: sql`CASE WHEN ${Tickets.Status} IN ('Pending', 'Solved') THEN 'Open' ELSE ${Tickets.Status} END` })
      .where(and(eq(Tickets.TenantId, TenantId), eq(Tickets.Id, Ticket.Id)))
    await Enqueue(Tx, TenantId, "Tickets.AfterInbound", { TicketId: Ticket.Id, MessageId: Msg.Id })
    return Msg.Id
  })
}
```

The adapter job calls this after the channel row gave the tenant. The counter row is touched only when no open ticket exists, so appending to a busy thread never waits on the tenant's ticket counter; when two first messages race, the loser's number is a gap, which `ids-and-numbers.md` accepts. The year passed to `NextNumber` should be the tenant-zone year (`TenantYear`) where the project numbers by local year. The customer's reply to a `Solved` ticket reopens it; reopen windows and follow-up tickets for `Closed` ones follow `helpdesk-tickets.md`. `Tickets.AfterInbound` runs routing, SLA clocks and the duplicate-across-channels hint.

## Verify

- [ ] `[M]` Replaying any channel's webhook 3 times creates one message.
- [ ] `[M]` An inbound event for an unconnected page creates nothing.
- [ ] `[S]` A Messenger id on two pages resolves to two identifiers.
- [ ] `[S]` A WhatsApp reply after 24 hours is refused with `409 WHATSAPP_WINDOW_CLOSED` and nothing reaches the provider.
- [ ] `[S]` Revoking a page token turns the channel `NeedsAttention` and holds its replies.
- [ ] `[A]` A per-channel SLA policy applies to tickets from that channel only.

## Pitfalls

- **Matching customers across tenants or by display name** → strangers' tickets merged → identifiers per tenant, exact match.
- **Treating page-scoped social ids as global** → two different people fused → prefix with the page id.
- **Checking channel rules when the agent opens the composer** → replies fail later or break Meta policy → check at send.
- **Auto-merging tickets of one contact across channels** → separate issues lost in one thread → suggest, agent merges.

## Related

`domains/support/helpdesk-tickets.md` · `domains/messaging/whatsapp.md` · `domains/messaging/inbound-email.md` · `domains/support/live-chat-widget.md` · `domains/support/ticket-routing.md` · `domains/crm/contacts-dedup.md`
