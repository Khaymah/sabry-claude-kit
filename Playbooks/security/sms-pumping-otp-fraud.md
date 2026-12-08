# SMS pumping and OTP fraud

- **Situation:** "the SMS bill jumped overnight", thousands of OTPs to numbers nobody verifies, codes sent to strange countries or to sequential numbers, toll fraud through the sign-up, invite, "send me the app link" or resend endpoints, the provider suspended our account for fraud.
- **Skip when:** the app sends no SMS or voice codes. Code generation, hashing and attempts: `backend/auth/otp.md`; SMS transport, segments and sender ID: `domains/messaging/sms.md`; general scraping and bot budgets: `security/scraping-bot-abuse.md`; this file adds the fraud gate those link to.
- **Decision:** every endpoint that makes us pay for a message goes through one `GuardSms` gate, inside the transaction that enqueues the send, which rejects non-mobile and non-allowlisted numbers, refuses blocked number ranges, and takes per-destination, per-tenant, per-range and global counters with atomic capped increments, so a cap is a hard stop, not only an alert; a job blocks any range whose verify rate collapses. Caps, the range length and thresholds are defaults in `SystemSettings` when the project has none; the hard cap and the mobile-only rule stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any SMS or voice OTP in production: mobile-only allowlisted numbers, hard daily caps, send after commit |
| Standard | Public sign-up or more than ~1,000 SMS a day: per-range limits, verify-rate monitor with auto-block, bill reconciliation |
| Advanced | Many tenants sending to their own customers, several countries, or a past pumping incident: per-tenant caps billed to the tenant, number-intelligence lookups, provider fraud controls as a second layer |

## Rules

### Minimum — always, never cut

- Every paid send (OTP, resend, invite, share link, "send app link", order SMS to a typed number) calls `GuardSms`; a feature that sends without it fails review.
- The number is normalised (`NormalizePhone`, `domains/egypt/phone-numbers.md`) and parsed with `libphonenumber-js/max`; only type `MOBILE` (or `FIXED_LINE_OR_MOBILE`) in an allowlisted country (default `EG` only) is accepted. Premium-rate, shared-cost, satellite, VoIP and landline numbers get `400 VALIDATION_FAILED`, and no SMS goes out.
- Caps are hard: one capped `INSERT … ON CONFLICT DO UPDATE … WHERE "Count" < Cap` per counter. No row back means refused; there is no read-then-check in JS.
- Counters use the Africa/Cairo day (DST included, never a fixed `+02:00`), so the budget resets at local midnight.
- A refused send answers `429 RATE_LIMITED` with `Retry-After`; anonymous endpoints give the same answer whether or not the number has an account.
- The OTP row and the `Outbox` row are written in the transaction; the provider is called by the worker after commit (`backend/reliability/background-jobs.md`), never inside the transaction.
- Anonymous send endpoints sit behind a server-verified CAPTCHA from the first resend, and from the first send once a range or IP is flagged (`security/captcha-bot-defence.md`); the CAPTCHA does not replace the caps.
- The send log stores the range prefix and country, not the full number; the code itself is never logged (`domains/messaging/sms.md`).

### Standard — adds

- Each number has an hourly cap per tenant (default 5, `backend/auth/otp.md`), taken first.
- A range is the E.164 number cut to a fixed length (default 8 characters, `+2010012`). Each range has an hourly cap (default 20); sequential-number attacks hit it within minutes.
- `OtpSends` gets one row per send (`Prefix`, `Country`, `CreatedAt`, `VerifiedAt`). A job every 5 minutes blocks for 24 h any range or country with at least 20 sends in the last hour and a verify rate under 20% (healthy OTP traffic verifies well above half), and alerts once per block.
- Blocks live in `SmsBlockedPrefixes (Prefix, ExpiresAt, Reason, CreatedBy)`; an admin can lift one early, and that write is audited (`backend/data/audit-log.md`).
- Alert at 80% of the global daily cap, and again when it is reached; the owner can raise it from `SystemSettings` without a deploy.
- A daily job compares our send count per day with the provider's usage report; a gap above 2% alerts (sends outside our gate, or a leaked provider key).
- Signed-in users who hit a cap are offered another channel (email code, TOTP, WhatsApp template) instead of a dead end (`backend/auth/otp.md`).

### Advanced — adds

