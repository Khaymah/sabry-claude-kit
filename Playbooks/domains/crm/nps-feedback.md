# NPS and customer feedback

- **Situation:** "قد ايه ممكن ترشحنا لصاحبك من 0 لـ 10", periodic Net Promoter Score surveys by email, SMS or WhatsApp, NPS per branch, product or account manager, calling back unhappy customers, "the same customer got the survey three times this month", "the score is 100 with two answers", bots posting to the survey link.
- **Skip when:** satisfaction with one solved ticket (`domains/support/csat-surveys.md`), or a long questionnaire built by admins (`domains/content/surveys-forms.md`), or a hosted survey tool owns sending and results.
- **Decision:** NPS is sent to a sampled set of contacts chosen by a job that claims each contact with a conditional update on `LastSurveyedAt` (default once per 90 days across all relationship surveys), through a `SurveySends` row whose link carries a random token stored only as a hash; the public page records nothing on `GET` and one response per send on `POST`, changeable until the send expires; the score is computed in integers from stored responses by response date in the tenant zone, shown only above a minimum sample, and every detractor answer creates one follow-up task for the account owner. Names and defaults apply when the project has none; the owner's survey rules win. Token hashing, one response per send, tenant from the send row and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One NPS question by email to customers, a score per month |
| Standard | Sampling and throttling, several channels, comment, detractor follow-up, NPS per segment and owner |
| Advanced | Several surveys and touchpoints, closed-loop reporting (time to call back), text themes from comments, per-tenant branding |

## Rules

### Minimum — always, never cut

- `SurveySends(TenantId, Id, Kind, ContactId, Channel, TokenHash, SentAt, ExpiresAt, SubjectType, SubjectId)` and `SurveyResponses(TenantId, Id, SendId, Score, Comment, RespondedAt, UpdatedAt)` with unique `(TenantId, SendId)`; `TokenHash` is unique on its own, because the public lookup happens before the tenant is known; `Kind = 'NPS'` here (`CSAT` uses the same tables).
- The link token is 32 random bytes (base64url); only its SHA-256 is stored; lookup is by hash, and the tenant comes from the send row. Unknown, malformed or another tenant's token → `404 SURVEY_NOT_FOUND`, same body for all.
- `Score` is an integer 0–10; `Comment` at most 1,000 characters, stored and shown as plain text (`security/xss-user-content.md`); anything else → `400 VALIDATION_FAILED`.
- `GET` of the survey page only renders the question (pre-selecting a score from the link is allowed); only a `POST` records, because mail scanners and link previews open every link in an email.
- After `ExpiresAt` (default 14 days) a `POST` → `410 SURVEY_EXPIRED`; nothing is stored.

### Standard — adds

- Sampling job per tenant, at a local hour from `SystemSettings`: eligible contacts are customers for at least 30 days, not flagged do-not-contact, with a reachable channel and no feedback opt-out (`domains/crm/consent-unsubscribes.md`); each is claimed with `UPDATE "Contacts" SET "LastSurveyedAt" = now() WHERE … AND ("LastSurveyedAt" IS NULL OR "LastSurveyedAt" < now() - interval '90 days') RETURNING`, so parallel runs or other surveys cannot double-send.
- Sends go out through the channel jobs (`domains/messaging/email.md`, `domains/messaging/whatsapp.md` with an approved utility template, `domains/messaging/sms.md`), after commit; WhatsApp quick-reply buttons arrive through the verified webhook and are recorded as the response directly.
- A second `POST` before expiry updates the score and comment (`ON CONFLICT ("TenantId", "SendId") DO UPDATE`) and keeps `RespondedAt` of the first answer; reports use the latest score.
- Promoters 9–10, passives 7–8, detractors 0–6. `NpsBps = (Promoters − Detractors) × 10,000 / Responses`, integer division, shown as −100.00 to 100.00; below 30 responses (default) the screen shows "not enough answers" with the count.
- Detractor answer → one task for the contact's owner (team pool if none) due in 1 business day, unique on `(TenantId, SourceType = 'SurveyResponse', SourceId)`; a later change to 9 does not delete the task but marks it "score changed".
- Breakdowns (by owner, team, governorate, product) join through `InCrmScope` (`domains/crm/territories-teams.md`); a rep sees their own customers' answers only.
- `SurveySends` is in the contact merge list (`domains/crm/contacts-dedup.md`), so answers follow the surviving contact.
- Rate limit on the public endpoint per IP (default 30 requests a minute) → `429 RATE_LIMITED`; 256-bit tokens make guessing pointless, the limit keeps the page cheap.

### Advanced — adds

