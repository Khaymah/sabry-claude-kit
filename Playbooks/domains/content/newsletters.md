# Newsletters for publishers

- **Situation:** a "subscribe to our newsletter" box on a news site, blog or creator page: topics (daily digest, weekly picks, breaking), confirm-your-email, the morning digest built from yesterday's articles, a public archive of past issues, paid newsletters, importing an old list; "someone subscribed my email 200 times", "the digest went out empty", "Gmail puts us in spam", "unsubscribed people still get it".
- **Skip when:** the sending engine itself (audience snapshot, batches, provider ids, bounces, stats): `domains/crm/email-campaigns.md`, which this file feeds; transactional emails (`domains/messaging/email.md`); a hosted newsletter platform (Substack, beehiiv, Mailchimp) owns the list and we only embed its form.
- **Decision:** a public signup creates or refreshes one `NewsletterSubscribers` row unique per `(TenantId, EmailNormalized)` in `Pending` state and sends at most one confirmation email per address per Cairo day, answering `202` with the same body whatever the address's state, so the form can neither enumerate subscribers nor bomb an inbox; only a confirmed (double opt-in) or already-verified account email becomes `Active`; each issue is a frozen snapshot unique per `(TenantId, TopicId, IssueDate)`, built from articles published in the previous tenant-zone day and skipped when there are none, then handed to the campaign sender with consent and suppression rechecked per batch. Limits, times and codes are defaults when the project has none; the owner's provider and rules win. Tenant filter, double opt-in for public forms, one-click unsubscribe and validation at the edge stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One list, signup with double opt-in, one-click unsubscribe, manual issues |
| Standard | Topics, automatic daily or weekly digests, archive, preferences page, imports with consent proof |
| Advanced | Paid newsletters, large lists (500k+), sunset policy and engagement-based sending |

## Rules

### Minimum — always, never cut

