# Delivery status from providers

- **Situation:** "was the SMS delivered?", "the WhatsApp shows sent but the customer says nothing arrived", delivery reports (DLR) and status webhooks from SMS, WhatsApp, email and push providers, `delivered` arriving before `sent`, a webhook that arrives before we saved the provider's message id, "the status went back from delivered to sent", fallback to another channel when a message fails.
- **Skip when:** the provider is fire-and-forget for us (no status webhooks, no UI shows delivery) and nothing depends on delivery. Signature checks on incoming webhooks: `security/incoming-webhook-verification.md`; each channel's own codes: `domains/messaging/sms.md`, `domains/messaging/whatsapp.md`, `domains/messaging/email.md`, `domains/messaging/push.md`.
- **Decision:** every verified status webhook is stored first as `DeliveryEvents` rows (unique on `(Provider, ProviderMessageId, Status, OccurredAt)`) after the `ProcessedWebhooks` dedupe, and one `ApplyDeliveryStatus` step moves the send row to the highest-ranked status seen with `UPDATE … WHERE "StatusRank" < $rank`; the send job calls the same step right after it stores the provider's message id, so an event that arrived first is applied then. Status only moves up a fixed rank, never by arrival time; the tenant comes from our send row, never the payload. Rank values, status names and the no-report timeout are defaults when the project has none; the project's existing status names win. Signature verification, rank-forward updates and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One channel, status shown to staff, no automated action on it |
| Standard | Several channels and providers, fallback on failure, failure codes mapped, per-operator metrics |
| Advanced | Status feeds billing or SLAs, cost per message from reports, alerting per route |

## Rules

### Minimum — always, never cut

