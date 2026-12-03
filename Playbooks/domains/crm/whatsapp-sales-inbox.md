# WhatsApp sales inbox

- **Situation:** "السيلز بيبيعوا على الواتساب", a shared company WhatsApp number answered by several reps from the CRM, chats from Click-to-WhatsApp ads, "the rep left and took the customers on his personal WhatsApp", two reps answering the same customer, following up after the 24-hour window, voice notes, managers reading their team's chats.
- **Skip when:** the transport rules (Cloud API, webhook signature, 24-hour window, templates, media download) are in `domains/messaging/whatsapp.md`; this file is the sales workflow on top. Support conversations across channels: `domains/support/omnichannel-inbox.md`. An AI agent answering first: `ai/whatsapp-ai-agent.md`.
- **Decision:** sales chats run on the company's WhatsApp Business numbers through the Cloud API, never on reps' personal phones; each chat is a `Conversations` row with one open conversation per `(TenantId, ChannelId, ContactPhone)`, owned by one rep through an atomic conditional update (the contact's owner first, otherwise a claim from the team pool); only the assignee sends, every send goes through a job that re-checks the 24-hour window, the template and the contact's consent, and every message is also an activity on the contact. Names and defaults apply when the project has none; the owner's rules win. Tenant and scope filter, one owner per conversation, consent and window checks at send time are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One number, a few reps, manual claim, replies inside the 24-hour window |
| Standard | Ads traffic, auto-assignment to the lead owner, follow-up templates, opt-out keywords, manager visibility by team |
| Advanced | Several numbers per tenant (one per product or region), AI first reply, response-time targets per number, quality-rating guard |

## Rules

### Minimum — always, never cut

- `Conversations(TenantId, Id, ChannelId, ContactPhone, ContactId, TeamId, OwnerId, Status, LastInboundAt, LastMessageAt, Version)`; partial unique `(TenantId, ChannelId, ContactPhone) WHERE "Status" = 'Open'`; `ContactPhone` is the `NormalizePhone` value.
- The tenant comes from the receiving number's connection (`metadata.phone_number_id` → our `Channels` row), never from the payload.
- Claim: `UPDATE … SET "OwnerId" = $me WHERE "Id" = $1 AND "TenantId" = $t AND "OwnerId" IS NULL AND <scope> RETURNING`; taken → `409 CONVERSATION_ALREADY_ASSIGNED`. Only the assignee may send; anyone else → `409 CONVERSATION_NOT_YOURS` until an explicit takeover.
- A rep reads only conversations in their CRM scope (`domains/crm/territories-teams.md`); another team's or tenant's conversation → `404`.
- Message text 1–4,096 characters; rendered as escaped text in the CRM; customer-sent media is copied to our storage per `domains/messaging/whatsapp.md`.

### Standard — adds

- Inbound from a known number (contact identifiers) → the contact's owner if active and in the channel's team, else the channel team's pool; unknown number → new contact plus lead with `Source = 'WhatsApp'`, then `domains/crm/lead-assignment.md`.
- Click-to-WhatsApp ads: the first inbound message's `referral` (ad id, headline, `ctwa_clid`) is stored on the lead's source columns, so ad spend is matched to sales (`integrations/meta-conversions-api.md` for sending results back).
- Takeover by a team lead is a conditional update on `OwnerId = $current`, written to history; the customer sees no change.
- Sending: the API inserts a `WhatsAppMessages` row `Queued` with a client `ClientMessageId` (unique per user) and enqueues; the job checks, at send time, that the sender is still the assignee, the 24-hour window for free text, an approved template otherwise, the contact's consent for the template's purpose (`domains/crm/consent-unsubscribes.md`: marketing templates need marketing consent), then calls the provider after commit.
- A message that is only an opt-out word (`IsStopKeyword` of `domains/messaging/consent-quiet-hours.md`: `stop`, `الغاء`, `وقف` … after `NameKeyV2` folding, so "إلغاء" matches) withdraws WhatsApp marketing consent immediately, cancel queued marketing sends and post a system note to the assignee; the rep can still answer the customer's own questions inside the window.
- Every inbound and outbound message also writes one activity (`Source = 'WhatsApp'`, `ExternalId` = `wamid`) so the timeline and response-time reports see it; the first outbound message by the lead owner sets `FirstContactedAt`.
- Auto-close after N days without messages (default 7); a new inbound opens a new conversation that goes back to the same owner if still eligible.
- Voice notes (common with Egyptian customers) are stored and playable in the inbox; transcription is optional and never replaces the audio.
- Response-time targets for inbound chats use business minutes from `backend/workflows/sla-timers.md`; the first reply by the assignee stops the clock, an auto-reply does not.

### Advanced — adds

- Several numbers per tenant, each with its team, template set and calendar.
- Quality-rating watch per number: on a drop, pause marketing templates on that number and alert (`domains/messaging/whatsapp.md`).
- Using the same number in the WhatsApp Business phone app and the Cloud API at once depends on Meta's current coexistence rules; confirm them before promising it to a client.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Two reps press "Claim" on the same new chat | One update wins; the other gets `409 CONVERSATION_ALREADY_ASSIGNED` |
| A rep who is not the assignee types a reply | `409 CONVERSATION_NOT_YOURS`; nothing queued; the screen offers "request takeover" |
| Rep sends free text 26 hours after the customer's last message | The send job finds the window closed: the message is `Failed` with `WHATSAPP_WINDOW_CLOSED` and the rep is offered the follow-up templates |
| Rep sends a marketing template to a customer who wrote "إلغاء" yesterday | `409 CONSENT_REQUIRED` at the API; the job re-checks too, so a message queued before the opt-out is cancelled |
| Message from the same number arrives on two of the tenant's numbers | Two conversations (one per channel), same contact; both on the contact's timeline |
| Rep deactivated with 120 open chats | Chats move to the team pool in a job, each with a history row; the customer keeps the same number and history |
| A rep opens a conversation id of another team, or another tenant | `404`; no messages returned |
| Old chats imported from exported WhatsApp files | Stored as activities with `Source = 'import'`, never as sendable conversations |
| Data at 100×: 50k inbound messages an hour on one number | Webhook does one insert per message and one job; the inbox list reads `(TenantId, TeamId, Status, LastMessageAt)` with keyset paging; unread counts from conversation columns, not `COUNT(*)` |
| Twice / parallel: the rep double-taps send, or the job is retried | Unique `(TenantId, SenderId, ClientMessageId)` → one row, and the second tap gets the same row back; the job moves the row `Queued → Sending` with a conditional update before calling the provider (the Cloud API has no idempotency key), so a retry finds `Sending` and does not send again |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ClaimConversation(Ctx: TCrmCtx, ConversationId: string) {
  const [Row] = await db.update(Conversations).set({ OwnerId: Ctx.UserId, Version: sql`${Conversations.Version} + 1` })
    .where(and(eq(Conversations.Id, ConversationId), isNull(Conversations.OwnerId), eq(Conversations.Status, "Open"), InCrmScope(Conversations, Ctx.Scope)))
    .returning()
  if (Row) return Row
  const [Current] = await db.select({ OwnerId: Conversations.OwnerId }).from(Conversations)
    .where(and(eq(Conversations.TenantId, Ctx.TenantId), eq(Conversations.Id, ConversationId), InCrmPool(Conversations, Ctx.Scope)))
  if (!Current) throw new AppError("NOT_FOUND", 404)
  throw new AppError("CONVERSATION_ALREADY_ASSIGNED", 409, { OwnerId: Current.OwnerId })
}

const ReplyBody = z.object({ ClientMessageId: z.string().uuid(), Text: z.string().trim().min(1).max(4096) })

export async function QueueReply(Ctx: TCrmCtx, ConversationId: string, Input: unknown) {
  const Body = ReplyBody.parse(Input)
  return db.transaction(async (Tx) => {
    const [Conv] = await Tx.select().from(Conversations)
      .where(and(eq(Conversations.Id, ConversationId), InCrmScope(Conversations, Ctx.Scope))).for("update")
    if (!Conv) throw new AppError("NOT_FOUND", 404)
    if (Conv.OwnerId !== Ctx.UserId) throw new AppError("CONVERSATION_NOT_YOURS", 409)
    if (Conv.Status !== "Open") throw new AppError("INVALID_TRANSITION", 409, { Current: Conv.Status })
    const [Msg] = await Tx.insert(WhatsAppMessages).values({
      TenantId: Ctx.TenantId, ConversationId, Direction: "Out", Kind: "Text", Body: Body.Text,
      SenderId: Ctx.UserId, ClientMessageId: Body.ClientMessageId, Status: "Queued",
    }).onConflictDoNothing({ target: [WhatsAppMessages.TenantId, WhatsAppMessages.SenderId, WhatsAppMessages.ClientMessageId] }).returning()
    if (Msg) await Enqueue(Tx, Ctx.TenantId, "WhatsApp.SendQueued", { MessageId: Msg.Id })
    if (Msg) return Msg
    const [Same] = await Tx.select().from(WhatsAppMessages)
      .where(and(eq(WhatsAppMessages.TenantId, Ctx.TenantId), eq(WhatsAppMessages.SenderId, Ctx.UserId), eq(WhatsAppMessages.ClientMessageId, Body.ClientMessageId)))
    return Same
  })
}
```

`InCrmScope` includes the tenant condition; after a lost claim the chat belongs to a colleague and is out of the rep's scope, so the re-read uses `InCrmPool` (teams the rep belongs to or manages, from `territories-teams.md`) to answer `409` instead of `404`. The `WhatsApp.SendQueued` job claims the row with `UPDATE … SET "Status" = 'Sending' WHERE "Id" = $1 AND "TenantId" = $t AND "Status" = 'Queued' RETURNING` (no row → already handled), re-checks assignee, window, template and consent (failing → `Failed` with the reason), calls `SendWhatsApp` from `domains/messaging/whatsapp.md` after that commit and stores the `wamid`; a crash between the call and storing it leaves `Sending` for review, never a second send.

## Verify

- [ ] `[M]` Two parallel claims: one `200`, one `409`.
- [ ] `[M]` A non-assignee's send returns `409 CONVERSATION_NOT_YOURS` and nothing reaches the provider.
- [ ] `[S]` "إلغاء" from the customer cancels a marketing template queued a minute earlier.
- [ ] `[S]` A Click-to-WhatsApp chat creates a lead whose source shows the ad id.
- [ ] `[A]` A quality drop on one number pauses marketing templates on that number only.

## Pitfalls

- **Reps selling from personal WhatsApp** → the customer list leaves with the rep, no oversight → company numbers on the Cloud API.
- **Window and consent checked only when the rep presses send** → a queued message goes out after the window or after an opt-out → re-check in the send job.
- **Any rep can reply in any chat** → two reps quoting different prices → single assignee and explicit takeover.

## Related

`domains/messaging/whatsapp.md` · `domains/crm/lead-assignment.md` · `domains/crm/consent-unsubscribes.md` · `domains/crm/activities-timeline.md` · `domains/messaging/in-app-chat.md` · `domains/support/omnichannel-inbox.md`
