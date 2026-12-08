# SMS in Egypt

- **Situation:** send SMS to Egyptian (and some Gulf) numbers, order and delivery alerts, OTP delivery, "الرسالة مش بتوصل", "فاتورة SMS عالية", Arabic text, sender name.
- **Skip when:** WhatsApp or push already covers the message and SMS is not required (see `domains/messaging/whatsapp.md`, `domains/messaging/push.md`).
- **Decision:** numbers are normalised to E.164 before any lookup, limit or send; SMS goes through a provider adapter with a second provider as failover; every send is rate limited per number and per IP and counted against a daily budget; delivery reports update the row. Provider names, limits and sender ID are defaults when the project has none; the owner's rules win. OTP rules live in `backend/auth/otp.md`; this file covers the transport.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few alert SMS, one provider |
| Standard | Production OTP or alerts: limits, budget, delivery reports, Arabic handling |
| Advanced | Two providers with failover, per-route cost reporting, per-tenant sender IDs |

## Rules

### Minimum — always, never cut

- Normalise with `libphonenumber-js` to E.164 at the edge, region `EG`. Egyptian mobile is `+20` then `10`, `11`, `12` or `15` then 8 digits; accept `01012345678`, `1012345678`, `+201012345678`, `00201012345678` and Arabic-Indic digits, store `+201012345678`. Anything that is not a valid mobile is `400 VALIDATION_FAILED` (`invalid_format`, `phone_not_mobile` or `country_not_supported`); the one parser is `NormalizePhone` (`domains/egypt/phone-numbers.md`).
- Unique key and every limit use the E.164 form, never the raw input; `0101…` and `+20101…` are the same number.
- Send from a job (`backend/reliability/background-jobs.md`) with a dedupe key; never inside the request. The key includes a per-send reference (order id, or the OTP id for every OTP) so two different OTPs to one number never collapse into one.
- Per-number limit (for example 5 per hour) and per-IP limit (for example 20 per hour) before the job is enqueued (`backend/reliability/rate-limit.md`). The response is identical for allowed and limited numbers where it would reveal account existence.
- Daily and monthly spend caps in `SystemSettings`; at 80% alert, at 100% stop non-critical sends.
- Provider key from config; never log the message body for OTP. The OTP row's `Text` is set to `NULL` in the same update that marks it `Sent`; the code never sits in the table, a log or an export.
- Template variables are bounded (each ≤ 100 chars) and the rendered text is capped at 3 segments; a longer text is `422 SMS_TOO_LONG`, so user-supplied names cannot inflate the bill.

### Standard — adds

- Country allow-list; numbers outside it are rejected before sending (SMS pumping, `backend/auth/otp.md`).
- Provider adapter `SendSms(To, Text, SenderId)`; delivery report webhook verified by signature, upserted by provider message id, status moves only forward (`Queued` → `Sent` → `Delivered` or `Failed`).
- Encoding: pure GSM-7 text (the real GSM 03.38 alphabet, not all printable ASCII) is 160 septets per segment (153 when multipart). The extension characters `^ { } \ [ ] ~ | €` count 2 septets each; a backtick, or any character outside the alphabet, forces UCS-2. Any Arabic character forces UCS-2: 70 chars per segment (67 multipart), so a 150-char Arabic message is 3 billed segments. Count segments before sending, show the cost, and keep OTP and alert texts under one UCS-2 segment (70 chars).
- Sender ID: Egyptian operators require a registered alphanumeric sender (max 11 chars, Latin letters and digits) per brand; registration takes days and is per operator. An unregistered sender is rewritten or blocked, so keep the sender in config and a numeric fallback.
- Opt-out for marketing: a STOP keyword or link, stored suppression; transactional SMS ignores it.
- Do not send between 22:00 and 08:00 Cairo for non-urgent categories (`backend/data/time-zones.md`).

### Advanced — adds