- Per-tenant daily caps from the tenant's plan; SMS a tenant triggers to its own customers are counted and billed to it (`domains/saas/usage-metering.md`).
- Number intelligence (line type, carrier, ported status) on the first send to a new number, cached 30 days; a mismatch with the parsed type is refused.
- The provider's own geo permissions and spend limit are set to the same countries and a ceiling just above our cap, so a bug in our gate or a leaked provider key cannot run unlimited.

## Edge cases

| Case | Expected behaviour |
|---|---|
| OTP requested for a premium-rate or satellite number (`+881…`, `+882…`), or an Egyptian landline | `400 VALIDATION_FAILED` with `Details` on `Phone` (code `sms_not_allowed`; `invalid_format` from `NormalizePhone` when the number is not valid at all); nothing counted, nothing sent |
| A mobile number in a country not on the allowlist | Same `400` (`sms_not_allowed`); the country is added only by the owner in `SystemSettings` |
| 300 requests in 10 minutes to `+201001200001…300` from rotating IPs | The range's hourly cap stops sends after 20 (`429 RATE_LIMITED`); the monitor blocks the range when its verify rate is near zero |
| Global daily cap reached at 15:00 Cairo | Every further send gets `429 RATE_LIMITED` with `Retry-After` set to the seconds until Cairo midnight (a range cap: until the next hour; a blocked range: until its `ExpiresAt`); signed-in users see the other channels; one alert, not one per request |
| A real marketing campaign brings a burst of sign-ups from one operator range | The range may be blocked; the owner lifts it from the admin screen (audited) or raises the range cap for the campaign day |
| Tenant A's admin sends 5,000 invites, using up tenant A's cap | Only tenant A is refused; tenant B's counter is separate, and the `TenantId` comes from the session, never from the body |
| Attacker puts another tenant's id in the request body or replays a resend for another tenant's OTP id | Ignored or `404`: the tenant comes from the session and the OTP row is loaded with the tenant filter |
| Provider rejects a send after the counter was taken | The counter is not refunded; the cap counts attempts, which keeps it safe under retries |
| Old users stored with landline or foreign numbers before this rule | Their next OTP is refused with a prompt to update the phone (verified by the new number); no bulk purge |
| 100×: 200 send requests/s at a sign-up peak | Four single-row capped upserts per send on the `(Scope, Window)` primary key, the global one last so its row lock lasts only until the commit right after; the monitor scans only the last hour through the `CreatedAt` index; past a few hundred sends/s, counters move to Redis `INCR` with expiry and are reconciled daily |
| Twice / parallel: 50 requests race for the last unit of the daily cap | The capped upsert serialises on the counter row: exactly one gets a row back, 49 get `429` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createHash } from "node:crypto"
import { parsePhoneNumberFromString } from "libphonenumber-js/max"

const MobileTypes = new Set(["MOBILE", "FIXED_LINE_OR_MOBILE"])
const CairoParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })

function CairoWindows(Now: Date) {
  const P = Object.fromEntries(CairoParts.formatToParts(Now).map((X) => [X.type, X.value]))
  const Day = `${P.year}-${P.month}-${P.day}`
  return { Day, Hour: `${Day}T${P.hour}` }
}

async function Take(Tx: TTx, Scope: string, Window: string, Cap: number) {
  if (Cap <= 0) return false
  const Rows = await Tx.insert(SmsCounters).values({ Scope, Window, Count: 1 })
    .onConflictDoUpdate({ target: [SmsCounters.Scope, SmsCounters.Window], set: { Count: sql`${SmsCounters.Count} + 1` }, setWhere: sql`${SmsCounters.Count} < ${Cap}` })
    .returning({ Count: SmsCounters.Count })
  return Rows.length === 1
}

