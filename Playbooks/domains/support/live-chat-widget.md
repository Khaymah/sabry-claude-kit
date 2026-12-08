# Live chat widget

- **Situation:** a chat bubble on the client's website ("كلمنا لايف"), anonymous visitors chatting with support or sales agents, a logged-in customer recognised in the chat, "no agents online, leave a message", file and image sending, "someone flooded the chat with 10,000 messages", "a visitor's message ran a script in the agent console", transcripts by email.
- **Skip when:** the chat is between signed-in users of our own app (`domains/messaging/in-app-chat.md`), or a hosted widget (Intercom, Crisp, tawk.to) owns it. Routing chats to agents: `domains/support/ticket-routing.md`; one inbox for all channels: `domains/support/omnichannel-inbox.md`.
- **Decision:** the widget is unauthenticated, so it runs in an iframe served from our domain, gets a random `VisitorToken` (stored only as a hash, tenant fixed by the `WidgetKey` row) from a rate-limited endpoint, and sends messages through the in-app chat model (per-conversation `Seq`, `ClientMessageId` dedupe) with tight limits per visitor, IP and widget; all visitor text is plain text rendered escaped in the agent console; a visitor's typed name or email is labelled unverified and never linked to an existing customer, only a server-signed identity token from the host site links them; chats are claimed by one agent atomically, and with no agent available the widget turns into an offline form that creates a ticket. Names, limits and codes are defaults when the project has none; the owner's rules win. Tenant from the widget row, escaping, rate limits and atomic claim are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One website, a few agents, text only, offline form |
| Standard | Several sites per tenant, identity verification, attachments, assignment and capacity, transcripts, blocking abusive visitors |
| Advanced | Thousands of concurrent chats, bot first then agent, proactive messages, chat on clients' own domains with custom branding |

## Rules

### Minimum — always, never cut

- `ChatWidgets(TenantId, WidgetKey, AllowedOrigins, TeamId, IdentitySecretEnc, IsActive)`; `WidgetKey` is public and random; an unknown or inactive key → `404 WIDGET_NOT_FOUND`.
- `POST /widget/:WidgetKey/visitors` creates a `ChatVisitors` row and returns a 32-byte random `VisitorToken` (SHA-256 stored, 30-day expiry); at most 10 new visitors per IP per hour → `429 RATE_LIMITED`.
- Every widget call sends `Authorization: Bearer <VisitorToken>`; the server loads the visitor by hash and takes the tenant and widget from that row, never from the body. A conversation id that is not the visitor's → `404`.
- Message text 1–2,000 characters, stored as plain text; the agent console renders it escaped, turns only `http`/`https` URLs into links with `rel="noopener noreferrer nofollow"`, and never uses `innerHTML` (`security/xss-user-content.md`). Visitor names at most 80 characters, with bidi-control characters stripped.
- Limits: 20 messages a minute per visitor, 60 per IP, at most 3 open conversations per visitor, and a per-widget ceiling from `SystemSettings` → `429 RATE_LIMITED` with `Retry-After`.

### Standard — adds

- The widget runs in an iframe on our domain loaded by a small host-page script; the token lives in the iframe's storage, so scripts on the host page cannot read the conversation. `AllowedOrigins` controls which sites may embed it (`frame-ancestors` in CSP, `security/csp-deep.md`); bots outside a browser are held by the rate limits, not by `Origin`.
- Messages use the model of `domains/messaging/in-app-chat.md`: `Seq` from the conversation counter row, unique `(TenantId, ConversationId, SenderId, ClientMessageId)`, realtime hints over SSE (`backend/api/realtime-sse.md`), catch-up with `?AfterSeq=`.
- Identity: when the host site's backend issues `IdentityToken = <base64url JSON { ExternalUserId, Email, ExpiresAt }>.<base64url HMAC-SHA256(IdentitySecret, that first part)>` and the widget passes it, the server verifies it in constant time, checks expiry (at most 10 minutes) and links the visitor to that contact. Without it, a typed email is stored as `UnverifiedEmail` and the console shows an "unverified" badge; agents never discuss an account's orders or data with an unverified visitor.
- Assignment: a new conversation is offered to the widget's team through `domains/support/ticket-routing.md` (chat capacity per agent); claim is `UPDATE … SET "AssigneeId" = $me WHERE "Id" = $1 AND "TenantId" = $t AND "AssigneeId" IS NULL RETURNING` → taken → `409 CHAT_ALREADY_ASSIGNED`.
- Availability: the team's calendar (`backend/workflows/sla-timers.md`) and agents' stored status decide; with no agent available the widget shows the offline form, which creates a ticket (`domains/support/helpdesk-tickets.md`) with the same limits plus Turnstile (`security/captcha-bot-defence.md`).
- Attachments: images and PDF up to 5 MB, type checked by magic bytes, scanned before agents can open them (`security/file-upload-attacks.md`), served through signed URLs; visitors get at most 5 files per conversation.
- Transcript emails go only to a verified email (identity token or a confirmed address), never to any address typed in the widget, so the widget cannot be used to send spam.
- Inactivity: a conversation with no message for 30 minutes ends; a new message from the visitor opens a new conversation linked to the previous one and offered first to the same agent if available.
- Agents can block a visitor or IP for the tenant (`ChatBlocks` with expiry); blocked visitors get the same success response as a normal send and nothing reaches agents.

### Advanced — adds

