# In-app chat

- **Situation:** chat between users inside the app: customer ↔ vendor, patient ↔ clinic, driver ↔ customer, team group chats; "الرسايل بتوصل متلخبطة", "the message was sent twice", unread counts, reconnecting after the phone was offline.
- **Skip when:** the chat lives in WhatsApp (`domains/messaging/whatsapp.md`), comments on a record (`backend/workflows/comments-mentions.md`), or a hosted chat SDK (Stream, Sendbird) owns messages and delivery.
- **Decision:** Postgres is the source of truth and the realtime stream is only a doorbell (`backend/api/realtime-sse.md`: an `Events` row with `Version = Seq` written in the send transaction, SSE to the browser): each message gets a per-conversation sequence number (`Seq`) from a locked counter row and is deduped by a client-generated `ClientMessageId`; clients render by `Seq` and catch up with `GET ?AfterSeq=`; unread is `Conversation.LastSeq − Member.LastReadSeq`, never a `COUNT`. Names, limits and codes are defaults when the project has none; the owner's rules and existing code win. Membership check on every read, write and subscribe, tenant filter and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | 1:1 chat, one server, polling `AfterSeq` or an SSE stream, text only |
| Standard | Groups, several server instances, attachments, push to offline members, edit and delete |
| Advanced | Thousands of members per group, hundreds of messages per second in one conversation, retention and legal export |

## Rules

### Minimum — always, never cut

- Every message read, send and stream delivery checks active membership of that conversation in the query (`ConversationMembers` with `LeftAt IS NULL`, tenant filter); not a member → `404`, and the stream never carries that conversation's events.
- `Seq` comes from `UPDATE "Conversations" SET "LastSeq" = "LastSeq" + 1 … RETURNING` in the same transaction as the insert. Never order by `CreatedAt` from app clocks.
- The client sends a `ClientMessageId` (uuid); unique `(TenantId, ConversationId, SenderId, ClientMessageId)`; a retry returns the stored message with `200`.
- Body is validated at the edge: trimmed, 1–4,000 characters, stored as text and escaped on render.
- A 1:1 conversation has `DirectKey` = the two user ids sorted and joined, unique per tenant, so two users opening a chat at once get one conversation.

### Standard — adds

