# Marketing consent and quiet hours at send time

- **Situation:** "send the offer only to people who agreed", the customer replied STOP or "الغاء" and still gets promos, imported phone lists from an old system, promos arriving at 2 a.m., Ramadan sending hours, "he opted out on SMS, does that stop WhatsApp?", the legal proof that someone agreed.
- **Skip when:** the message is transactional (receipt, OTP, delivery update): consent does not apply, only urgency rules (`domains/messaging/notifications.md`). The settings screen and preference storage: `backend/workflows/notification-preferences.md`; consent records as legal evidence and notice versions: `security/privacy-law-egypt.md`; classifying a message as marketing: `domains/messaging/transactional-vs-marketing.md`.
- **Decision:** every marketing send passes one `MarketingGate` at send time (not at scheduling) that reads the latest append-only `Consents` row for purpose `Marketing.<Channel>` per recipient and tenant, drops anyone without a granted row, and computes the earliest allowed instant from the tenant's marketing window and the recipient's quiet hours in the recipient's zone (default `Africa/Cairo`); a deferred message waits for that instant unless its `NotAfter` passes first, and a STOP reply on any channel writes a withdrawal for that channel at once. Window hours, keywords and purposes are defaults when the project has none; the owner's lawyer decides legal hours and wording (dated `LegalRules` rows). Consent before marketing, re-check at send time and working opt-out are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Marketing on one channel to customers who ticked a box |
| Standard | Several channels, STOP keywords, imports, quiet window per recipient zone |
| Advanced | Several countries and zones, Ramadan and holiday windows, confirmed opt-in, consent reports for audits |

## Rules

### Minimum — always, never cut

- Consent is per channel and per tenant: purposes `Marketing.Email`, `Marketing.Sms`, `Marketing.WhatsApp`, `Marketing.Push` as rows of the `Consents` table defined in `security/privacy-law-egypt.md` (`Id` uuidv7, `TenantId`, `SubjectId`, `Purpose`, `Granted`, `NoticeVersion`, `Channel`, `CreatedAt`, index `(TenantId, SubjectId, Purpose, Id DESC)`); the CRM adds nullable `IdentifierValue`, `Source`, `Evidence`, `RecordedBy` (`domains/crm/consent-unsubscribes.md`); a project that already has `MarketingConsents` or `MarketingOptIn` keeps them with the same rules. A checkbox in a profile table is not evidence.
- No row, or a latest row that is a withdrawal → no marketing on that channel. Consent on SMS never implies WhatsApp; WhatsApp also needs its channel opt-in (`domains/messaging/whatsapp.md`).
- The gate runs in the send job for each batch, after the audience was chosen: a withdrawal that arrives after scheduling still stops the message.
- Opt-out works without sign-in on every channel: one-click unsubscribe in email, STOP keyword in SMS, the "Stop promotions" button or a STOP text in WhatsApp, a toggle for push. It takes effect for the next batch, never "within 10 days".
- Imported contacts are not consented unless the import file carries a source and date per contact and the owner confirms the evidence; the import records `NoticeVersion` `Import:<FileId>`.
- Quiet hours use the recipient's IANA zone, else the tenant's, else `Africa/Cairo`; local times are converted with the zone database (DST since 2023), never a fixed `+02:00`.

### Standard — adds

- Marketing window per tenant (default 10:00–21:00 local) intersected with the user's quiet hours (default 22:00–08:00); `EarliestSend` returns the first instant inside both, or null when they never overlap (the message is `Skipped` with reason `NoWindow`).
- Every marketing message has a `NotAfter` (the offer's end); a message deferred past it is `Expired`, so a "today only" offer never arrives tomorrow morning.
- STOP keywords are matched on the whole message after trimming, lowercasing, Arabic folding (`NameKeyV2`) and removing punctuation: `stop`, `unsubscribe`, `الغاء`, `ايقاف`, `وقف`, `لا ارغب`; anything longer goes to the inbox, never auto-withdraws. One confirmation reply is sent as a transactional message.
- A shared sender (one SMS sender ID or WhatsApp number used for several tenants) cannot tell which tenant a STOP is for: the withdrawal is written for every tenant that sent marketing to that number on that sender in the last 90 days.
- Re-subscribing needs a new explicit grant (START keyword from the same number, or the form); a tenant admin can never flip a withdrawn contact back on.
- Email newsletter sign-ups from public forms are confirmed by a link before the first marketing email (prevents signing up someone else and complaints).
- Legal sending hours, if the lawyer confirms any for promotional SMS in Egypt, are a `LegalRules` row that narrows the tenant window; the code never hard-codes them.

### Advanced — adds

- Dated window overrides (`MarketingWindows(TenantId, FromDate, ToDate, Start, End)`) for Ramadan evenings or holidays, chosen by the recipient's local date.
- Consent report per tenant: counts by purpose and source, withdrawals per campaign, exportable as evidence.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer withdraws SMS marketing after a campaign was scheduled, before her batch runs | The batch re-check reads the withdrawal; her row is `Skipped` with reason `Consent` |
| SMS reply "إلغاء" or " STOP! " | Folded to a keyword; `Marketing.Sms` withdrawal written; one confirmation; no more promos by SMS |
| SMS reply "please stop the order" | Not a keyword (whole-message match fails); goes to the inbox; consent unchanged |
| STOP received on a sender ID shared by tenants A and B | Withdrawal written for both tenants that messaged the number on that sender |
| Imported 50,000 phones with no source column | Imported as contacts with no marketing consent; excluded from every marketing audience and counted |
| Promo at 21:30 Cairo on 23 April 2026, window 10:00–21:00 | Deferred to 10:00 local on 24 April, which is 07:00Z because DST started that midnight |
| "Today only" offer deferred past its `NotAfter` | Marked `Expired`; not sent |
| Tenant window 10:00–12:00 and user quiet hours 08:00–14:00 | No overlap; `Skipped` with `NoWindow`; counted on the campaign report |
| Same phone consented at tenant A, not at tenant B | Tenant B sends nothing; consent rows are read with `TenantId` |
| Consent API body with another subject's id or a future timestamp | `400 VALIDATION_FAILED`; the subject comes from the session or the signed unsubscribe token, the time from the server |
| Data at 100×: 2M recipients in one campaign | Latest consent per recipient via `DISTINCT ON` on index `(TenantId, SubjectId, Purpose, Id DESC)` in batches of 5,000; `EarliestSend` computed once per zone and window pair, not per recipient |
| Twice / parallel: STOP arrives while the recipient's batch is being sent | Withdrawal rows are appended; the batch already claimed may still deliver that one message; every later batch skips her |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TWindow = { Start: string; End: string }

const Formatter = (Zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })

