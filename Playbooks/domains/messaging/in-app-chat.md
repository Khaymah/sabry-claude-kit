# In-app chat

- **Situation:** chat between users inside the app: customer ↔ vendor, patient ↔ clinic, driver ↔ customer, team group chats; "الرسايل بتوصل متلخبطة", "the message was sent twice", unread counts, reconnecting after the phone was offline.
- **Skip when:** the chat lives in WhatsApp (`domains/messaging/whatsapp.md`), comments on a record (`backend/workflows/comments-mentions.md`), or a hosted chat SDK (Stream, Sendbird) owns messages and delivery.
- **Decision:** Postgres is the source of truth and the socket is only a doorbell: each message gets a per-conversation sequence number (`Seq`) from a locked counter row and is deduped by a client-generated `ClientMessageId`; clients render by `Seq` and catch up with `GET ?AfterSeq=`; unread is `Conversation.LastSeq − Member.LastReadSeq`, never a `COUNT`. Names, limits and codes are defaults when the project has none; the owner's rules and existing code win. Membership check on every read, write and subscribe, tenant filter and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | 1:1 chat, one server, polling or a socket, text only |
| Standard | Groups, several server instances, attachments, push to offline members, edit and delete |
| Advanced | Thousands of members per group, hundreds of messages per second in one conversation, retention and legal export |

## Rules

### Minimum — always, never cut

- Every message read, send and socket subscription checks active membership of that conversation in the query (`ConversationMembers` with `LeftAt IS NULL`, tenant filter); not a member → `404`, socket closed with no event.
- `Seq` comes from `UPDATE "Conversations" SET "LastSeq" = "LastSeq" + 1 … RETURNING` in the same transaction as the insert. Never order by `CreatedAt` from app clocks.
- The client sends a `ClientMessageId` (uuid); unique `(ConversationId, SenderId, ClientMessageId)`; a retry returns the stored message with `200`.
- Body is validated at the edge: trimmed, 1–4,000 characters, stored as text and escaped on render.
- A 1:1 conversation has `DirectKey` = the two user ids sorted and joined, unique per tenant, so two users opening a chat at once get one conversation.

### Standard — adds

- Publish after commit, with ids only (`{ ConversationId, Seq }`), on a channel per conversation through Redis pub/sub or Postgres `NOTIFY` (payload < 8 KB), so every instance reaches its own sockets.
- On connect and on every gap (`Seq` jumps by more than 1) the client fetches `GET /conversations/:Id/messages?AfterSeq=&Limit=100` until empty.
- Read receipts: `UPDATE … SET "LastReadSeq" = GREATEST("LastReadSeq", $1)`; sending sets the sender's own `LastReadSeq` to the new `Seq`.
- Members not connected get a push through `domains/messaging/notifications.md`, collapsed per conversation (one notification per conversation, latest text).
- Edit within 15 minutes by the author (`403 EDIT_WINDOW_CLOSED` after); delete clears the body, sets `DeletedAt` and keeps the row so `Seq` has no hole.
- Attachments go through `backend/files/uploads.md`; the message stores `FileId` only, downloads re-check membership (`backend/files/signed-urls-storage.md`).
- Per-user send limit (30 messages per 10 s) → `429` (`backend/reliability/rate-limit.md`).

### Advanced — adds

