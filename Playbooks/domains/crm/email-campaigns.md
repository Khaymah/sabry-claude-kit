# Email campaigns

- **Situation:** newsletters and marketing emails built in our app to a list or segment, "ابعت الحملة لكل العملاء", scheduled sends, unsubscribe link, sending 100k emails in batches, a send that crashed half-way, open and click stats.
- **Skip when:** campaigns run in a marketing tool (Mailchimp, Brevo campaigns) and we only sync contacts to it. Transactional email (receipts, resets): `domains/messaging/email.md`.
- **Decision:** at send time the audience is frozen into `CampaignRecipients` rows (one per contact, unique per campaign), filtered by consent and the suppression list; batches of recipients are sent by idempotent jobs that claim rows with `FOR UPDATE SKIP LOCKED` and mark each one sent with the provider's message id, so a crash or retry resumes without sending anyone twice. Field names, rates and codes below are defaults when the project has none; the owner's provider and rules win. Tenant filter, consent, suppression and idempotent sending stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few hundred recipients, one-off sends, provider adapter from `domains/messaging/email.md` |
| Standard | Segments, scheduled sends, tens of thousands of recipients, unsubscribe, stats |
| Advanced | Hundreds of thousands per send, several tenants sending from their own domains, A/B tests, throttling per domain |

## Rules

### Minimum — always, never cut