export function LocalParts(At: Date, Zone: string) {
  const P = Object.fromEntries(Formatter(Zone).formatToParts(At).map((X) => [X.type, X.value]))
  return { Day: `${P.year}-${P.month}-${P.day}`, Time: `${P.hour}:${P.minute}` }
}

export function AtLocal(Day: string, Time: string, Zone: string) {
  const Guess = Date.parse(`${Day}T${Time}:00Z`)
  const Offset = (At: number) => { const L = LocalParts(new Date(At), Zone); return Date.parse(`${L.Day}T${L.Time}:00Z`) - At }
  return new Date(Guess - Offset(Guess - Offset(Guess)))
}

const NextDay = (Day: string) => new Date(Date.parse(`${Day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)

export const InWindow = (Time: string, W: TWindow) => W.Start === W.End || (W.Start < W.End ? Time >= W.Start && Time < W.End : Time >= W.Start || Time < W.End)

export function EarliestSend(Now: Date, Zone: string, Windows: TWindow[]): Date | null {
  let At = Now
  for (let I = 0; I < 4; I++) {
    const Local = LocalParts(At, Zone)
    const Bad = Windows.find((W) => !InWindow(Local.Time, W))
    if (!Bad) return At
    const Today = AtLocal(Local.Day, Bad.Start, Zone)
    At = Today > At ? Today : AtLocal(NextDay(Local.Day), Bad.Start, Zone)
  }
  return null
}

export async function ConsentedSubjects(Tx: TTx, TenantId: string, Channel: TChannel, SubjectIds: string[]) {
  if (SubjectIds.length === 0) return new Set<string>()
  const Rows = await Tx.selectDistinctOn([Consents.SubjectId], { SubjectId: Consents.SubjectId, Granted: Consents.Granted })
    .from(Consents)
    .where(and(eq(Consents.TenantId, TenantId), eq(Consents.Purpose, `Marketing.${Channel}`), inArray(Consents.SubjectId, SubjectIds)))
    .orderBy(Consents.SubjectId, desc(Consents.Id))
  return new Set(Rows.filter((R) => R.Granted).map((R) => R.SubjectId))
}

const StopWords = new Set(["stop", "unsubscribe", "الغاء", "ايقاف", "وقف", "لا ارغب"])

export const IsStopKeyword = (Text: string) => Text.length <= 40 && StopWords.has(NameKeyV2(Text.replace(/[^\p{L}\p{N}\s]/gu, "")))
```

The send job calls `ConsentedSubjects` for its claimed batch, then `EarliestSend(Now, Zone, [TenantWindow, { Start: QuietEnd, End: QuietStart }])` per distinct zone; a null instant marks the rows `Skipped` (`NoWindow`), an instant after `NotAfter` marks them `Expired`, any other instant later than now re-enqueues them with that start time. User quiet hours are stored as the quiet span and turned into the allowed span by swapping start and end. `NameKeyV2` (`domains/egypt/arabic-text-search.md`) folds alef and ya forms so "إلغاء" matches "الغاء". Run with Bun 1.4 and `TZ=UTC`: 21:30 Cairo on 2026-04-23 gives 2026-04-24T07:00Z; 07:00 Cairo gives 10:00 local; two disjoint windows give null.

## Verify

- [ ] `[M]` A withdrawal written after scheduling stops that recipient's message at send time.
- [ ] `[M]` Imported contacts without a source never appear in a marketing audience.
- [ ] `[M]` One-click unsubscribe and SMS STOP both work without sign-in and are idempotent.
- [ ] `[S]` With `TZ=UTC` on the runner, a promo at 21:30 Cairo the night DST starts is deferred to 10:00 local (07:00Z).
- [ ] `[S]` A message deferred beyond `NotAfter` is `Expired`, never sent.
- [ ] `[S]` "stop the order" does not withdraw consent; "  STOP " does.
- [ ] `[A]` A Ramadan window row changes the allowed hours only between its dates.

## Pitfalls

- **Consent checked only when the audience is built** → people who opted out in between still get the promo → gate at send time.
- **One "marketing" flag for every channel** → STOP on SMS keeps WhatsApp promos flowing, or one yes enables all → purpose per channel.
- **Deferring promos without an expiry** → yesterday's flash sale arrives at 10:00 → `NotAfter`.
- **Matching STOP as a substring** → "don't stop sending my order updates" unsubscribes → whole-message match.

## Related

`backend/workflows/notification-preferences.md` · `security/privacy-law-egypt.md` · `domains/messaging/transactional-vs-marketing.md` · `domains/crm/email-campaigns.md` · `domains/messaging/sms.md` · `domains/messaging/whatsapp.md` · `backend/data/time-zones.md` · `domains/egypt/arabic-text-search.md`