- `NewsletterSubscribers(Id, TenantId, EmailNormalized, Status, ConsentSource, ConsentAt, ConsentIp, ConfirmTokenHash, ConfirmExpiresAt, PendingTopicIds, ConfirmedAt, UnsubscribedAt)`, `Status` = `Pending | Active | Unsubscribed | Bounced | Complained`; email trimmed, lowercased, at most 254 characters.
- The signup response is always `202 { Status: "CheckInbox" }`: the same for new, pending, active, bounced and unsubscribed addresses (`security/enumeration-attacks.md`).
- Confirmation token: 32 random bytes in the link, SHA-256 in the row, valid 48 hours, single use; an expired or unknown token → `410 LINK_EXPIRED` with a "send again" form.
- At most one confirmation email per address per tenant-zone day (outbox `DedupeKey = NewsletterConfirm:<SubscriberId>:<Day>`), plus per-IP limits on the form (`429 RATE_LIMITED`) and a honeypot field; a filled honeypot gets the same `202` and sends nothing.
- Every issue carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` with a signed token, and a visible link; unsubscribing works without login and takes effect for batches not yet sent (`domains/crm/email-campaigns.md`).
- Bounces and complaints set `Bounced` / `Complained` from the provider's webhooks and add the address to the suppression list; only a new double opt-in can make it `Active` again.

### Standard — adds

- Topics: `NewsletterTopics(Id, TenantId, Name, Schedule, SendAtLocal)` and `SubscriberTopics(TenantId, SubscriberId, TopicId)` unique on the last two; a preferences page reached by a signed link lets the reader change topics or leave everything.
- A signed-in user with a verified account email subscribes as `Active` immediately with `ConsentSource = 'Account'`, no confirmation email.
- Digest: a job at each topic's `SendAtLocal` in the tenant zone (default 07:00 `Africa/Cairo`) selects articles published within `DayBounds(yesterday)` through `PublicPost` of `domains/content/blog-news-publishing.md`; zero articles → no issue that day.
- `NewsletterIssues(Id, TenantId, TopicId, IssueDate, Subject, Html, Status)` unique on `(TenantId, TopicId, IssueDate)`; the HTML is rendered once from a versioned template, with article titles and summaries escaped and links built from `SiteUrl`, then frozen; the campaign sender snapshots `Active` subscribers of the topic at send time.
- Links in issues go through a click route signed per issue and URL (`security/open-redirect.md`); opens are reported as approximate (privacy proxies pre-fetch images) and never used alone to judge engagement.
- Archive: sent public issues are pages at `/newsletters/<topic>/<IssueDate>`; issues of paid topics are not in the archive.
- Imports: rows come with consent source and date per address; without proof they enter as `Pending` and get one confirmation email; addresses on the suppression list are skipped (`backend/files/idempotent-imports.md`).
- Sending domain with SPF, DKIM and DMARC aligned before the first issue; complaint rate above 0.3% pauses the topic (`devops/email-deliverability-dns.md`).

### Advanced — adds

- Paid topics: recipients are `Active` subscribers with an active entitlement at snapshot time (`domains/content/paywall-content.md`); the email body is the full text, accepted as forwardable; links to the site re-check access.
- Sunset: subscribers with no click in 180 days get one re-engagement issue, then move to `Unsubscribed` with `UnsubscribedReason = 'Inactive'`.
- Per-domain throttles for 500k+ sends and send-time spread over 30 minutes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A bot submits a victim's email 200 times | Per-IP limits stop most; at most one confirmation email per day reaches the address; every response is the same `202` |
| An already active subscriber submits the form | Same `202`; no confirmation email; at most one "manage your subscription" email per day |
| Address that complained last month signs up again | Same `202`; one confirmation email; becomes `Active` only after the click |
| Confirmation link clicked twice, or after 48 hours | First click activates and clears the token; a second click or one after 48 hours gets `410 LINK_EXPIRED`, whose page says an already confirmed address stays subscribed and offers "send again" |
| "Ahmed@Gmail.com " and "ahmed@gmail.com" | One row by `EmailNormalized`; the first `Pending` row is refreshed, not duplicated |
| Digest day with no published articles | No issue row, no send, nothing logged as failed |
| Article published at 23:55 Cairo, digest at 07:00 next day | Included: the window is the previous Cairo day, not the previous UTC day |
| Reader unsubscribes while the issue is being sent | Batches not yet sent recheck status and skip them; at most the batch already in flight reaches them |
| Attacker sends a forged unsubscribe token or another tenant's subscriber id | Signature check fails → `404`; nothing changes |
| Data at 100×: 800k subscribers on the daily topic | Snapshot by one `INSERT … SELECT` into campaign recipients; batches of 500 by `SKIP LOCKED` jobs; the issue HTML rendered once, not per recipient (personalisation only by merge tags) |
| Twice / parallel: the digest job runs on two workers at 07:00 | Unique `(TenantId, TopicId, IssueDate)`: one issue row; the second worker's insert does nothing and it exits |

## Example — Standard, Bun + Hono + Drizzle

```ts
const SubscribeInput = z.object({ Email: z.string().trim().toLowerCase().max(254).pipe(z.email()), TopicIds: z.array(z.uuid()).min(1).max(20), Website: z.string().max(200).optional() })

export async function Subscribe(TenantId: string, Zone: string, Input: unknown, Ip: string) {
  const I = SubscribeInput.parse(Input)
  if (I.Website) return { Status: "CheckInbox" as const }
  const Day = new Intl.DateTimeFormat("en-CA", { timeZone: Zone }).format(new Date())
  await Db.transaction(async (Tx) => {
    const Topics = await Tx.select({ Id: NewsletterTopics.Id }).from(NewsletterTopics)
      .where(and(eq(NewsletterTopics.TenantId, TenantId), inArray(NewsletterTopics.Id, I.TopicIds), eq(NewsletterTopics.IsPublic, true)))
    if (Topics.length !== new Set(I.TopicIds).size) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "TopicIds", Code: "invalid_topic" }])
    const [Sub] = await Tx.insert(NewsletterSubscribers).values({
      TenantId, EmailNormalized: I.Email, Status: "Pending", ConsentSource: "SignupForm", ConsentAt: new Date(), ConsentIp: Ip, PendingTopicIds: Topics.map((T) => T.Id),
    }).onConflictDoUpdate({
      target: [NewsletterSubscribers.TenantId, NewsletterSubscribers.EmailNormalized],
      set: { PendingTopicIds: Topics.map((T) => T.Id), ConsentIp: Ip, ConsentAt: new Date() },
      setWhere: sql`${NewsletterSubscribers.Status} <> 'Active'`,
    }).returning({ Id: NewsletterSubscribers.Id })
    if (!Sub) return
    await EnqueueMany(Tx, TenantId, [{ Name: "Newsletter.SendConfirm", Data: { SubscriberId: Sub.Id }, DedupeKey: `NewsletterConfirm:${Sub.Id}:${Day}` }])
  })
  return { Status: "CheckInbox" as const }
}