- Marketing goes only to contacts with marketing consent (`MarketingOptIn = true`, with source and time); a contact without it is skipped and counted as such.
- Every marketing email has a one-click unsubscribe link (signed token, no login) and `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers; unsubscribing works even if the campaign is deleted.
- The suppression list (bounces, complaints, unsubscribes) from `domains/messaging/email.md` is checked for every recipient; unsubscribes are per tenant and per category (marketing), never stopping transactional email.
- Sending happens in background jobs, never in the request that pressed "Send" (`backend/reliability/background-jobs.md`).
- Every query and job is scoped by tenant; a campaign never reads another tenant's contacts or suppression rows.

### Standard — adds

- Campaign statuses: `draft → scheduled → sending → sent`, plus `paused`, `canceled`, `failed`. Transitions through one function with `UPDATE … WHERE "Status" = $from RETURNING`.
- Snapshot at the start of sending (or at schedule time if the owner prefers): `INSERT INTO "CampaignRecipients" … SELECT` from the segment members (`domains/crm/customer-segments.md`) minus suppressed and non-consenting, deduped by normalised email, with unique `(TenantId, CampaignId, EmailNormalized)`.
- The snapshot is the audience: contacts added to the segment afterwards are not included; contacts who unsubscribe after the snapshot are skipped at send time by a re-check per batch.
- Batch jobs claim N rows (default 500) with `Status = 'pending' … FOR UPDATE SKIP LOCKED`, send, then set `Status = 'sent'`, `ProviderMessageId`, `SentAt` per row. Provider idempotency key = recipient row id.
- Rate per tenant and per provider account (default from `SystemSettings`), so one big campaign does not starve transactional email; transactional uses its own queue.
- Retries: transient provider errors (`429`, `5xx`, timeout) retry with backoff per batch; permanent rejects (invalid address, suppressed at provider) mark the row `failed` with the reason and are not retried.
- Bounce and complaint webhooks update the recipient row and the suppression list; a complaint rate above a threshold (default 0.3%) pauses the campaign and alerts.
- Scheduled sends store `ScheduledAt timestamptz` from a local time and zone (`backend/data/time-zones.md`); a scheduled job starts it through the guarded `scheduled → sending` transition, so a second start finds no row and does nothing.
- Template variables are escaped HTML; missing variables use a fallback set in the campaign, never raw `{{FirstName}}`. Arabic templates render RTL (`domains/messaging/email.md`).
- Stats (sent, delivered, opened, clicked, bounced, unsubscribed) are counts over recipient rows or event tables, not counters incremented from app code.

### Advanced — adds

- Per-tenant sending domains with SPF, DKIM and DMARC verified before first send; until verified, a shared domain with the tenant's reply-to.
- Throttling per receiving domain (gmail.com, yahoo.com) and warm-up for new domains.
- A/B subject tests on a sample, the winner sent to the rest after N hours.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Contact in the segment twice (two contacts, same email) | One recipient row; unique `(TenantId, CampaignId, EmailNormalized)` |
| Contact unsubscribes while the campaign is sending | Their pending row is skipped at the batch re-check and marked `skipped` with reason `unsubscribed` |
| Worker crashes after the provider accepted a batch but before rows were marked | Rows stay `sending` with `ClaimedAt`; a sweeper re-queues stale `sending` rows; the resend carries the recipient row id as the provider idempotency key, so nobody gets two; for a provider without keys, stale rows are reconciled against the provider log before any resend |
| Provider returns `429` on batch 37 of 200 | Batch retried with backoff; earlier batches untouched; campaign stays `sending` |
| Owner pauses mid-send | Status `paused`; workers check status before each batch and stop; resume continues from pending rows |
| Campaign scheduled for 10:00 Cairo, server in UTC | Starts at 08:00Z in winter and 07:00Z in summer (Egypt has DST again since 2023); the zone decides, never a fixed offset |
| Contact deleted or anonymised after the snapshot | Re-check per batch skips them; no email to an erased person |
| Old contacts with no consent recorded | Treated as not consented for marketing until the owner imports consent with a source; they are excluded and counted |
| Data at 100×: 1M recipients | Snapshot is one `INSERT … SELECT` in batches of 50k; sending is many parallel claim-and-send jobs reading a partial index `(CampaignId, Id) WHERE "Status" = 'pending'`; skipped rows are marked in one statement per batch; stats come from `(CampaignId, Status)` counts |
| Tampered unsubscribe token, or a campaign id from another tenant | Token HMAC verified with a constant-time compare: invalid → `400`, nothing changed, no hint whether the email exists; the foreign campaign → `404` |
| Twice / parallel: "Send" clicked twice, or the scheduler fires twice | The `draft/scheduled → sending` transition succeeds once; the second gets `409 CAMPAIGN_ALREADY_SENDING`; the snapshot insert is unique per campaign |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SendCampaignBatch(Job: { data: { TenantId: string; CampaignId: string } }) {
  const { TenantId, CampaignId } = Job.data
  const Campaign = await LoadCampaign(TenantId, CampaignId)
  if (!Campaign || Campaign.Status !== "sending") return
  const Claimed = await db.transaction(async (Tx) => {
    const Rows = await Tx.select().from(CampaignRecipients)
      .where(and(eq(CampaignRecipients.TenantId, TenantId), eq(CampaignRecipients.CampaignId, CampaignId), eq(CampaignRecipients.Status, "pending")))
      .orderBy(CampaignRecipients.Id).limit(500).for("update", { skipLocked: true })
    if (Rows.length) await Tx.update(CampaignRecipients).set({ Status: "sending", ClaimedAt: new Date() })
      .where(and(eq(CampaignRecipients.TenantId, TenantId), inArray(CampaignRecipients.Id, Rows.map((R) => R.Id))))
    return Rows
  })
  if (!Claimed.length) return FinishCampaign(TenantId, CampaignId)
  const Eligible = await FilterStillEligible(TenantId, Claimed)
  await MarkRecipients(TenantId, Claimed.filter((R) => !Eligible.has(R.Id)).map((R) => R.Id), "skipped")
  for (const R of Claimed.filter((R) => Eligible.has(R.Id))) {
    const Result = await SendEmail({ To: R.Email, Template: Campaign.TemplateId, Vars: R.Vars, IdempotencyKey: R.Id })
    await MarkRecipient(TenantId, R.Id, "sent", Result.MessageId)
  }
  await Boss.send("SendCampaignBatch", Job.data)
}
```

`FilterStillEligible` re-reads suppression, consent and deletion for the claimed ids in one query. `MarkRecipients` is one `UPDATE … WHERE "TenantId" = $t AND inArray("Id", ids)`; `MarkRecipient` filters by tenant too.

## Verify

- [ ] `[M]` A suppressed or non-consenting contact in the segment receives nothing.
- [ ] `[M]` The unsubscribe link works without login and with the campaign deleted.
- [ ] `[S]` Kill the worker mid-campaign and restart: every recipient gets exactly one email.
- [ ] `[S]` Double "Send" creates one snapshot and one run.
- [ ] `[A]` A complaint rate above the threshold pauses the campaign automatically.

## Pitfalls

- **Looping over the live segment while sending** → audience changes mid-send, duplicates on retry → snapshot rows.
- **Marketing and transactional on one queue** → password resets wait behind 100k newsletters → separate queues and rates.
- **Counting stats in app counters** → drift after retries → derive from recipient rows.

## Related

`domains/messaging/email.md` · `domains/crm/customer-segments.md` · `backend/reliability/background-jobs.md` · `backend/reliability/idempotency.md` · `security/personal-data.md`
