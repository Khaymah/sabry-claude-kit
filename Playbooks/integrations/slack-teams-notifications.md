# Slack and Teams notifications

- **Situation:** "post new orders / alerts / approvals to the team's Slack or Microsoft Teams channel", approve buttons inside Slack, a Teams incoming webhook that stopped working after Microsoft retired Office 365 connectors, Slack `429`s during a busy hour, a webhook URL leaked in a screenshot, each client wants its own workspace.
- **Skip when:** notifications go to end users by email, SMS or push (`domains/messaging/notifications.md`), or ops alerting for our own servers (`quality/observability/alerting.md`); Telegram: `integrations/telegram-bots.md`.
- **Decision:** a chat channel is one more delivery channel of the notification outbox: each tenant's destination is a `Connections` row (a Slack bot token with a channel id, a Slack incoming webhook URL, or a Teams Workflows webhook URL), every URL or token is a secret, messages are sent from jobs paced per channel with `Retry-After` honoured, and interactive requests from Slack are verified with `X-Slack-Signature` and acknowledged within 3 seconds while the action runs in a job under the clicking user's permissions in our app. Platform limits and retirement dates were checked in late 2026: confirm in Slack's and Microsoft's current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-way alerts from one workspace: an incoming webhook per channel |
| Standard | Several tenants, bot tokens, rate pacing, message updates, Teams through Workflows |
| Advanced | Interactive approvals in Slack, user linking, threads per record, per-tenant routing rules |

## Rules

### Minimum — always, never cut

- Webhook URLs (Slack incoming webhooks, Teams Workflows webhooks) are bearer secrets: stored in the connection's encrypted secrets, never logged, never shown back in full; a leaked one is rotated by creating a new webhook and deleting the old.
- Send from a job after the business transaction commits (`architecture/events-side-effects.md`), with the delivery deduplicated per `(TenantId, EventId, ConnectionId)` so a retried job never posts twice.
- Message text is built from our data with escaping for the platform's markup (Slack `mrkdwn` `&`, `<`, `>`; Teams Adaptive Card text): user-supplied names cannot inject links or mentions such as `<!channel>`.
- Send only what the channel's audience may see: amounts and customer names follow the tenant's setting; personal data stays out by default (`security/personal-data.md`).
- A `4xx` that means the destination is gone (`404`, Slack `channel_not_found`, `not_in_channel`, `invalid_auth`, `token_revoked`, `account_inactive`; `invalid_token` or `no_service` from an incoming webhook) sets the connection `NeedsAttention` and stops retries.

### Standard — adds

- Slack Web API with a bot token (`chat.postMessage` to a channel id) when we need to update or thread messages; store the returned `ts` with our record to edit it later (`chat.update`) instead of posting a new message per status.
- Slack limits: `chat.postMessage` about one message per second per channel with short bursts, incoming webhooks about one request per second; a `429` carries `Retry-After` in seconds and applies to that method and workspace. Queue per channel with concurrency 1, and collapse bursts into a digest ("12 new orders") when a channel's queue grows past a threshold.
- Microsoft retired Office 365 connectors in Teams in 2026 (message center item MC1181996 scheduled the shutdown for 18–22 May 2026); new Teams posts use a Workflows (Power Automate) webhook that accepts an Adaptive Card, or a bot. Messages show the Workflows bot identity and private-channel support was limited: check the current status before promising either.
- Teams payloads are Adaptive Cards inside the envelope the workflow expects; keep cards small and test each template in the client's tenant.
- Slack's `ok: false` responses come with HTTP `200` on the Web API: read `ok` and `error`, map errors to our codes.

### Advanced — adds

