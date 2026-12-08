# Google Workspace APIs

- **Situation:** reading or sending mail through Gmail, watching a Drive folder, syncing users from a company's Google Workspace directory, "connect your Google account", "it stopped syncing after a week", push notifications from Google, `403 rateLimitExceeded`, the OAuth consent screen asks for verification, a client's IT admin wants domain-wide access.
- **Skip when:** only "Sign in with Google" (`backend/auth/oauth.md`); calendar booking sync (`domains/booking/calendar-sync.md` covers Calendar specifically); spreadsheets as a data source (`integrations/google-sheets-sync.md`).
- **Decision:** choose the auth model per use: a user's OAuth grant with the narrowest scopes when acting for one person, a service account with domain-wide delegation only when a Workspace admin grants it for organisation-wide jobs; every sync is incremental by Google's own cursor (Gmail `historyId`, Drive changes `pageToken`, Calendar `syncToken`) with a full resync path when the cursor expires; push notifications (Gmail through Pub/Sub, Drive and Calendar `watch` channels) only wake a job that reads changes through the API, and are renewed before they lapse. Quotas, lifetimes and header names were checked in Google's docs in late 2026: confirm in the current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One API, user OAuth, polling with the incremental cursor |
| Standard | Production: push notifications with renewal, quota-aware client, token lifecycle, scope review |
| Advanced | Domain-wide delegation across a client's organisation, many tenants, verified restricted scopes |

## Rules

### Minimum — always, never cut

- Request the narrowest scopes that do the job (`gmail.send` rather than full mail access; `drive.file` for files the app creates or the user picks); sensitive and restricted scopes trigger Google's app verification and, for restricted ones, a security assessment: budget weeks for it before promising a date.
- An OAuth consent screen left in "Testing" with external users issues refresh tokens that expire after 7 days: move the app to production before go-live and reconnect users created in testing.
- Tokens are stored per connection encrypted, refreshed single-flight, and `invalid_grant` marks the connection `NeedsAttention` (`integrations/per-tenant-connections-credentials.md`); never retry it.
- Sync incrementally by Google's cursor, never by "modified since" guesses: Gmail `history.list` from the last `historyId`, Drive `changes.list` from the stored `pageToken`, Calendar `events.list` with `syncToken`. Advance the stored cursor only after every change it covers is recorded (same transaction, or idempotent inbox rows written first), with a conditional update on the old cursor.
- An expired cursor is normal: Calendar answers `410 Gone` for an old `syncToken`, Gmail `history.list` answers `404` when the start id is too old (per its reference); both trigger a bounded full resync, then a fresh cursor.
- The tenant is the connection's; a notification or an API result never chooses the tenant.

### Standard — adds

- Gmail push: `users.watch` on a Pub/Sub topic where `gmail-api-push@system.gserviceaccount.com` has publish rights; renew at least every 7 days (Google recommends daily); each message's base64url `data` carries `emailAddress` and `historyId` only, at most one notification per second per user, extra ones dropped: the job always reads `history.list` from our stored cursor, not from the notification's id.
- Pub/Sub push to our HTTPS endpoint uses authenticated push: verify the OIDC token's signature, audience (our URL) and service account email before reading the message; or pull from the subscription in a worker instead.
- Drive and Calendar `watch` channels: we choose a unique channel `id` and a `token` (up to 256 chars) that encodes nothing but a random value stored per channel; each notification carries `X-Goog-Channel-ID`, `X-Goog-Channel-Token`, `X-Goog-Resource-State` (`sync` first; then `exists` or `not_exists` for Calendar, `add`, `update`, `remove`, `trash`, `untrash` or `change` for Drive), `X-Goog-Message-Number` and `X-Goog-Resource-ID`, and **no body**. Unknown channel or wrong token → `404`.
- Channels expire and are not renewed automatically: a job creates a new channel before `Expiration` (overlap is expected, dedupe by message number per channel), then stops the old one with `channels.stop`.
- Quota errors (`429`, and `403` with reason `rateLimitExceeded` or `userRateLimitExceeded`) are retried with exponential backoff and jitter; other `403`s (permission, domain policy) are not retried and go to `NeedsAttention` or `IntegrationIssues`.
- Keep per-user and per-project quotas in the client's token bucket; batch reads where the API supports batch requests; ask only for `fields` the job needs.
- Mail bodies and attachments are personal data: store what the feature needs, encrypt at rest, and apply retention (`security/personal-data.md`).

### Advanced — adds

