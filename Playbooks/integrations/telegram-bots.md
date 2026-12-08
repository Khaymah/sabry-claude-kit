# Telegram bots

- **Situation:** "send order updates / alerts to customers or staff on Telegram", a bot that answers `/start` and links the chat to an account, a group bot for the operations team, the bot stopped receiving messages after a deploy, `429 Too Many Requests` during a broadcast, a customer blocked the bot, chat ids overflowing an `int` column, someone posting fake updates to our webhook URL.
- **Skip when:** WhatsApp (`domains/messaging/whatsapp.md`), SMS (`domains/messaging/sms.md`), team channels on Slack or Teams (`integrations/slack-teams-notifications.md`), in-app chat (`domains/messaging/in-app-chat.md`).
- **Decision:** one bot token per connection (our platform bot, or a tenant's own bot from BotFather) stored encrypted; updates arrive by webhook set with a random `secret_token` and verified from `X-Telegram-Bot-Api-Secret-Token` on a per-connection URL, deduplicated on `update_id` in `ProcessedWebhooks` and handled in a job; a chat is linked to a user only through a one-time `/start` deep-link token we issued; sends go through a queue paced per chat and globally with `retry_after` honoured, and a `403` from a user who blocked the bot stops sending to that chat. Limits and field names come from the Telegram Bot API docs (late 2026): confirm in the current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One bot, staff alerts or a few customers, webhook with secret token, account linking |
| Standard | Customer notifications at volume, pacing, blocked-chat handling, per-tenant bots |
| Advanced | Broadcasts to tens of thousands, inline keyboards driving actions, groups with permissions |

## Rules

### Minimum — always, never cut

- The bot token is a full credential: in the connection's encrypted secrets, never in code, logs or URLs we log (the API URL contains it: `https://api.telegram.org/bot<token>/<method>`, so the outbound logger redacts the path).
- Webhook: `setWebhook` with `url = https://<our host>/webhooks/telegram/<ConnectionId>`, a random `secret_token` (1–256 chars of `A-Z a-z 0-9 _ -`) stored per connection, and `allowed_updates` listing only the update types we handle. Every request compares `X-Telegram-Bot-Api-Secret-Token` in constant time after a length check; missing or wrong → `401`, nothing stored.
- Dedupe on `update_id` per connection: insert into `ProcessedWebhooks (Provider, ConnectionId, EventId)` and answer `200` quickly; the job does the work. Telegram retries unacknowledged updates and keeps them for at most 24 hours.
- Ids (`chat.id`, `from.id`) can exceed 32 bits (up to 52 significant bits per the docs): store as `bigint`, never an `int` column (a JS `number` holds 52 bits exactly).
- Account linking: we issue a one-time random token (32 random bytes as base64url, 43 chars, inside Telegram's 64-character `A-Z a-z 0-9 _ -` limit for `start`; stored hashed, 15-minute expiry, tied to our `UserId` and tenant) and show `https://t.me/<bot>?start=<token>`; the bot's `/start <token>` consumes it with a conditional update and stores `(ConnectionId, ChatId) → UserId`. A chat is never linked by phone or user name typed in the chat.
- Text sent with `parse_mode` escapes user data for that mode (MarkdownV2 reserves many characters; HTML needs `&`, `<`, `>`); or send plain text with no `parse_mode`. Messages are 1–4096 characters: longer ones are split or trimmed.

### Standard — adds

- Limits per the Bot API FAQ: about 1 message per second per chat, 20 per minute per group, about 30 per second overall for free broadcasts. Queue keyed by chat with concurrency 1 and a global token bucket under 30/s.
- A `429` carries `parameters.retry_after` (seconds): pause that chat (or the whole bot when it is global) for that long; the job is re-run without counting as a failure.
- A `403` "bot was blocked by the user" or "user is deactivated" marks the link `Blocked` and stops sending; it is cleared only when the user sends `/start` again. A `400` "chat not found" does the same.
- `getUpdates` and a webhook are mutually exclusive: local development uses a separate bot (its own token), never the production bot in polling mode, which would delete the webhook flow.
- Deploys never call `setWebhook` with `drop_pending_updates: true` unless the owner accepts losing queued updates; a webhook change is a deliberate step with the old secret rotated.
- Per-tenant bots are separate connections with their own token, secret and URL; a platform bot serving many tenants maps each chat link to its tenant at link time.

### Advanced — adds

- Inline keyboard actions arrive as `callback_query`: answer with `answerCallbackQuery` quickly, run the action in a job with the linked user's permissions, and put only an opaque id in `callback_data` (1–64 bytes) that we look up, never an action with parameters we trust.
- Broadcasts: one job that enqueues per-chat sends in chunks, paced under the global limit; Telegram's paid broadcast option raises the limit (check its current terms and cost) before promising faster delivery.
- Groups: the bot's privacy mode decides which messages it sees; admin-only commands check the sender's role in our app, not the Telegram group role alone.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Request to our webhook without or with a wrong `X-Telegram-Bot-Api-Secret-Token` | `401`; nothing stored; repeated attempts raise a security event |
| Same `update_id` delivered twice after our slow `200` | Second insert conflicts → `200`, no second job |
| `chat.id = -1001234567890` (supergroup) | Stored in `bigint`; sends reach the right group |
| `/start` with an expired or already used token | Bot replies "link expired, open the link from the app again"; nothing linked |
| `/start <token>` issued for tenant A arriving on tenant B's bot connection | Token lookup filters by the connection's tenant → not found; nothing linked |
| Customer name `*bold* [x](http://evil)` sent with MarkdownV2 | Escaped: shown as literal text, no link |
| Customer blocked the bot | `403` → link `Blocked`; no further sends or retries until a new `/start` |
| `429` with `retry_after: 35` during a broadcast | Bot-wide pause of 35 s; queued sends resume; no message lost or doubled |
| Data at 100×: 200,000 linked chats, a broadcast to all | Chunks of 1,000 from an index on `(ConnectionId, Status)`, about 25 per second: about 2.2 hours; progress visible |
| Twice / parallel: the send job retried after a timeout on Telegram's side | Delivery row `(EventId, ChatLinkId)` is unique; a row left `Sending` is marked `Ambiguous`, not resent (Telegram has no idempotency key) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const TelegramUpdate = z.object({
  update_id: z.number().int().nonnegative(),
  message: z.object({ chat: z.object({ id: z.number().int() }), text: z.string().max(4096).optional() }).passthrough().optional(),
}).passthrough()

