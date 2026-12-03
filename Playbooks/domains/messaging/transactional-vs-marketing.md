# Transactional vs marketing streams

- **Situation:** "receipts started landing in spam after the newsletter", one sender for OTPs and offers, "can I put a discount in the order confirmation?", a campaign of 200,000 messages delaying password resets, Meta changed our WhatsApp template to marketing, a promotional SMS sender ID, users muting all app notifications because of promos.
- **Skip when:** the app sends only transactional messages (no offers, newsletters or re-engagement), or a marketing tool sends all marketing from its own domain and numbers. Consent and send hours for marketing: `domains/messaging/consent-quiet-hours.md`; campaign mechanics: `domains/crm/email-campaigns.md`.
- **Decision:** every message kind is fixed in a code catalog as `Transactional` or `Marketing` by its content (anything promotional is marketing, even inside a receipt), and each stream has its own sender identity per channel (email subdomain and provider stream or IP pool, SMS sender ID, WhatsApp number and template category, Android notification channel), its own queue and rate budget, and its own health checks that can pause it alone; marketing goes through consent and quiet-hour gates, transactional never does. Domains, sender names and thresholds are defaults when the project has none; the owner's providers and registered senders win. Separate reputations, consent for marketing, and transactional delivery never waiting on marketing are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any marketing at all next to transactional messages |
| Standard | Regular campaigns or lifecycle messages, several channels, more than a few thousand messages a day |
| Advanced | Tenants sending their own marketing, dedicated IPs, several brands or countries |

## Rules

### Minimum — always, never cut

- The catalog (`MessageKinds`) gives each kind its `Stream`; the caller cannot choose or override it. A kind's stream changes only by a reviewed code change.
- Content decides: an order confirmation with a "20% off your next order" block is `Marketing` (needs consent, honours quiet hours and unsubscribe). Keep transactional messages to the transaction; put offers in a separate marketing kind.
- Email: transactional from `mail.<domain>`, marketing from `news.<domain>`, each with its own SPF, DKIM and DMARC alignment, and a separate provider stream, configuration set or IP pool. Never send marketing from the root domain or the transactional subdomain.
- Marketing email carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`; transactional email does not need them and is never blocked by a marketing unsubscribe.
- Separate queues: transactional kinds run in the `Critical` or `Interactive` class, marketing in `Bulk` (`backend/reliability/job-priorities.md`), so a campaign can never delay an OTP or a reset.
- Suppression scope: a marketing unsubscribe or a complaint on a marketing message suppresses marketing only; a hard bounce or an invalid number is about the address and suppresses both streams.

### Standard — adds

- SMS: a separate registered sender ID for promotional traffic where the provider and operators require it (Egyptian operators register senders per brand and may treat promotional senders differently; confirm with the provider and keep it as a setting).
- WhatsApp: utility and authentication templates for transactional kinds, marketing templates for marketing kinds; the category comes from Meta's status webhook (`WhatsAppTemplates.Category`) and is re-read at send time, because Meta can re-categorise a template. A separate phone number for marketing keeps the transactional number's quality rating safe, but Meta's messaging limit (unique users per 24 h) is shared by every number in the business portfolio (Meta's messaging-limits page, checked 2026-12; confirm on its current page), so the transactional reserve of `domains/messaging/broadcast-throttling.md` still applies.
- Push: Android notification channels per stream (`orders`, `offers`) so a user can mute offers without muting orders; iOS marketing pushes respect the same marketing consent.
- Per-stream health: complaint rate, bounce rate and (WhatsApp) quality rating per stream and tenant; marketing complaints above 0.1% pause the marketing stream and alert (mailbox providers penalise senders near 0.3%); the transactional stream keeps sending.
- `Feedback-ID` header (`<kind>:<stream>:<tenant>:<sender>`) on email so mailbox provider dashboards report per stream.
- Transactional endpoints accept only catalog kinds with catalog fields; a free-text "send message" feature for tenants is a marketing kind with consent and unsubscribe.

### Advanced — adds

- Tenants who send their own marketing use their own verified domain or a per-tenant subdomain, so one tenant's complaints never hurt the others or the platform's receipts.
- Dedicated IPs only above steady volume (tens of thousands a day), warmed up gradually (`domains/messaging/broadcast-throttling.md`); below that, the provider's shared pool reputation is better.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Product owner adds a coupon banner to the order-confirmed email | The kind stays transactional only without the banner; the offer ships as a separate marketing kind sent with consent |
| Customer unsubscribes from offers | Marketing to her stops at the next batch; her receipts, OTPs and shipping updates continue |
| Marketing complaint rate reaches 0.15% in a day | Marketing stream paused for that tenant and alerted; transactional email from `mail.` unaffected |
| Hard bounce on a marketing email | Address suppressed for both streams; the next receipt to it is skipped and recorded as suppressed |
| A 1M-recipient campaign is queued while users sign up | OTP and reset jobs run on their reserved workers; their latency does not change |
| Meta re-categorises our "order update" template to marketing | Status webhook updates `Category`; sends with it now pass the marketing consent gate; an alert asks for a reworded utility template |
| Android user turns off the "offers" channel | Order pushes still show; the OS does not display offer pushes; nothing to do server-side |
| Tenant calls the transactional API with free text "50% off today" | `400 VALIDATION_FAILED`: transactional kinds take only catalog fields; free text exists only as a marketing kind |
| Tenant B's admin requests tenant A's stream health or pause state | `404`; stream health rows are read with the tenant filter |
| Data at 100×: 5M transactional and 20M marketing messages a month | Two queues with separate concurrency and provider rate budgets; per-stream counters aggregated hourly; suppression check one lookup per recipient batch |
| Twice / parallel: one order event produces a receipt and a cross-sell | Two kinds, two dedupe keys (`Order:<Id>:Receipt`, `Order:<Id>:CrossSell`); the cross-sell alone goes through consent and quiet hours |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TStream = "Transactional" | "Marketing"

export const MessageKinds = {
  OtpCode: { Stream: "Transactional", Queue: "Critical" },
  OrderShipped: { Stream: "Transactional", Queue: "Interactive" },
  InvoiceIssued: { Stream: "Transactional", Queue: "Interactive" },
  WeeklyOffers: { Stream: "Marketing", Queue: "Bulk" },
  CrossSellAfterOrder: { Stream: "Marketing", Queue: "Bulk" },
} as const satisfies Record<string, { Stream: TStream; Queue: "Critical" | "Interactive" | "Bulk" }>

export type TKind = keyof typeof MessageKinds

export function RouteFor(Kind: TKind, Channel: TChannel, TenantId: string) {
  const { Stream, Queue } = MessageKinds[Kind]
  const R = GetSetting<Record<TStream, TStreamRoute>>("Messaging.Routes")[Stream]
  return {
    Stream, Queue, NeedsConsent: Stream === "Marketing",
    EmailFrom: R.EmailFrom, ProviderStream: R.ProviderStream, SmsSender: R.SmsSender, WhatsAppPhoneNumberId: R.WhatsAppPhoneNumberId,
    AndroidChannel: Stream === "Marketing" ? "offers" : "orders",
    Headers: Channel === "Email" ? { "Feedback-ID": `${Kind}:${Stream}:${TenantId}:${R.EmailFrom.split("@")[1]}` } : {},
  }
}

export async function StreamPaused(Tx: TTx, TenantId: string, Stream: TStream, Channel: TChannel) {
  const [Row] = await Tx.select({ PausedAt: StreamHealth.PausedAt }).from(StreamHealth)
    .where(and(eq(StreamHealth.TenantId, TenantId), eq(StreamHealth.Stream, Stream), eq(StreamHealth.Channel, Channel), isNotNull(StreamHealth.PausedAt)))
  return Boolean(Row)
}

export async function PauseNoisyMarketing(Tx: TTx, Since: Date) {
  return Tx.execute(sql`
    INSERT INTO "StreamHealth" ("TenantId", "Stream", "Channel", "PausedAt", "Reason")
    SELECT "TenantId", 'Marketing', 'Email', now(), 'ComplaintRate'
    FROM "EmailSends"
    WHERE "Stream" = 'Marketing' AND "SentAt" >= ${Since.toISOString()}::timestamptz
    GROUP BY "TenantId"
    HAVING count(*) >= 1000 AND count(*) FILTER (WHERE "Complained") > count(*) * 0.001
    ON CONFLICT ("TenantId", "Stream", "Channel") DO UPDATE SET "PausedAt" = EXCLUDED."PausedAt", "Reason" = EXCLUDED."Reason"
    WHERE "StreamHealth"."PausedAt" IS NULL
    RETURNING "TenantId"`)
}
```