- The webhook verifies the signature on the raw body (`security/incoming-webhook-verification.md`), inserts into `ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)` (EventId = SHA-256 of the raw body when the provider sends none), stores the events, enqueues, and answers `200` within a second. No business logic in the request.
- Common statuses and ranks: `Queued` 10, `Sent` (accepted by the provider) 20, `NoReport` 25, `Failed` 30, `Delivered` 40, `Read` 50, `Bounced` 60 (email only: a bounce after delivery is real). Provider statuses map onto these in the adapter; an unmapped status is stored raw with rank 0 and alerts.
- The send row is updated only when the new rank is higher: `… SET "Status" = $s, "StatusRank" = $r WHERE "Provider" = $p AND "ProviderMessageId" = $id AND "StatusRank" < $r`. Arrival order never decides; a replay or a late `sent` is a no-op.
- `DeliveryEvents` keeps every event (provider status, our status, failure code, the provider's `OccurredAt` or `ReceivedAt` when it sends none, `ReceivedAt`), unique on `(Provider, ProviderMessageId, Status, OccurredAt)` so a replay is dropped; the send row is a cache of the highest one.
- The tenant is read from our send row found by `(Provider, ProviderMessageId)`; any tenant, user or phone in the payload is ignored. A status API (`GET /messages/:id`) loads by id and `TenantId`; another tenant's id is `404`.
- Provider error texts are stored for staff, never shown to end users or put in logs with the recipient's number.

### Standard — adds

- Failure codes map to our enum `InvalidNumber`, `NotOnChannel`, `Blocked`, `OptedOut`, `Unreachable`, `SpamRejected`, `TemplateProblem`, `ProviderError`, each tagged permanent or transient. Permanent `InvalidNumber` or `NotOnChannel` marks the contact's channel unreachable; `OptedOut` writes a withdrawal (`domains/messaging/consent-quiet-hours.md`).
- A job every 15 minutes moves `Sent` rows with no report after the channel's timeout (SMS 6 h, WhatsApp 24 h, push and email none) to `NoReport`; a later real report still wins because its rank is higher.
- Fallback to the next channel happens once, from the apply step, when a row reaches `Failed` (permanent) or `NoReport` for a category the owner allows, through `EnqueueMany` with `DedupeKey` `Fallback:<SendId>` (`domains/messaging/notifications.md`).
- Webhook batches are applied set-based: one `INSERT` for the events, one `UPDATE … FROM` over the distinct message ids, never one round trip per event.
- Metrics per provider, channel and (for SMS) operator: delivered within 1 minute, delivered at all, failed by code. A drop below the threshold alerts and can switch the route (`domains/messaging/sms.md` failover).

### Advanced — adds

- Price per message from the report stored on the row; a monthly job reconciles counts and cost with the provider invoice.
- Delivery SLAs per category ("OTP delivered within 30 s for 95%") with an alert on breach.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `delivered` arrives before `sent` | Row goes to `Delivered` (40); the later `sent` (20) updates nothing |
| Webhook arrives 200 ms before the send job saved `ProviderMessageId` | The event is stored; the apply step finds no row; the send job applies stored events right after saving the id, so the row ends `Delivered` |
| The same webhook delivered 3 times | `ProcessedWebhooks` unique key: stored and applied once; `200` every time |
| SMS report `Failed`, code "unknown subscriber" | `Failed` / `InvalidNumber` (permanent); the phone is marked unreachable; one fallback per the category rule |
| No SMS report after 6 h | `NoReport`; fallback once if allowed; a `Delivered` report the next day still moves the row to `Delivered`, and the fallback stays recorded |
| Email `Delivered`, then an async bounce 2 h later | `Bounced` (60) wins; the address is suppressed (`domains/messaging/email.md`) |
| Provider adds a new status string | Stored raw with rank 0 and an alert; the row keeps its current status; nothing crashes |
| Forged webhook without a valid signature, or naming another tenant's message | `401`, nothing stored; a valid payload's tenant fields are ignored, the tenant comes from our row |
| Tenant B calls `GET /messages/<tenant A id>` | `404 MESSAGE_NOT_FOUND`, identical to a missing id |
| Data at 100×: 5M events a day, bursts of 1,000 per webhook | One multi-row insert and one set-based update per batch; `DeliveryEvents` partitioned by month on `OccurredAt` (plus a `DEFAULT` partition for late or odd timestamps; a unique key on a partitioned table must contain the partition column, so it is `(Provider, ProviderMessageId, Status, OccurredAt)`) with index `(Provider, ProviderMessageId)`; send rows unique on `(Provider, ProviderMessageId)` |
| Twice / parallel: two workers apply the same message id | The rank-conditional update lets one change the row; the fallback `DedupeKey` lets one fallback through |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const StatusRank: Record<TDeliveryStatus, number> = { Unknown: 0, Queued: 10, Sent: 20, NoReport: 25, Failed: 30, Delivered: 40, Read: 50, Bounced: 60 }

export async function StoreDeliveryEvents(Tx: TTx, Provider: string, Events: TDeliveryEvent[]) {
  if (Events.length === 0) return []
  const Rows = Events.map((E) => ({ ...E, Provider, Rank: StatusRank[E.Status] }))
  await Tx.insert(DeliveryEvents).values(Rows).onConflictDoNothing()
  return [...new Set(Events.map((E) => E.ProviderMessageId))]
}

export async function ApplyDeliveryStatus(Tx: TTx, Provider: string, MessageIds: string[]) {
  if (MessageIds.length === 0) return []
  const Changed = await Tx.execute<{ Id: string; TenantId: string; Status: TDeliveryStatus; Category: string }>(sql`
    UPDATE "SmsSends" S
    SET "Status" = E."Status", "StatusRank" = E."Rank", "StatusAt" = E."OccurredAt", "FailureCode" = E."FailureCode"
    FROM (
      SELECT DISTINCT ON ("ProviderMessageId") "ProviderMessageId", "Status", "Rank", "OccurredAt", "FailureCode"
      FROM "DeliveryEvents"
      WHERE "Provider" = ${Provider} AND "ProviderMessageId" IN (SELECT jsonb_array_elements_text(${JSON.stringify(MessageIds)}::jsonb))
      ORDER BY "ProviderMessageId", "Rank" DESC, "OccurredAt" DESC
    ) E
    WHERE S."Provider" = ${Provider} AND S."ProviderMessageId" = E."ProviderMessageId" AND S."StatusRank" < E."Rank"
    RETURNING S."Id", S."TenantId", S."Status", S."Category"`)
  const Fallbacks = [...Changed].filter((R) => R.Status === "Failed" || R.Status === "NoReport")
  for (const R of Fallbacks.filter((F) => FallbackAllowed(F.Category))) {
    await EnqueueMany(Tx, R.TenantId, [{ Name: "FallbackChannel", Data: { SendId: R.Id }, DedupeKey: `Fallback:${R.Id}` }])
  }
  return [...Changed]
}

App.post("/webhooks/sms/:Provider", async (C) => {
  const Provider = C.req.param("Provider")
  const Raw = await C.req.text()
  const Connection = await VerifyProviderSignature(Provider, Raw, C.req.raw.headers)
  if (!Connection) return C.text("Invalid", 401)
  const EventId = createHash("sha256").update(Raw).digest("hex")
  await Db.transaction(async (Tx) => {
    const [Fresh] = await Tx.insert(ProcessedWebhooks).values({ Provider, ConnectionId: Connection.Id, EventId })
      .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
    if (!Fresh) return
    const Ids = await StoreDeliveryEvents(Tx, Provider, ParseDeliveryReport(Provider, Raw))
    await ApplyDeliveryStatus(Tx, Provider, Ids)
  })
  return C.text("Ok")
})
```

The send job, after the provider accepts, runs `UPDATE "SmsSends" SET "ProviderMessageId" = $id, "Status" = 'Sent', "StatusRank" = 20 WHERE "Id" = $send AND "TenantId" = $t AND "StatusRank" < 20` and then `ApplyDeliveryStatus(Tx, Provider, [$id])`. The `IN (SELECT jsonb_array_elements_text(…))` form passes the list as one parameter (no `= ANY(${Array})`). For large batches, move `ApplyDeliveryStatus` into a job and keep the webhook to the insert. The apply step is the one place that finds a row without knowing its tenant: it matches only on `(Provider, ProviderMessageId)` and runs under the webhook worker's role that is allowed to bypass RLS (`security/least-privilege-db-roles.md`); everything after it uses the row's `TenantId`. The same shape serves `EmailSends`, `WhatsAppMessages` (`Wamid`) and `PushSends`. The `UPDATE … FROM (DISTINCT ON …)` statement, the partitioned unique key and two concurrent applies (the second updates nothing) were run on PostgreSQL 16. The `NoReport` job moves rows through the same rank rule and calls the same fallback enqueue.

## Verify

- [ ] `[M]` Posting `delivered` then `sent` leaves the row `Delivered`.
- [ ] `[M]` A webhook with one byte changed gets `401` and stores nothing.
- [ ] `[M]` A webhook posted before the send job saved the id ends with the right status after the job runs.
- [ ] `[S]` A permanent failure triggers exactly one fallback, even when the report is replayed.
- [ ] `[S]` A row with no report after the timeout becomes `NoReport`; a later `Delivered` still wins.
- [ ] `[A]` The monthly count and cost per provider matches the invoice within the alert threshold.

## Pitfalls

- **Last webhook wins** → `sent` arriving late overwrites `delivered` → rank-conditional update.
- **Dropping events for unknown message ids** → statuses lost whenever the webhook beats the send job → store events, apply when the id is saved.
- **Taking the tenant from the payload** → a crafted report changes another tenant's rows → tenant from our send row.
- **Automatic fallback on a timeout with no dedupe** → the customer gets SMS and WhatsApp twice each → one fallback per send by `DedupeKey`.

## Related

`security/incoming-webhook-verification.md` · `domains/messaging/notifications.md` · `domains/messaging/sms.md` · `domains/messaging/whatsapp.md` · `domains/messaging/email.md` · `domains/messaging/push.md` · `backend/reliability/background-jobs.md`