- Interactive messages (Slack buttons, slash commands): verify `X-Slack-Signature` = `v0=` + hex HMAC-SHA256 of `v0:<X-Slack-Request-Timestamp>:<raw body>` with the signing secret, constant-time compare, reject timestamps older than 5 minutes; answer `200` within 3 seconds and run the action in a job.
- The Slack user who clicked is mapped to our user through a stored link (`(TeamId, SlackUserId) → UserId`, created by an explicit linking flow); the action runs with that user's permissions, so an "Approve" button does nothing for someone without the approve permission (`backend/workflows/approvals.md`).
- Thread per record (all updates of an order in one thread by `thread_ts`), routing rules per tenant (refunds to #finance).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer named `<!channel> click <http://evil|here>` | Escaped: posted as literal text; no channel-wide mention, no link |
| 300 orders in one minute to one Slack channel | Channel queue at about 1 message/s; past a backlog of 30, a digest replaces individual posts |
| Slack `429` with `Retry-After: 30` | That channel's queue pauses 30 s; other channels and workspaces continue |
| Teams Office 365 connector URL still configured after the retirement | Post fails → `NeedsAttention` with "migrate to a Workflows webhook" guidance to the tenant admin |
| Slack interactive request with a timestamp 10 minutes old or a bad signature | `401`; no action |
| "Approve" clicked by a Slack user with no linked account or no permission | Ephemeral reply "not allowed"; the approval is unchanged; audit records the attempt |
| Same approval clicked twice by two managers | The approval's conditional update lets the first win; the second gets "already approved by …" |
| Tenant A's event routed with tenant B's connection id in a misconfigured rule | Rules and connections both filter by the event's `TenantId`; the cross-tenant rule matches nothing |
| Slack returns `200` with `ok: false, error: "channel_not_found"` | Connection `NeedsAttention`; no retry loop |
| Data at 100×: 2,000 tenants, 50 notifications per second overall | One job per message, queue keyed by destination with concurrency 1 each and a global cap; dedupe index `(TenantId, EventId, ConnectionId)` |
| Twice / parallel: the same event's job retried after a timeout on Slack's side | The delivery row is no longer `Queued`, so the conditional `Queued` → `Sending` update matches nothing and the retry posts nothing; a crash mid-post leaves `Sending`, which the sweeper marks `Ambiguous`, never reposted |

## Example — Standard, Bun + Drizzle

```ts
const SlackReply = z.object({ ok: z.boolean(), error: z.string().max(100).optional(), ts: z.string().max(32).optional() }).passthrough()

export function SlackEscape(Text: string) {
  return Text.slice(0, 3000).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

export async function PostToSlack(TenantId: string, DeliveryId: string) {
  const [D] = await db.update(ChatDeliveries).set({ Status: "Sending" })
    .where(and(eq(ChatDeliveries.Id, DeliveryId), eq(ChatDeliveries.TenantId, TenantId), eq(ChatDeliveries.Status, "Queued"))).returning()
  if (!D) return
  const Conn = await LoadConnection(TenantId, D.ConnectionId)
  const Res = await OutboundFetch("https://slack.com/api/chat.postMessage", {
    Provider: "Slack", method: "POST", TimeoutMs: 5_000,
    headers: { Authorization: `Bearer ${Conn.Secrets.BotToken}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: Conn.Config.ChannelId, text: SlackEscape(D.Text) }),
  })
  if (Res.status === 429) {
    await db.update(ChatDeliveries).set({ Status: "Queued" }).where(and(eq(ChatDeliveries.Id, D.Id), eq(ChatDeliveries.TenantId, TenantId)))
    throw new RetryAfterError(Number(Res.headers.get("Retry-After") ?? 30))
  }
  const Reply = SlackReply.parse(await Res.json())
  if (!Reply.ok) {
    await MarkDeliveryFailed(TenantId, D.Id, Reply.error ?? "unknown")
    if (["channel_not_found", "invalid_auth", "token_revoked", "account_inactive", "not_in_channel"].includes(Reply.error ?? "")) await MarkNeedsAttention(TenantId, Conn.Id)
    return
  }
  await db.update(ChatDeliveries).set({ Status: "Sent", ProviderTs: Reply.ts }).where(and(eq(ChatDeliveries.Id, D.Id), eq(ChatDeliveries.TenantId, TenantId)))
}
```

`ChatDeliveries` is unique on `(TenantId, EventId, ConnectionId)` and written in the business transaction's outbox fan-out. `RetryAfterError` tells the job runner to re-run after that many seconds without counting it as a failure. A crash between the post and the `Sent` update leaves `Sending`; a sweeper marks those `Ambiguous` for review rather than posting again. Teams uses the same job with a Workflows webhook URL and an Adaptive Card body.

## Verify

- [ ] `[M]` A name containing `<!channel>` posts as text with no mention.
- [ ] `[M]` No webhook URL or bot token appears in logs after a test run.
- [ ] `[S]` 100 messages queued for one channel are sent at about one per second, with a digest after the backlog threshold.
- [ ] `[S]` A stubbed `429` with `Retry-After: 2` delays that channel only.
- [ ] `[A]` A forged interactive request (wrong signature) returns 401 and changes no approval.

## Pitfalls

- **Posting from the request handler** → slow checkouts and lost messages when Slack is slow → outbox job.
- **Trusting `200` from the Slack Web API** → `ok: false` errors ignored → read `ok`.
- **Approve buttons acting as a bot user** → anyone in the channel approves → map to our user and check permissions.

## Related

`domains/messaging/notifications.md` · `backend/workflows/approvals.md` · `integrations/per-tenant-connections-credentials.md` · `security/incoming-webhook-verification.md` · `architecture/events-side-effects.md` · `backend/reliability/rate-limit.md`