The send job asks `RouteFor` for the sender and queue, checks `StreamPaused` for marketing, and for marketing runs `MarketingGate` from `domains/messaging/consent-quiet-hours.md`. `PauseNoisyMarketing` runs hourly over the last 24 hours on an index `("Stream", "SentAt")`, needs at least 1,000 sends before judging, and alerts with the returned tenants; un-pausing is a staff action with an audit row. The statement was run on PostgreSQL 16: a tenant with 2 complaints in 1,000 is paused, one with 1 in 1,000 is not, and a second run returns nothing. The 0.1% and 0.3% figures follow Gmail's sender guidelines; confirm other mailbox providers' current thresholds.

## Verify

- [ ] `[M]` `grep` finds no send call that passes a stream or sender chosen by the caller; all go through `RouteFor`.
- [ ] `[M]` Unsubscribing from marketing leaves the next receipt and OTP delivered.
- [ ] `[M]` DNS for `mail.` and `news.` each pass SPF, DKIM and DMARC alignment (checked with the provider's domain test).
- [ ] `[S]` A 100k campaign in the queue does not raise OTP send latency above its SLO in a load test.
- [ ] `[S]` Seeded complaints above 0.1% pause marketing only; transactional sends continue.
- [ ] `[A]` A tenant with its own domain sends marketing only after DNS verification.

## Pitfalls

- **One domain and one IP for everything** → a newsletter complaint spike sends receipts to spam → separate subdomains and streams.
- **"It's transactional because it goes to customers who ordered"** → promos without consent, legal and reputation risk → classify by content.
- **One queue** → OTPs wait behind a campaign → separate queues with reserved workers.
- **Using the same WhatsApp number for heavy marketing** → quality drops and order updates get limited → separate number plus the transactional reserve on the shared portfolio limit.

## Related

`domains/messaging/consent-quiet-hours.md` · `domains/messaging/email.md` · `domains/messaging/whatsapp.md` · `domains/messaging/push.md` · `domains/crm/email-campaigns.md` · `backend/reliability/job-priorities.md` · `domains/messaging/broadcast-throttling.md`