export async function GuardSms(Tx: TTx, TenantId: string, RawPhone: string, Now: Date) {
  const { Phone } = NormalizePhone(RawPhone)
  const Parsed = parsePhoneNumberFromString(Phone)
  const Countries = GetSetting("Sms.AllowedCountries") as string[]
  if (!Parsed?.country || !Countries.includes(Parsed.country) || !MobileTypes.has(Parsed.getType() ?? ""))
    throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Phone", Code: "sms_not_allowed" }])
  const Prefix = Phone.slice(0, GetSetting("Sms.PrefixLength") as number)
  const [Blocked] = await Tx.select({ ExpiresAt: SmsBlockedPrefixes.ExpiresAt }).from(SmsBlockedPrefixes)
    .where(and(eq(SmsBlockedPrefixes.Prefix, Prefix), gt(SmsBlockedPrefixes.ExpiresAt, Now)))
  if (Blocked) throw new AppError("RATE_LIMITED", 429, { RetryAfter: Math.ceil((Blocked.ExpiresAt.getTime() - Now.getTime()) / 1000) })
  const W = CairoWindows(Now)
  const ToMidnight = SecondsToCairoMidnight(Now)
  const ToNextHour = 3600 - (Math.floor(Now.getTime() / 1000) % 3600)
  const Caps: [string, string, number, number][] = [
    [`Dest:${TenantId}:${createHash("sha256").update(Phone).digest("hex")}`, W.Hour, GetSetting("Sms.DestinationHourlyCap") as number, ToNextHour],
    [`Tenant:${TenantId}`, W.Day, await TenantSmsCap(Tx, TenantId), ToMidnight],
    [`Prefix:${Prefix}`, W.Hour, GetSetting("Sms.PrefixHourlyCap") as number, ToNextHour],
    ["Global", W.Day, GetSetting("Sms.GlobalDailyCap") as number, ToMidnight],
  ]
  for (const [Scope, Window, Cap, RetryAfter] of Caps)
    if (!(await Take(Tx, Scope, Window, Cap))) throw new AppError("RATE_LIMITED", 429, { RetryAfter })
  return { Phone, Prefix, Country: Parsed.country }
}

export const BlockLowConversionRanges = (Db: TDb) => Db.execute(sql`
  INSERT INTO "SmsBlockedPrefixes" ("Prefix", "ExpiresAt", "Reason")
  SELECT "Prefix", now() + interval '24 hours', 'LowVerifyRate' FROM "OtpSends"
  WHERE "CreatedAt" > now() - interval '1 hour'
  GROUP BY "Prefix" HAVING count(*) >= 20 AND count("VerifiedAt") < count(*) * 0.2
  ON CONFLICT ("Prefix") DO UPDATE SET "ExpiresAt" = EXCLUDED."ExpiresAt" WHERE "SmsBlockedPrefixes"."ExpiresAt" < now()
  RETURNING "Prefix"`)
```

`GuardSms` runs in the same transaction that upserts the OTP row, inserts `OtpSends` and calls `Enqueue`, with nothing slow after it; any refusal rolls back the counters it already took. The per-destination cap that `backend/auth/otp.md` requires (default 5 an hour per number and tenant, keyed by a hash so the full number is never stored) is the first counter; callers do not add their own. The counters are always taken in the same order (destination, tenant, range, global), so two sends cannot deadlock, and the global row, which every send locks until commit, is taken last. The error handler turns `RetryAfter` (seconds) into the `Retry-After` header. `SmsCounters` has the primary key `(Scope, Window)`; a daily job deletes windows older than 7 days.

Other stacks: Twilio Verify and similar services offer geo permissions and fraud guards; keep our caps anyway, because the bill and the allowlist are ours to decide.

## Verify

- [ ] `[M]` `+88213…`, an Egyptian landline and a Saudi mobile (with only `EG` allowed) each get 400 and no `Outbox` row.
- [ ] `[M]` With the global cap at 3, 20 parallel sends produce exactly 3 enqueued messages.
- [ ] `[M]` `grep` for every provider send call finds each one behind `GuardSms`.
- [ ] `[S]` Seeding 25 unverified sends in one range in the last hour blocks it on the next monitor run and sends one alert.
- [ ] `[S]` The daily reconciliation flags a day where the provider count is 5% above ours.
- [ ] `[A]` A tenant at its plan cap is refused while another tenant still sends.

## Pitfalls

- **Budget "alert at 100%" with no stop** → the alert arrives in the morning with the bill → capped upsert that refuses.
- **Checking `Phone.startsWith("+20")` only** → Egyptian landlines and premium ranges pass → parse the type with the `/max` metadata.
- **Guarding only the OTP route** → attackers move to invite or share-link SMS → one gate for every paid send.
- **Counting in Redis with `GET` then `INCR`** → parallel requests pass the cap together → one atomic capped operation.

## Related

`backend/auth/otp.md` · `domains/messaging/sms.md` · `security/scraping-bot-abuse.md` · `security/captcha-bot-defence.md` · `backend/reliability/rate-limit.md` · `backend/reliability/kill-switches.md` · `domains/egypt/phone-numbers.md`