- Groups over 1,000 members: no per-member rows written per message; fan-out is one publish per conversation, push only to members with notifications on.
- A conversation over ~200 messages/s outgrows one counter row: shard by time bucket or assign `Seq` in a single writer per conversation.
- Messages partitioned by month; retention and legal export per `backend/data/data-retention.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone resends a message after a timeout; the first one was saved | Unique `ClientMessageId` → `200` with the stored message and the same `Seq`; one push, one bubble |
| Two members send in the same millisecond | The counter row lock orders them: `Seq` 41 and 42, the same order on every device |
| Phone offline for two hours, last seen `Seq` 120, 900 new messages | `GET ?AfterSeq=120&Limit=100` nine times; no gaps, no duplicates; `Limit` above 100 is capped |
| Socket subscribe or `GET` for a conversation id of another tenant or one the user left | `404` / close code `4404`; no message, member list or title leaks |
| User removed from a group while connected | Membership row gets `LeftAt`; the next publish is not delivered to them; their next `GET` is `404` |
| Two users open a DM to each other at the same moment | Unique `(TenantId, DirectKey)`: the second insert conflicts and returns the existing conversation with `200` |
| Empty body, only spaces, or 10,000 characters | `400 MESSAGE_EMPTY` / `400 MESSAGE_TOO_LONG`; nothing stored, no `Seq` consumed |
| Edit after 15 minutes, or by someone other than the author | `403 EDIT_WINDOW_CLOSED` / `404` for a message the user cannot see; body unchanged |
| Mark-as-read from phone (`Seq` 50) and laptop (`Seq` 40) arrive out of order | `GREATEST` keeps 50; unread never goes back up |
| User sends 100 messages in 10 seconds (script or stuck key) | After 30, `429 RATE_LIMITED` with `Retry-After`; the rest are not stored |
| Data at 100×: 10M messages, a 5,000-member group | History is a range scan on unique `(ConversationId, Seq)`; unread is one subtraction per conversation; one publish per message, never 5,000 inserts |
| Twice / parallel: the same `ClientMessageId` arrives on two instances at once | The conversation row lock serialises them; the second sees the stored row and returns it with `200` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SendSchema = z.object({ ClientMessageId: z.string().uuid(), Body: z.string().trim().min(1).max(4000) })

export async function SendMessage(Ctx: TCtx, ConversationId: string, Input: unknown) {
  const { ClientMessageId, Body } = SendSchema.parse(Input)
  const Result = await Db.transaction(async (Tx) => {
    const [Conv] = await Tx.select({ Id: Conversations.Id }).from(Conversations)
      .where(and(eq(Conversations.Id, ConversationId), ForTenant(Conversations))).for("update")
    const [Member] = Conv ? await Tx.select({ UserId: ConversationMembers.UserId }).from(ConversationMembers)
      .where(and(ForTenant(ConversationMembers), eq(ConversationMembers.ConversationId, ConversationId),
        eq(ConversationMembers.UserId, Ctx.UserId), isNull(ConversationMembers.LeftAt))) : []
    if (!Member) throw new AppError("CONVERSATION_NOT_FOUND", 404)
    const [Existing] = await Tx.select().from(Messages).where(and(ForTenant(Messages),
      eq(Messages.ConversationId, ConversationId), eq(Messages.SenderId, Ctx.UserId), eq(Messages.ClientMessageId, ClientMessageId)))
    if (Existing) return { Message: Existing, Created: false }
    const [Next] = await Tx.update(Conversations).set({ LastSeq: sql`${Conversations.LastSeq} + 1` })
      .where(and(eq(Conversations.Id, ConversationId), ForTenant(Conversations))).returning({ Seq: Conversations.LastSeq })
    const [Message] = await Tx.insert(Messages)
      .values({ TenantId: Ctx.TenantId, ConversationId, Seq: Next.Seq, SenderId: Ctx.UserId, ClientMessageId, Body }).returning()
    await Tx.update(ConversationMembers).set({ LastReadSeq: Next.Seq })
      .where(and(ForTenant(ConversationMembers), eq(ConversationMembers.ConversationId, ConversationId), eq(ConversationMembers.UserId, Ctx.UserId)))
    await Tx.insert(Outbox).values({ TenantId: Ctx.TenantId, Topic: "chat.message", Key: `Message:${Message.Id}`, Payload: { MessageId: Message.Id } })
    return { Message, Created: true }
  })
  if (Result.Created) await Publish(`conv:${ConversationId}`, { ConversationId, Seq: String(Result.Message.Seq) })
  return Result
}
```

The route returns `201` when `Created`, else `200`. The publish is a best-effort doorbell; a lost publish costs only latency because the client catches up by `Seq`. Offline push is the outbox job's work, deduped by its key.

Other stacks: Socket.IO or Ably change only the doorbell; `Seq`, `ClientMessageId` and catch-up stay the same.

## Verify

- [ ] `[M]` Sending the same `ClientMessageId` twice stores one row; the second response is `200` with the same `Seq`.
- [ ] `[M]` A non-member's `GET`, send and subscribe all get `404`; a test covers another tenant's conversation id.
- [ ] `[S]` 50 parallel sends to one conversation give `Seq` 1..50 with no gap and no duplicate.
- [ ] `[S]` Killing the publisher mid-test: reconnecting clients still show every message via `AfterSeq`.
- [ ] `[A]` A 5,000-member group message writes one message row and one outbox row.

## Pitfalls

- **Ordering by `CreatedAt` from two servers** → messages swap places on different phones → per-conversation `Seq`.
- **Socket event carries the full message and is the only copy** → lost on reconnect → socket is a doorbell, DB is the record.
- **Unread via `COUNT(*) WHERE Seq > LastReadSeq` per conversation in the inbox** → seconds per page at scale → `LastSeq − LastReadSeq`.
- **Subscribing by conversation id without a membership check** → anyone can listen to any chat → check in the subscribe handler.

## Related

`domains/messaging/presence-typing.md` · `backend/api/realtime-sse.md` · `domains/messaging/notifications.md` · `backend/files/uploads.md` · `backend/reliability/rate-limit.md` · `devops/nginx-tls.md` · `quality/reliability/graceful-shutdown.md`