- Domain-wide delegation: the client's Workspace super admin authorises our service account's client id for a listed scope set in their admin console; we impersonate users (`subject`) only from the tenant's verified domain, and revoke by asking the admin to remove the grant at offboarding.
- Directory sync of users and groups through the Admin SDK incrementally, mapped to our users by Google's immutable user id, never by email (emails change).
- Per-tenant quota fairness so one large organisation's initial sync cannot starve others (`backend/reliability/tenant-fairness-noisy-neighbour.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Sync stops exactly 7 days after connecting | Consent screen still in Testing → refresh token expired → `NeedsAttention`; fix the publishing status and ask the user to reconnect |
| Gmail notification with a `historyId` lower than our cursor | Ignored for reading; the job reads from our stored cursor; nothing processed twice |
| No Gmail notifications for a day | A safety job calls `history.list` per active connection daily anyway (Google recommends it) |
| `history.list` returns `404` for an old `historyId` | Full resync of the window the feature needs (for example the last 30 days), bounded, then a new cursor |
| Calendar or Drive notification with an unknown channel id or wrong token | `404`; no API call is made on its behalf |
| Pub/Sub push without a valid OIDC token for our audience | `401`; message not acknowledged; Pub/Sub retries the real ones |
| `403 userRateLimitExceeded` during an initial mailbox import | Backoff with jitter per user; the import resumes from the last stored `pageToken` |
| `403` because the admin disabled the API for the domain | Not retried; connection `NeedsAttention` with the reason |
| Impersonation requested for `ceo@othercompany.com` on tenant A's delegation | Refused before calling Google: the subject's domain is not A's verified domain → `404 CONNECTION_NOT_FOUND` for that subject |
| Data at 100×: 5,000 mailboxes with push | Renewal job spreads `watch` calls over the day; notifications only enqueue `(ConnectionId)` jobs deduped by a singleton key; reads paced by per-user quotas |
| Twice / parallel: two notifications for one mailbox arrive together | At most one queued and one running job per connection (`singletonKey = ConnectionId` on a `stately`-policy queue, so a notification during a run still causes one more read); the cursor update is conditional on the previous cursor, so a parallel run cannot move it backwards |

## Example — Standard, Bun + Drizzle

```ts
export async function SyncGmail(TenantId: string, ConnectionId: string) {
  const Conn = await LoadConnection(TenantId, ConnectionId)
  const Token = await FreshAccessToken(TenantId, ConnectionId, GoogleRefresh)
  let PageToken: string | undefined
  let NewestHistoryId = Conn.Config.HistoryId as string
  do {
    const Url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history")
    Url.searchParams.set("startHistoryId", Conn.Config.HistoryId)
    Url.searchParams.set("historyTypes", "messageAdded")
    if (PageToken) Url.searchParams.set("pageToken", PageToken)
    const Res = await OutboundFetch(Url.toString(), { Provider: "Gmail", method: "GET", Idempotent: true, headers: { Authorization: `Bearer ${Token}` } })
    if (Res.status === 404) return Boss.send("Gmail.FullResync", { TenantId, ConnectionId }, { singletonKey: ConnectionId })
    if (!Res.ok) throw new AppError("PROVIDER_REJECTED", 502, { Provider: "Gmail", Status: Res.status })
    const Page = GmailHistoryPage.parse(await Res.json())
    await EnqueueMessageFetches(TenantId, ConnectionId, Page.history ?? [])
    NewestHistoryId = Page.historyId
    PageToken = Page.nextPageToken
  } while (PageToken)
  await db.update(Connections).set({ Config: sql`jsonb_set("Config", '{HistoryId}', to_jsonb(${NewestHistoryId}::text))` })
    .where(and(eq(Connections.Id, ConnectionId), eq(Connections.TenantId, TenantId), sql`"Config"->>'HistoryId' = ${Conn.Config.HistoryId}`))
}
```

`GmailHistoryPage` is a Zod schema with bounded arrays; `EnqueueMessageFetches` inserts one row per message id into the inbox table (unique per connection and message id) and enqueues their fetch, so a re-run after a crash repeats nothing. The cursor moves only after every page was recorded, and only if no other run moved it first. `FreshAccessToken` is the single-flight refresh of `integrations/per-tenant-connections-credentials.md`; `GoogleRefresh` maps `invalid_grant` to the connection's auth error. Big-integer ids such as `historyId` stay strings.

Other stacks: Google's official client libraries handle retries and batching; keep them inside the adapter and still store the cursor yourself.

## Verify

- [ ] `[M]` The consent screen is "In production" before go-live; a token issued then still refreshes after 8 days.
- [ ] `[M]` A stale `historyId` triggers one bounded full resync and a new cursor.
- [ ] `[S]` A Drive notification with a wrong channel token returns 404 and calls no Google API.
- [ ] `[S]` The renewal job replaces every channel before its expiration in a 7-day test with a fake clock.
- [ ] `[A]` Impersonating a user outside the tenant's verified domain is refused.

## Pitfalls

- **Reading the change from the notification** → Gmail drops notifications above one per second, Drive sends no body → read through the cursor.
- **Asking for full mailbox or Drive scope "just in case"** → months of verification and a scared client → the narrowest scope.
- **Forgetting channel and watch renewal** → sync silently stops after days → renewal job with alerts.

## Related

`backend/auth/oauth.md` · `domains/booking/calendar-sync.md` · `integrations/google-sheets-sync.md` · `integrations/per-tenant-connections-credentials.md` · `security/incoming-webhook-verification.md` · `security/personal-data.md` · `backend/reliability/background-jobs.md`