- Failover: on provider 5xx, timeout or an unroutable status, retry once through the second provider with the same DedupeKey; record which provider delivered. Never fail over on a "delivered" or on an ambiguous timeout without checking the first provider's report window, or the user gets two messages.
- Per-operator delivery rates (Vodafone, Orange, Etisalat, WE); alert when one drops below the threshold and reroute.
- Cost per message stored from the report, reconciled monthly against the invoice.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Input `"٠١٠١٢٣٤٥٦٧٨"` or `" 010 1234 5678 "` | Digits mapped, spaces removed, stored as `+201012345678` |
| Landline `02…` or a 9-digit mobile | 400 "mobile number required"; never sent |
| Same number typed three ways | One normalised value; one rate-limit bucket |
| Attacker rotates numbers from one IP | Per-IP limit and country allow-list stop it; budget alert fires |
| Message mixes Arabic and one emoji | UCS-2; emoji can take two code units, so segment count is computed on UTF-16 length |
| A backtick, `^` or `{` in a Latin text | Backtick forces UCS-2; `^` and `{` count 2 septets each |
| Smart quotes or Arabic comma in a "Latin" text | Forces UCS-2 and triples the cost; normalise punctuation in English templates |
| Report says `Failed` after the provider said accepted | Row updates to `Failed`; the notification layer may fall back to another channel once |
| Number recycled to a new owner | Treat a phone as unverified again after a long inactivity or after a hard failure report |
| Provider timeout (unknown outcome) | Retry only with the provider's idempotency key; otherwise wait for the report before resending |
| Data at 100×: 10M SMS rows | One table, not partitioned (a partitioned table's unique key must hold the partition column, which would break the `(TenantId, DedupeKey)` dedupe); old rows deleted in batches after retention; index `(ProviderMessageId)` and `(To, CreatedAt)`; store the text by template id plus variables |
| Attacker puts a 2,000-char name into a template variable | 400 at the edge (variable ≤ 100 chars); a text over 3 segments is `422 SMS_TOO_LONG`, nothing is queued |
| Twice / parallel: the user taps "resend" twice | The 60 s cooldown makes the second a no-op; a replayed job for the same OTP id hits the dedupe key |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { NormalizePhone } from "@app/contracts/Phone"

const Gsm7Basic = "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"
const Gsm7Extension = "^{}\\[~]|€"

export function SmsTarget(Input: string, Field = "Phone"): string {
  const { Phone, Type } = NormalizePhone(Input, Field)
  if (Type !== "Mobile") throw new AppError("VALIDATION_FAILED", 400, [{ Field, Code: Type === "Foreign" ? "country_not_supported" : "phone_not_mobile" }])
  return Phone
}

export function CountSegments(Text: string): { Encoding: "GSM7" | "UCS2"; Segments: number } {
  const Chars = Array.from(Text)
  const IsGsm = Chars.every((C) => Gsm7Basic.includes(C) || Gsm7Extension.includes(C))
  const Length = IsGsm ? Chars.reduce((N, C) => N + (Gsm7Extension.includes(C) ? 2 : 1), 0) : Text.length
  const Single = IsGsm ? 160 : 70
  const Multi = IsGsm ? 153 : 67
  return { Encoding: IsGsm ? "GSM7" : "UCS2", Segments: Length <= Single ? 1 : Math.ceil(Length / Multi) }
}

export async function QueueSms(TenantId: string, To: string, Template: string, Variables: Record<string, string>, Reference: string, Ip: string) {
  const Number = SmsTarget(To, "To")
  await EnforceLimits({ Number, Ip })
  await EnforceBudget(TenantId)
  const Text = RenderSmsTemplate(Template, Variables)
  const Cost = CountSegments(Text)
  if (Cost.Segments > 3) throw new AppError("SMS_TOO_LONG", 422)
  const DedupeKey = `${Template}:${Number}:${Reference}`
  const [Row] = await Db.insert(SmsSends).values({ TenantId, To: Number, Text, Segments: Cost.Segments, DedupeKey })
    .onConflictDoNothing({ target: [SmsSends.TenantId, SmsSends.DedupeKey] }).returning({ Id: SmsSends.Id })
  if (Row) await Boss.send("SendSms", { TenantId, SendId: Row.Id })
}
```

`String.length` counts UTF-16 units, which matches how UCS-2 segments are billed. `Reference` is the OTP id for OTP sends. The unique index `("TenantId", "DedupeKey")` is the dedupe; `EnforceLimits` must be an atomic counter increment (`backend/reliability/rate-limit.md`), not a count-then-insert.

## Verify

- [ ] `[M]` All four Egyptian formats and Arabic-Indic digits normalise to the same `+20…` string; a landline is rejected.
- [ ] `[M]` The sixth request for one number in an hour is blocked before a job exists.
- [ ] `[M]` Setting the daily cap to 0 stops sends and raises an alert.
- [ ] `[S]` A 71-character Arabic text counts as 2 segments; 70 characters counts as 1.
- [ ] `[S]` A replayed delivery report does not move a `Delivered` row back to `Sent`.
- [ ] `[A]` Primary provider mock returning 503 sends once through the second, never twice.

## Pitfalls

- **Rate limiting on the raw string** → `010…` and `+2010…` get separate buckets → limit on E.164.
- **Assuming 160 chars for Arabic** → bill three times the estimate → count UCS-2.
- **Hard-coding a sender ID that is not registered** → silently replaced or dropped → config plus fallback.
- **Retrying on a timeout without an idempotency key** → duplicate message and cost → wait for the report.
- **Sending OTP in quiet-hours rules** → blocked code → urgent categories bypass quiet hours.

## Related

`backend/auth/otp.md` · `backend/reliability/rate-limit.md` · `backend/reliability/background-jobs.md` · `backend/reliability/outbound-calls.md` · `backend/data/time-zones.md` · `domains/messaging/notifications.md`