TelegramRoutes.post("/webhooks/telegram/:ConnectionId", bodyLimit({ maxSize: 256 * 1024 }), async (C) => {
  const ConnectionId = C.req.param("ConnectionId")
  if (!z.uuid().safeParse(ConnectionId).success) return C.body(null, 404)
  const Conn = await FindActiveConnection("Telegram", ConnectionId)
  if (!Conn) return C.body(null, 404)
  const Given = Buffer.from(C.req.header("X-Telegram-Bot-Api-Secret-Token") ?? "")
  const Expected = Buffer.from(Conn.Secrets.WebhookSecret)
  if (Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) return C.body(null, 401)
  const Parsed = TelegramUpdate.safeParse(await C.req.json().catch(() => null))
  if (!Parsed.success) return C.body(null, 200)
  const [Row] = await db.insert(ProcessedWebhooks)
    .values({ Provider: "Telegram", ConnectionId, TenantId: Conn.TenantId, EventId: String(Parsed.data.update_id), Status: "Received", Payload: Parsed.data })
    .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (Row) await Boss.send("Telegram.HandleUpdate", { WebhookId: Row.Id })
  return C.body(null, 200)
})
```

`FindActiveConnection` loads the connection by id and provider and decrypts its secrets; an unknown connection id is `404` before the body is read, as in `security/incoming-webhook-verification.md`. A malformed update is acknowledged with `200` and counted, because a non-`200` makes Telegram resend it for 24 hours. Ids of up to 52 significant bits fit exactly in a JS `number`, so parsing is safe; the column is still `bigint`, because an `int` overflows. `HandleUpdate` replies through the paced send queue, never inline.

## Verify

- [ ] `[M]` A webhook call with a wrong secret returns 401 and inserts nothing.
- [ ] `[M]` A supergroup id `-100…` round-trips through the database unchanged.
- [ ] `[M]` A used `/start` token cannot link a second chat.
- [ ] `[S]` A stubbed `403` blocked reply stops further sends to that chat.
- [ ] `[S]` A stubbed `429` with `retry_after: 2` pauses sends for 2 s and loses nothing.
- [ ] `[A]` A forged `callback_data` id belonging to another tenant's record changes nothing.

## Pitfalls

- **Polling the production bot from a laptop** → the webhook is replaced or updates are split → separate dev bot.
- **Linking chats by phone number typed in chat** → anyone receives another customer's orders → one-time `/start` token.
- **`int` chat ids** → group ids overflow → `bigint`.

## Related

`domains/messaging/notifications.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `backend/reliability/webhooks-outgoing.md` · `backend/reliability/background-jobs.md` · `integrations/slack-teams-notifications.md`
