# Call logs and telephony

- **Situation:** logging sales and support calls on the customer's timeline, a cloud PBX or call-center provider sending call events, click-to-call from the CRM, "show who is calling before I answer", missed calls that nobody returned, call recordings, reps calling from their own mobile SIM, "the call shows 3 times", calls per rep per day.
- **Skip when:** calls are only typed as notes by hand with no provider (log them as activities, `domains/crm/activities-timeline.md`). SMS sending: `domains/messaging/sms.md`.
- **Decision:** every call is a `Calls` row unique on `(TenantId, Provider, ExternalCallId)`, filled from verified provider webhooks whose status only moves forward; the caller is matched by the `NormalizePhone` value against contact identifiers, and when the call ends one `Activities` row (`Type = 'call'`, `Source` = provider, `ExternalId` = call id) and, for a missed inbound call, one callback task are created idempotently; duration comes from provider timestamps, recordings are copied to private storage and played through short signed URLs to users whose scope covers the contact. Names and defaults apply when the project has none; the owner's provider wins. Signature check, tenant from our connection row, scope on recordings and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Reps log calls by hand with outcome and duration; one activity per call |
| Standard | A cloud PBX or call center: webhooks, caller matching, click-to-call, missed-call callbacks, recordings |
| Advanced | Several providers or numbers per tenant, live screen-pop, call queues and agent stats, recording retention per tenant, transcription |

## Rules

### Minimum — always, never cut

- `Calls(TenantId, Id, ConnectionId, Provider, ExternalCallId, Direction, FromE164, ToE164, ContactId, UserId, Status, StatusRank, StartedAt, AnsweredAt, EndedAt, DurationSeconds, RecordingKey, Outcome)`; unique `(TenantId, Provider, ExternalCallId)`.
- Manual logs validate at the edge: `DurationSeconds` integer 0–14,400, `StartedAt` not more than 5 minutes in the future, `Outcome` from a tenant list (answered, no answer, busy, wrong number, call back later), note at most 2,000 characters → `400 VALIDATION_FAILED` otherwise.
- Phone numbers go through `NormalizePhone` before matching or storing; the raw provider string is kept only for display.
- A user logs or plays calls only for contacts in their CRM scope (`domains/crm/territories-teams.md`); another tenant's or out-of-scope call id → `404`.
- Recording URLs, provider tokens and full numbers are never written to logs (`security/log-scrubbing-pii.md`).

### Standard — adds