- Bot first (`ai/chatbots.md`), with a "talk to a person" handover that keeps the transcript.
- Proactive messages (on a page after N seconds) rate-limited per visitor per day.
- Per-tenant branding and custom domains for the widget host (`domains/saas/white-label.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Visitor sends `<img src=x onerror=alert(document.cookie)>` | Stored as text; the agent console shows the literal characters; nothing executes |
| Script posts 10,000 messages a minute with one token | After 20 in a minute → `429 RATE_LIMITED`; rotating tokens hit the per-IP visitor limit; the widget ceiling protects the tenant |
| Visitor types the email of an existing VIP customer | Stored as `UnverifiedEmail`; no link to the VIP's contact or history; badge shown |
| Host site sends an identity token signed with the wrong secret or expired | Ignored; the visitor stays unverified; a security event is logged |
| A visitor token used for another visitor's conversation id | `404` |
| Two agents accept the same waiting chat | One `200`; the other `409 CHAT_ALREADY_ASSIGNED` |
| No agent online at 02:00 | Offline form; a ticket is created with the visitor's details; the SLA clock starts at opening time |
| Visitor reconnects after the phone lost signal | Client resends unacknowledged messages with the same `ClientMessageId` and fetches `?AfterSeq=`; no duplicates, no gaps |
| 6 MB image, or an `.exe` renamed `.jpg` | `400 VALIDATION_FAILED` on size; magic-byte check rejects the type |
| Data at 100×: 5,000 concurrent chats, 300 messages/s | One `LISTEN` connection per instance fans out SSE (`backend/api/realtime-sse.md`); messages read by unique `(TenantId, ConversationId, Seq)`; rate-limit counters in Redis; agents' lists read `(TenantId, TeamId, Status)` |
| Twice / parallel: the visitor double-taps send | Unique `(TenantId, ConversationId, SenderId, ClientMessageId)`: one message, one `Seq`; the second tap gets the stored message |

## Example — Standard, Bun + Hono + Drizzle

```ts
Widget.post("/widget/:WidgetKey/visitors", async (C) => {
  const Key = C.req.param("WidgetKey")
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(Key)) throw new AppError("WIDGET_NOT_FOUND", 404)
  const [W] = await db.select({ Id: ChatWidgets.Id, TenantId: ChatWidgets.TenantId }).from(ChatWidgets)
    .where(and(eq(ChatWidgets.WidgetKey, Key), eq(ChatWidgets.IsActive, true)))
  if (!W) throw new AppError("WIDGET_NOT_FOUND", 404)
  await RateLimit(`chat-visitor-ip:${C.get("ClientIp")}`, 10, 3600)
  const Token = randomBytes(32).toString("base64url")
  await db.insert(ChatVisitors).values({
    TenantId: W.TenantId, WidgetId: W.Id, TokenHash: createHash("sha256").update(Token).digest("hex"),
    ExpiresAt: new Date(Date.now() + 30 * 86_400_000),
  })
  return C.json({ Success: true, Data: { VisitorToken: Token } }, 201)
})

export function VerifyIdentity(Secret: string, Token: string, Now: Date) {
  const [Payload, Mac] = Token.split(".")
  if (!Payload || !Mac) return null
  const Expected = createHmac("sha256", Secret).update(Payload).digest()
  const Given = Buffer.from(Mac, "base64url")
  if (Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) return null
  let Json: unknown = null
  try { Json = JSON.parse(Buffer.from(Payload, "base64url").toString("utf8")) } catch { return null }
  const Parsed = IdentityPayload.safeParse(Json)
  if (!Parsed.success) return null
  const ExpiresAt = Parsed.data.ExpiresAt * 1000
  if (ExpiresAt < Now.getTime() || ExpiresAt > Now.getTime() + 10 * 60_000) return null
  return Parsed.data
}
```

`IdentityPayload` is a Zod object (`ExternalUserId` up to 100 characters, `Email` up to 254, `ExpiresAt` as Unix seconds); any failure returns `null`, so the visitor stays unverified. The visitor middleware hashes the bearer token, loads `ChatVisitors` with `ExpiresAt > now()` and puts `TenantId`, `WidgetId` and `VisitorId` in the context; every chat query filters by them. Sending a message reuses `SendMessage` from `domains/messaging/in-app-chat.md` after the rate limits.

## Verify

- [ ] `[M]` A message with HTML renders as text in the agent console (UI test).
- [ ] `[M]` 21 messages in a minute from one visitor: the 21st is `429`.
- [ ] `[S]` A typed email of an existing customer never links the visitor to that contact.
- [ ] `[S]` An identity token with a bad signature or 1 hour in the future is ignored.
- [ ] `[S]` Two parallel claims: one `200`, one `409`.
- [ ] `[A]` A bot-to-agent handover keeps every message in `Seq` order.

## Pitfalls

- **Trusting the email typed in the widget** → anyone chats as a known customer and agents reveal their orders → verified identity token only.
- **Rendering visitor messages as HTML in the console** → stored XSS against every agent → plain text.
- **Widget running directly in the host page with the token in its storage** → any script on the client's site reads chats → iframe on our domain.
- **Transcript to any typed address** → the widget becomes a spam relay → verified addresses only.

## Related

`domains/messaging/in-app-chat.md` · `domains/support/ticket-routing.md` · `domains/support/omnichannel-inbox.md` · `security/xss-user-content.md` · `backend/reliability/rate-limit.md` · `security/captcha-bot-defence.md`