export async function ConfirmSubscription(TenantId: string, Token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(Token)) throw new AppError("LINK_EXPIRED", 410)
  const TokenHash = new Bun.CryptoHasher("sha256").update(Token).digest("hex")
  return Db.transaction(async (Tx) => {
    const [Sub] = await Tx.update(NewsletterSubscribers)
      .set({ Status: "Active", ConfirmedAt: new Date(), ConfirmTokenHash: null, UnsubscribedAt: null })
      .where(and(eq(NewsletterSubscribers.TenantId, TenantId), eq(NewsletterSubscribers.ConfirmTokenHash, TokenHash), gt(NewsletterSubscribers.ConfirmExpiresAt, sql`now()`), ne(NewsletterSubscribers.Status, "Active")))
      .returning({ Id: NewsletterSubscribers.Id, TopicIds: NewsletterSubscribers.PendingTopicIds })
    if (!Sub) throw new AppError("LINK_EXPIRED", 410)
    if (Sub.TopicIds.length) await Tx.insert(SubscriberTopics).values(Sub.TopicIds.map((TopicId) => ({ TenantId, SubscriberId: Sub.Id, TopicId }))).onConflictDoNothing()
    return { Status: "Active" as const }
  })
}
```

The token is created by the `Newsletter.SendConfirm` job, not here: it draws 32 random bytes, stores only the SHA-256 and a 48-hour expiry on the row with a guarded update (`Status <> 'Active'`), and sends the link, so no plain token ever sits in a table, the outbox included, and the newest email always carries the only valid token. The `DedupeKey` of subscriber plus Cairo day means a flood of submissions for one address yields one job, one email, that day. An active address returns no row from the upsert, so nothing is sent from this path; the "manage your subscription" email is a separate job with its own daily dedupe key. Topic ids go through `inArray`.

Other stacks: hosted platforms do double opt-in for you; if the form posts to them from our server, keep the same `202` response and rate limits on our side.

## Verify

- [ ] `[M]` 50 signups of one address in a day produce one confirmation email and identical responses.
- [ ] `[M]` An issue's headers include `List-Unsubscribe-Post: List-Unsubscribe=One-Click`; one POST to that URL unsubscribes.
- [ ] `[M]` A `Complained` address becomes `Active` only after a new confirmation click.
- [ ] `[S]` The digest job on a day without articles creates no issue; on a normal day, two parallel runs create one.
- [ ] `[S]` An article published at 23:55 Cairo appears in the next morning's digest.
- [ ] `[A]` A paid-topic issue is not sent to a subscriber whose entitlement ended yesterday.

## Pitfalls

- **"You are already subscribed" message on the form** → anyone can test which emails read the site → one `202` for all.
- **A confirmation email per submission** → the form becomes an inbox-bombing tool → one per address per day.
- **Digest window by UTC date** → articles published between local midnight and 02:00 (03:00 in summer) Cairo land in the wrong day's digest → `DayBounds` in the tenant zone.
- **Imported lists marked active without proof** → spam complaints and a blocked domain → pending plus confirmation.

## Related

`domains/crm/email-campaigns.md` · `domains/messaging/email.md` · `devops/email-deliverability-dns.md` · `domains/content/blog-news-publishing.md` · `domains/content/paywall-content.md` · `security/enumeration-attacks.md` · `security/captcha-bot-defence.md` · `security/privacy-law-egypt.md`