- Webhooks: verify the provider's signature on the raw body, take the tenant from our `Connections` row for the provider account (`integrations/per-tenant-connections-credentials.md`), record each event in `ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)`, answer `200`, process in a job (`security/incoming-webhook-verification.md`).
- Status ranks: `Initiated 0 < Ringing 1 < Answered 2 < Completed/Missed/Failed 3`; an update applies only `WHERE "StatusRank" < $new`, so a late `ringing` never overwrites `completed`.
- Duration = `EndedAt - AnsweredAt` from provider timestamps; an unanswered call has 0 talk time and its ring time separately.
- Matching: `ContactIdentifiers` exact match on the E.164 value; one match links the call; a number marked shared or matching several contacts links none and shows the candidates; no match keeps the number and lists the call under "unknown callers" with a "create lead" action. Spam or withheld numbers never create contacts automatically.
- On the terminal status, in one transaction: the activity with `ON CONFLICT DO NOTHING` on `(TenantId, Source, ExternalId)`; for an outbound call by the lead's owner, `FirstContactedAt` (`domains/crm/lead-assignment.md`); for a missed inbound call, a callback task for the contact's owner (or the team pool) due in 15 business minutes, unique per call.
- Click-to-call inserts the `Calls` row (`Initiated`, our id as the provider's reference) and commits, then calls the provider API through `backend/reliability/outbound-calls.md`; the webhooks complete the same row by reference. A provider error marks the row `Failed` and shows it.
- Recordings: a job downloads from the provider within its retention window, stores them in a private bucket under `<TenantId>/calls/<CallId>`, sets `RecordingKey`; playback is a 5-minute signed URL issued after the scope check (`backend/files/signed-urls-storage.md`). Retention per tenant (`backend/data/data-retention.md`); whether callers must hear a recording notice is a dated rule the owner's lawyer confirms (`security/privacy-law-egypt.md`).
- Reps calling from a mobile SIM: an Android app cannot rely on reading the phone's call log (Google Play restricts that permission; confirm the current policy), so the CRM app dials through `tel:` and, when the user returns, asks for the outcome and records `Source = 'mobile'` with the measured time flagged approximate.

### Advanced — adds

- Screen-pop: the `ringing` event publishes a realtime hint to the agent the PBX rang (`backend/api/realtime-sse.md`); the client fetches the contact through the normal scoped API.
- Agent stats (answered rate, average handle time, missed-call return time) from stored calls, per day in the tenant zone.
- Transcription and summary as a job on the stored recording (`ai/support-ai-agent.md`), with the tenant's consent setting.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `completed` arrives before `ringing` | `completed` stored; the late `ringing` matches no row on the rank condition and changes nothing |
| The same `completed` event delivered 3 times | One `ProcessedWebhooks` row, one call update, one activity, one task |
| Caller `0100 123 4567` and contact stored `+201001234567` | Both normalise to the same value; the call links to the contact |
| Number shared by two contacts (a company switchboard) | Call not linked; the agent picks the contact; no activity on the wrong customer |
| Missed inbound call at 22:00 Thursday | Callback task due Sunday 09:15 in the tenant calendar; the customer gets the configured auto-SMS only if they have consent for it |
| Manual log with `DurationSeconds: 99999` or a date next week | `400 VALIDATION_FAILED` with both fields in `Details` |
| Forged webhook, or a real one for a provider account no tenant connected | Forged → `401`, nothing stored; unknown account → `200`, anomaly logged, no call row |
| Rep requests the recording of another team's customer | `404`; no signed URL is issued |
| Provider deleted the recording before our download | Job marks `RecordingUnavailable`, no retry loop; the call row stays |
| Data at 100×: a call center with 200k calls a day | One `Calls` table, not partitioned (a partitioned table's unique key must include the partition column, which breaks the `(TenantId, Provider, ExternalCallId)` upsert); index `(TenantId, FromE164, StartedAt DESC)` for "last calls from this number"; rows past retention deleted in batches; webhook path is one insert plus one job; recordings never in the database |
| Twice / parallel: click-to-call pressed twice | The client sends a `ClientRequestId`, unique on `(TenantId, UserId, ClientRequestId)`; the second press returns the first call, so the customer's phone rings once |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Rank = { Initiated: 0, Ringing: 1, Answered: 2, Completed: 3, Missed: 3, Failed: 3 } as const
type TStatus = keyof typeof Rank

const PhoneOrNull = (Raw: string) => { try { return NormalizePhone(Raw).Phone } catch { return null } }

export async function ApplyCallEvent(TenantId: string, ConnectionId: string, E: { CallId: string; Status: TStatus; From: string; To: string; Direction: "In" | "Out"; At: Date; AgentId: string | null }) {
  const From = PhoneOrNull(E.From)
  const To = PhoneOrNull(E.To)
  await db.transaction(async (Tx) => {
    await Tx.insert(Calls).values({ TenantId, ConnectionId, Provider: "Pbx", ExternalCallId: E.CallId, Direction: E.Direction, FromE164: From, ToE164: To, UserId: E.AgentId, Status: "Initiated", StatusRank: 0, StartedAt: E.At })
      .onConflictDoNothing({ target: [Calls.TenantId, Calls.Provider, Calls.ExternalCallId] })
    const [Call] = await Tx.update(Calls).set({
      Status: E.Status, StatusRank: Rank[E.Status],
      AnsweredAt: E.Status === "Answered" ? E.At : undefined,
      EndedAt: Rank[E.Status] === 3 ? E.At : undefined,
      DurationSeconds: Rank[E.Status] === 3 ? sql`COALESCE(EXTRACT(EPOCH FROM (${E.At.toISOString()}::timestamptz - ${Calls.AnsweredAt}))::int, 0)` : undefined,
    }).where(and(eq(Calls.TenantId, TenantId), eq(Calls.Provider, "Pbx"), eq(Calls.ExternalCallId, E.CallId), lt(Calls.StatusRank, Rank[E.Status])))
      .returning()
    if (!Call || Rank[E.Status] < 3) return
    if (E.Status === "Missed" && E.Direction === "In") await Enqueue(Tx, TenantId, "Calls.CreateCallbackTask", { CallId: Call.Id })
    const Party = E.Direction === "In" ? From : To
    const ContactId = Party ? await MatchSingleContact(Tx, TenantId, Party) : null
    if (!ContactId) return
    await Tx.update(Calls).set({ ContactId }).where(and(eq(Calls.TenantId, TenantId), eq(Calls.Id, Call.Id)))
    await Tx.insert(Activities).values({ TenantId, Type: "call", ContactId, AuthorId: Call.UserId ?? SystemUserId, OccurredAt: Call.StartedAt, Source: "Pbx", ExternalId: E.CallId, Body: "" })
      .onConflictDoNothing()
    if (E.Direction === "Out" && Call.UserId) await MarkFirstContactForContact(Tx, TenantId, ContactId, Call.UserId, E.At)
  })
}
```

`MatchSingleContact` returns an id only when exactly one non-shared contact identifier matches. The callback task is enqueued before matching, so a missed call from an unknown number still gets one (for the team pool); the handler inserts it with unique `(TenantId, SourceType, SourceId)`, so a retry creates one task. `NormalizePhone` throws `400 VALIDATION_FAILED` (`invalid_format`) on a withheld or malformed number; `PhoneOrNull` stores the call with a null number instead of failing the job. `MarkFirstContactForContact` applies `MarkFirstContact` of `lead-assignment.md` to the contact's open leads owned by that agent. Dates go into raw `sql` as ISO strings with `::timestamptz`; the driver rejects a JS `Date` there.

## Verify

- [ ] `[M]` A manual log with a future date or negative duration returns 400.
- [ ] `[S]` Replaying a provider's full event sequence twice, shuffled, yields one call with the final status and one activity.
- [ ] `[S]` A missed inbound call creates exactly one callback task for the contact owner.
- [ ] `[S]` A recording link requested by an out-of-scope rep returns 404; an issued link stops working after 5 minutes.
- [ ] `[A]` Screen-pop shows the contact only to the agent the PBX rang.

## Pitfalls

- **Trusting the duration the client sends from the provider widget** → inflated talk time in rep stats → provider timestamps.
- **Creating a contact for every unknown caller** → spam and wrong-number calls flood the CRM → "unknown callers" list.
- **Storing the provider's recording URL** → dead links and tokens in the database → copy to our storage.
- **Matching on the raw number string** → `010…` and `+2010…` treated as two people → `NormalizePhone`.

## Related

`domains/crm/activities-timeline.md` · `domains/crm/lead-assignment.md` · `domains/egypt/phone-numbers.md` · `domains/crm/contacts-dedup.md` · `security/incoming-webhook-verification.md` · `backend/files/signed-urls-storage.md`