- Several relationship surveys share the one throttle column; transactional surveys (after delivery, after a visit) have their own throttle per kind.
- Closed-loop report: share of detractors called back within 2 business days, from the tasks' `CompletedAt`.
- Comment themes by an LLM job as suggestions on the response, never replacing the text (`ai/classification-tagging.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The email's link is opened by the company's mail scanner before the customer | `GET` renders only; no response stored; the customer's own click records later |
| Score `11`, `-1`, `"7.5"` or a 5,000-character comment | `400 VALIDATION_FAILED` with `Details`; nothing stored |
| Customer submits 3, then 9 an hour later | One response row with 9 and the first `RespondedAt`; the detractor task stays, marked "score changed" |
| Customer clicks a link from 20 days ago | `410 SURVEY_EXPIRED` |
| Comment `<script>…</script>` | Stored as text; shown escaped in the CRM and in exports |
| A bot posts random tokens 10,000 times | Each `404` from one indexed hash lookup; per-IP `429` after 30 a minute |
| Two sampling jobs (or NPS and another survey) pick the same contact on the same day | The conditional `LastSurveyedAt` update succeeds once; one send |
| Team with 4 responses this month, all 10 | Shows "not enough answers (4)", never "NPS 100" |
| Response day at 23:30 Cairo on 30 June | Counted in June: grouping by `RespondedAt` in the tenant zone |
| Data at 100×: 1M sends a month, NPS by team over 12 months | Unique index on `TokenHash`; responses indexed `(TenantId, RespondedAt)`; monthly scores from one `GROUP BY` with `FILTER` counts, cached per scope |
| Twice / parallel: the same `POST` sent twice by a double click | Upsert on `(TenantId, SendId)`: one row; one detractor task by its unique source key |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Answer = z.object({ Score: z.number().int().min(0).max(10), Comment: z.string().trim().max(1000).optional() })

PublicSurveys.post("/s/:Token", async (C) => {
  const Token = C.req.param("Token")
  if (!/^[A-Za-z0-9_-]{43}$/.test(Token)) throw new AppError("SURVEY_NOT_FOUND", 404)
  await RateLimit(`survey-ip:${C.get("ClientIp")}`, 30, 60)
  const Body = Answer.parse(await C.req.json())
  const Hash = createHash("sha256").update(Token).digest("hex")
  const Now = new Date()
  await db.transaction(async (Tx) => {
    const [Send] = await Tx.select().from(SurveySends).where(eq(SurveySends.TokenHash, Hash))
    if (!Send) throw new AppError("SURVEY_NOT_FOUND", 404)
    if (Send.ExpiresAt <= Now) throw new AppError("SURVEY_EXPIRED", 410)
    const [Row] = await Tx.insert(SurveyResponses)
      .values({ TenantId: Send.TenantId, SendId: Send.Id, Score: Body.Score, Comment: Body.Comment ?? null, RespondedAt: Now, UpdatedAt: Now })
      .onConflictDoUpdate({ target: [SurveyResponses.TenantId, SurveyResponses.SendId], set: { Score: Body.Score, Comment: Body.Comment ?? null, UpdatedAt: Now } })
      .returning({ Id: SurveyResponses.Id })
    if (Send.Kind === "NPS" && Body.Score <= 6) {
      await EnqueueMany(Tx, Send.TenantId, [{ Name: "Feedback.DetractorTask", Data: { ResponseId: Row.Id }, DedupeKey: `Detractor:${Row.Id}` }])
    }
  })
  return C.json({ Success: true })
})

export const NpsBps = (P: number, D: number, N: number, Min = 30) => (N >= Min ? Math.trunc(((P - D) * 10_000) / N) : null)
```

The task handler inserts with unique `(TenantId, SourceType, SourceId)`, so the outbox dedupe key and the unique index both stop a second task. Counts are small integers, so `number` is safe here; amounts never are.

## Verify

- [ ] `[M]` Fetching the survey link with `GET` 10 times stores nothing.
- [ ] `[M]` Score 11 and an unknown token return 400 and 404.
- [ ] `[S]` A contact sampled by two parallel jobs receives one survey.
- [ ] `[S]` A detractor answer submitted twice creates one task.
- [ ] `[S]` 40 promoters, 10 passives, 50 detractors gives `NpsBps` −1,000 (−10.00).
- [ ] `[A]` The closed-loop report matches the tasks completed within 2 business days.

## Pitfalls

- **Recording the score on `GET ?score=9`** → mail scanners vote for customers → render on `GET`, record on `POST`.
- **Raw token in the database** → anyone with read access answers for customers → hash only.
- **NPS shown for tiny samples** → teams judged on two answers → minimum sample.
- **Survey every customer after every event** → fatigue and opt-outs → one throttle column claimed atomically.

## Related

`domains/support/csat-surveys.md` · `domains/content/surveys-forms.md` · `domains/crm/consent-unsubscribes.md` · `domains/crm/follow-ups.md` · `domains/messaging/whatsapp.md` · `backend/reliability/rate-limit.md`