- The doorbell is `PublishChange` from `backend/api/realtime-sse.md` inside the send transaction: `Type = 'chat.message'`, `EntityId = ConversationId`, `Version = Seq`, `Audience = 'conv:<ConversationId>'`; the stream hub adds `conv:<Id>` audiences from the user's active memberships at connect and recomputes them on a `chat.membership` event, so `pg_notify` wakes every instance and resume uses `Last-Event-ID`. Typing goes over the separate path in `domains/messaging/presence-typing.md`.
- On connect and on every gap (`Seq` jumps by more than 1) the client fetches `GET /conversations/:Id/messages?AfterSeq=&Limit=100` until empty.
- Read receipts: `UPDATE … SET "LastReadSeq" = GREATEST("LastReadSeq", LEAST($1, "Conversations"."LastSeq"))` (a client value above the conversation's `LastSeq` is clamped, so unread never goes negative or hides future messages); sending sets the sender's own `LastReadSeq` to the new `Seq`.
- Older history scrolls back with `GET …/messages?BeforeSeq=&Limit=50` (`WHERE "Seq" < $BeforeSeq ORDER BY "Seq" DESC LIMIT $Limit` on the `(TenantId, ConversationId, Seq)` key, shown oldest first); `AfterSeq` and `BeforeSeq` are mutually exclusive.
- `AfterSeq`, `BeforeSeq` and `Limit` are validated integers (`AfterSeq ≥ 0`, `BeforeSeq ≥ 1`, `Limit` 1–100, default 100); anything else is `400 VALIDATION_FAILED`.
- Members not connected get a push through `domains/messaging/notifications.md`, collapsed per conversation (one notification per conversation, latest text).
- Edit within 15 minutes by the author (`403 EDIT_WINDOW_CLOSED` after); delete clears the body, sets `DeletedAt` and keeps the row so `Seq` has no hole.
- Attachments go through `backend/files/uploads.md`; the message stores `FileId` only, downloads re-check membership (`backend/files/signed-urls-storage.md`).
- Per-user send limit (30 messages per 10 s) → `429` (`backend/reliability/rate-limit.md`).

### Advanced — adds

- Groups over 1,000 members: no per-member rows written per message; fan-out is one `Events` row per message, push only to members with notifications on.
- A conversation over ~200 messages/s outgrows one counter row: shard by time bucket or assign `Seq` in a single writer per conversation.
- Messages stay one table, not partitioned (a partitioned table's unique key must hold the partition column, which would break the `ClientMessageId` and `Seq` keys); retention and legal export per `backend/data/data-retention.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone resends a message after a timeout; the first one was saved | Unique `ClientMessageId` → `200` with the stored message and the same `Seq`; one push, one bubble |
| Two members send in the same millisecond | The counter row lock orders them: `Seq` 41 and 42, the same order on every device |
| Phone offline for two hours, last seen `Seq` 120, 900 new messages | `GET ?AfterSeq=120&Limit=100` nine times; no gaps, no duplicates; `Limit` above 100 is capped |
| Attacker: `GET` or send for a conversation id of another tenant or one the user left | `404 CONVERSATION_NOT_FOUND`; the user's stream has no `conv:<Id>` audience for it; no message, member list or title leaks |
| User removed from a group while connected | Membership row gets `LeftAt` and a `chat.membership` event; the hub drops the `conv:<Id>` audience, so the next event is not delivered; their next `GET` is `404` |
| Two users open a DM to each other at the same moment | Unique `(TenantId, DirectKey)`: the second insert conflicts and returns the existing conversation with `200` |
| Empty body, only spaces, or 10,000 characters | `400 VALIDATION_FAILED` with `Details: [{ Field: "Body", Code: "too_small" }]` or `"too_big"`; nothing stored, no `Seq` consumed |
| Edit after 15 minutes, or by someone other than the author | `403 EDIT_WINDOW_CLOSED` / `404` for a message the user cannot see; body unchanged |
| Mark-as-read from phone (`Seq` 50) and laptop (`Seq` 40) arrive out of order, or a script sends `Seq` 999999 | `GREATEST` keeps 50; 999999 is clamped to the conversation's `LastSeq`; unread never goes back up or below 0 |
| User sends 100 messages in 10 seconds (script or stuck key) | After 30, `429 RATE_LIMITED` with `Retry-After`; the rest are not stored |
| Data at 100×: 10M messages, a 5,000-member group | History is a range scan on unique `(TenantId, ConversationId, Seq)`, 100 rows per page; unread is one subtraction per conversation; one `Events` row per message, never 5,000 inserts |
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
    await Enqueue(Tx, Ctx.TenantId, "Chat.PushOffline", { MessageId: Message.Id })
    await PublishChange(Tx, { TenantId: Ctx.TenantId, Type: "chat.message", EntityId: ConversationId, Version: Next.Seq, Audience: `conv:${ConversationId}` })
    return { Message, Created: true }
  })
  return Result
}
```

The route returns `201` when `Created`, else `200`. The `Events` row commits with the message, so a reconnecting stream resumes by `Last-Event-ID` and the client still catches up by `AfterSeq`; no event is ever pushed for a rolled-back send. Offline push is a job enqueued through the outbox helper of `backend/reliability/background-jobs.md` in the same transaction, so it exists only if the message committed; its handler skips members connected at send time.

Other stacks: a project already on Socket.IO or Ably changes only the doorbell (membership checked in the subscribe handler); `Seq`, `ClientMessageId` and catch-up stay the same.

## Verify

- [ ] `[M]` Sending the same `ClientMessageId` twice stores one row; the second response is `200` with the same `Seq`.
- [ ] `[M]` A non-member's `GET`, send and subscribe all get `404`; a test covers another tenant's conversation id.
- [ ] `[S]` 50 parallel sends to one conversation give `Seq` 1..50 with no gap and no duplicate.
- [ ] `[S]` Killing the instance mid-test: reconnecting clients still show every message via `Last-Event-ID` and `AfterSeq`.
- [ ] `[A]` A 5,000-member group message writes one message row, one `Events` row and one outbox row.

## Pitfalls

- **Ordering by `CreatedAt` from two servers** → messages swap places on different phones → per-conversation `Seq`.
- **Stream event carries the full message and is the only copy** → lost on reconnect and leaks to stale audiences → the event is a doorbell, the DB is the record.
- **Unread via `COUNT(*) WHERE Seq > LastReadSeq` per conversation in the inbox** → seconds per page at scale → `LastSeq − LastReadSeq`.
- **Client-chosen channel `conv:<Id>`** → anyone can listen to any chat → audiences built on the server from active memberships.

## Related

`domains/messaging/presence-typing.md` · `backend/api/realtime-sse.md` · `domains/messaging/notifications.md` · `backend/files/uploads.md` · `backend/reliability/rate-limit.md` · `devops/nginx-tls.md` · `quality/reliability/graceful-shutdown.md`
