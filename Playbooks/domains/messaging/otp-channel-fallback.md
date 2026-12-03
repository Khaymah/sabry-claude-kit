# OTP channel fallback (WhatsApp, SMS, voice)

- **Situation:** "send the code on WhatsApp, and by SMS if WhatsApp fails", "the code didn't arrive, send it another way", a "call me instead" button, the number is not on WhatsApp, a WhatsApp code arriving after the SMS code, OTP costs per channel, attackers using the resend button to run up the bill.
- **Skip when:** codes go by one channel only (`backend/auth/otp.md`), or a verification service (Twilio Verify and similar) owns channels and fallback; then keep only the caps from `security/sms-pumping-otp-fraud.md`. Code hashing, expiry and attempts: `backend/auth/otp.md`; the delivery status that triggers an automatic fallback: `domains/messaging/delivery-status.md`.
- **Decision:** one active `OtpCodes` row per `(TenantId, Destination, Purpose)`; every send on any channel issues a new code that replaces the old one (only the newest works), passes `GuardSms` and a 60-second cooldown taken with one conditional upsert, and is an `OtpSends` row sent by a job after commit. The channel order comes from tenant settings (default WhatsApp authentication template, then SMS, then voice); the switch happens when the user asks for another channel, or automatically once when the first channel reports a permanent failure, never on a silent timeout alone. Order, timings and caps are defaults when the project has none; the owner's channel list wins. Caps on every paid channel, a hashed code and identical answers for existing and unknown numbers are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | SMS plus a manual "send by WhatsApp" or "send by SMS" button |
| Standard | WhatsApp first with automatic fallback on failure, voice as last resort, autofill |
| Advanced | Per-country channel order by cost and delivery rate, silent network verification where available |

## Rules

### Minimum — always, never cut

- Every send, on every channel and including automatic fallbacks, goes through `GuardSms` (`security/sms-pumping-otp-fraud.md`) in the transaction that writes the `OtpSends` row, plus a per-destination hourly cap (default 5, `backend/auth/otp.md`) taken with the same capped counter (`Take` of `security/sms-pumping-otp-fraud.md`, scope `Dest:<TenantId>:<sha256 of the phone>`) before `GuardSms`; it counts all channels together, so switching channels never multiplies the allowance.
- Each send issues a fresh code (CSPRNG, stored as HMAC, `backend/auth/otp.md`) and resets `Attempts`; the previous code stops working at once. The UI says "use the latest code" and names the channel it went to.
- The cooldown is part of the upsert: `ON CONFLICT … DO UPDATE … WHERE "LastSentAt" < now() - interval '60 seconds'`; no row back → `429 RATE_LIMITED` with `Retry-After`. The whole transaction rolls back, so refused sends take no cap.
- The channel the client asks for must be in the tenant's allowed list; anything else → `400 VALIDATION_FAILED`.
- The plain code exists only in the job's encrypted payload column, cleared in the same update that marks the send `Sent` or `Failed`; never in logs, events or analytics.
- Quiet hours never apply to OTP; marketing consent is not needed for it.

### Standard — adds

- WhatsApp uses an approved authentication template: Meta fixes its text ("<code> is your verification code", optional security note and expiry line), allows no URLs, media or emojis, and offers a copy-code or one-tap autofill button that carries the code too (`domains/messaging/whatsapp-templates-flows.md`).
- Automatic fallback: when the WhatsApp send reaches `Failed` with a permanent code (`NotOnChannel`, `InvalidNumber`), the fallback job inserts the next `OtpSends` row unique on `(TenantId, FallbackOf)`; only when that insert returns a row does it rotate the code and enqueue. A replayed status therefore rotates nothing.
- No automatic fallback on `NoReport` or slowness: after 30 seconds the screen offers "send by SMS"; after an SMS attempt and another 60 seconds, "call me" (voice, `domains/messaging/voice-ivr.md`).
- SMS text fits one segment: Arabic UCS-2 at most 70 characters, English GSM-7 at most 160 (`domains/messaging/sms.md`). Android SMS Retriever needs the 11-character app hash on the last line; web autofill (WebOTP) needs `@<domain> #<code>` as the last line. Count both in the segment budget.
- Voice reads the code digit by digit, slowly, twice, in the user's language; the call is a paid send like SMS.
- The answer never reveals whether the number is on WhatsApp: the screen says "if it did not arrive on WhatsApp, we sent an SMS", whatever happened.

### Advanced — adds

- Channel order per destination country from dated price and delivery-rate rows (`SystemSettings`), reviewed monthly.
- Per-channel funnel: requested, sent, delivered, verified; a channel whose verify rate drops alerts and can be moved down the order.

## Edge cases

| Case | Expected behaviour |
|---|---|
| WhatsApp reports `Failed` "not a WhatsApp user" 3 s after the send | Fallback job inserts the SMS `OtpSends` row, rotates the code, enqueues the SMS once; the screen shows "sent by SMS" |
| WhatsApp shows no status for 40 s, user taps "send by SMS" | New code by SMS after the cooldown check; the WhatsApp code, if it arrives later, is rejected as not the newest |
| User taps "send by SMS" twice within a second | The conditional upsert lets one through; the second gets `429 RATE_LIMITED` with `Retry-After`, no second SMS, no cap taken |
| User cycles WhatsApp, SMS, voice, WhatsApp to get many codes | Each counts against the one `Dest:` hourly cap (5) and the 60 s cooldown; the sixth in an hour → `429 RATE_LIMITED` with `Retry-After` until the next hour |
| Request asks for `Voice` on a tenant that allows only WhatsApp and SMS | `400 VALIDATION_FAILED` with `Details` on `Channel` |
| Attacker asks for a voice code to a premium-rate or foreign number | `GuardSms` refuses: `400 VALIDATION_FAILED`, nothing sent or counted |
| The same delivery-failed webhook is processed twice | Unique `(TenantId, FallbackOf)` on `OtpSends`: one fallback, one code rotation |
| Correct code from tenant A entered at tenant B for the same phone | Invalid at B: codes are per `(TenantId, Destination, Purpose)` |
| Tenant allows WhatsApp only and the number is not on WhatsApp | No fallback, nothing else is sent; after 30 s the screen offers email or support, the same screen as any code that did not arrive, so it reveals nothing |
| Data at 100×: 100 OTP requests/s at a launch | One upsert on the unique `(TenantId, Destination, Purpose)` row, four capped counters (destination, tenant, range, global last), one outbox row per request; WhatsApp and SMS jobs run in the `Critical` queue |
| Twice / parallel: user submits the code while the fallback rotates it | The fallback locks the `OtpCodes` row (`FOR UPDATE`) before deciding; if verification committed first the fallback sees `UsedAt` and sends nothing, otherwise verification waits and checks the new code (the old one fails, the user enters the SMS code) |

## Example — Standard, Bun + Hono + Drizzle

```ts
const OtpRequest = z.object({ Phone: z.string().min(6).max(24), Purpose: z.enum(["SignIn", "VerifyPhone"]), Channel: z.enum(["WhatsApp", "Sms", "Voice"]).optional() })

async function IssueCode(Tx: TTx, TenantId: string, Destination: string, Purpose: string, Now: Date) {
  const Code = NewOtpCode()
  const [Row] = await Tx.insert(OtpCodes).values({ TenantId, Destination, Purpose, CodeHash: await HmacCode(Code, Destination), Attempts: 0,
    ExpiresAt: new Date(Now.getTime() + 300_000), LastSentAt: Now })
    .onConflictDoUpdate({
      target: [OtpCodes.TenantId, OtpCodes.Destination, OtpCodes.Purpose],
      set: { CodeHash: sql`excluded."CodeHash"`, Attempts: 0, ExpiresAt: sql`excluded."ExpiresAt"`, UsedAt: null, LastSentAt: sql`excluded."LastSentAt"` },
      setWhere: sql`${OtpCodes.LastSentAt} < ${new Date(Now.getTime() - 60_000).toISOString()}::timestamptz`,
    }).returning({ Id: OtpCodes.Id })
  if (!Row) throw new AppError("RATE_LIMITED", 429, { RetryAfter: 60 })
  return { OtpCodeId: Row.Id, Code }
}

async function TakeDestinationCap(Tx: TTx, TenantId: string, Phone: string, Now: Date) {
  const Scope = `Dest:${TenantId}:${createHash("sha256").update(Phone).digest("hex")}`
  if (!(await Take(Tx, Scope, CairoWindows(Now).Hour, GetSetting<number>("Otp.DestinationHourlyCap"))))
    throw new AppError("RATE_LIMITED", 429, { RetryAfter: 3600 - (Math.floor(Now.getTime() / 1000) % 3600) })
}

export async function RequestOtp(TenantId: string, Body: unknown, Now: Date) {
  const Input = OtpRequest.parse(Body)
  const Allowed = GetSetting<TOtpChannel[]>("Otp.Channels")
  const Channel = Input.Channel ?? Allowed[0]
  if (!Allowed.includes(Channel)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Channel", Code: "not_allowed" }])
  await Db.transaction(async (Tx) => {
    await TakeDestinationCap(Tx, TenantId, NormalizePhone(Input.Phone).Phone, Now)
    const Guard = await GuardSms(Tx, TenantId, Input.Phone, Now)
    const { OtpCodeId, Code } = await IssueCode(Tx, TenantId, Guard.Phone, Input.Purpose, Now)
    const [Send] = await Tx.insert(OtpSends).values({ TenantId, OtpCodeId, Channel, Prefix: Guard.Prefix, Country: Guard.Country, CodeCipher: SealSecret(Code) })
      .returning({ Id: OtpSends.Id })
    await EnqueueMany(Tx, TenantId, [{ Name: "SendOtp", Data: { SendId: Send.Id }, DedupeKey: `OtpSend:${Send.Id}` }])
  })
  return { ResendAfterSeconds: 60, ExpiresInSeconds: 300 }
}

export async function OtpAutoFallback(TenantId: string, FailedSendId: string, Now: Date) {
  await Db.transaction(async (Tx) => {
    const [Failed] = await Tx.select({ OtpCodeId: OtpSends.OtpCodeId, Channel: OtpSends.Channel, Destination: OtpCodes.Destination, Purpose: OtpCodes.Purpose })
      .from(OtpSends).innerJoin(OtpCodes, and(eq(OtpCodes.Id, OtpSends.OtpCodeId), eq(OtpCodes.TenantId, OtpSends.TenantId)))
      .where(and(eq(OtpSends.TenantId, TenantId), eq(OtpSends.Id, FailedSendId), eq(OtpSends.Status, "Failed"), isNull(OtpCodes.UsedAt), gt(OtpCodes.ExpiresAt, Now)))
      .for("update")
    const Allowed = GetSetting<TOtpChannel[]>("Otp.Channels")
    const Index = Failed ? Allowed.indexOf(Failed.Channel as TOtpChannel) : -1
    const Next = Index >= 0 ? Allowed[Index + 1] : undefined
    if (!Failed || !Next || Next === "Voice") return
    await TakeDestinationCap(Tx, TenantId, Failed.Destination, Now)
    const Guard = await GuardSms(Tx, TenantId, Failed.Destination, Now)
    const [Send] = await Tx.insert(OtpSends).values({ TenantId, OtpCodeId: Failed.OtpCodeId, Channel: Next, Prefix: Guard.Prefix, Country: Guard.Country, FallbackOf: FailedSendId })
      .onConflictDoNothing({ target: [OtpSends.TenantId, OtpSends.FallbackOf], where: sql`${OtpSends.FallbackOf} IS NOT NULL` }).returning({ Id: OtpSends.Id })
    if (!Send) return
    const Code = NewOtpCode()
    await Tx.update(OtpCodes).set({ CodeHash: await HmacCode(Code, Failed.Destination), Attempts: 0, LastSentAt: Now, ExpiresAt: new Date(Now.getTime() + 300_000) })
      .where(and(eq(OtpCodes.TenantId, TenantId), eq(OtpCodes.Id, Failed.OtpCodeId), isNull(OtpCodes.UsedAt)))
    await Tx.update(OtpSends).set({ CodeCipher: SealSecret(Code) }).where(and(eq(OtpSends.TenantId, TenantId), eq(OtpSends.Id, Send.Id)))
    await EnqueueMany(Tx, TenantId, [{ Name: "SendOtp", Data: { SendId: Send.Id }, DedupeKey: `OtpSend:${Send.Id}` }])
  })
}
```

`OtpSends` has a unique index on `("TenantId", "FallbackOf") WHERE "FallbackOf" IS NOT NULL` and keeps the range `Prefix` and `Country` for the pumping monitor, never the full number. `SealSecret` encrypts with the app key; the `SendOtp` job opens it, calls the channel adapter, and clears `CodeCipher` in the update that records `Sent` or `Failed`. `HmacCode` and `NewOtpCode` are the ones in `backend/auth/otp.md`. Voice is never an automatic fallback; the user asks for it. The cooldown upsert was run on PostgreSQL 16 (a second call 30 s later returns no row, one 61 s later rotates); the partial unique index on `FallbackOf` is only matched when the `ON CONFLICT` carries its `WHERE` (without it PostgreSQL raises "no unique or exclusion constraint matching"), checked with Drizzle 0.45 `toSQL()` and PostgreSQL 16. A fallback whose failed channel is no longer in the tenant's list stops instead of restarting at the first channel.

## Verify

- [ ] `[M]` Two "resend" requests within 60 s produce one send and one `429` with `Retry-After`; the cap counters moved once.
- [ ] `[M]` After a channel switch, the earlier code fails verification and the newest succeeds.
- [ ] `[M]` No code appears in logs, `OtpSends` after sending, or analytics events.
- [ ] `[S]` A replayed WhatsApp failure report produces exactly one SMS.
- [ ] `[S]` The Arabic SMS with the app hash line is one UCS-2 segment.
- [ ] `[S]` The response body is identical for a number with and without WhatsApp.
- [ ] `[A]` Changing a country's channel order in settings changes the first channel without a deploy.

## Pitfalls

- **Automatic SMS after a fixed timeout in parallel with WhatsApp** → two paid messages for most users → fallback on a failure report or on the user's request.
- **Separate caps per channel** → an attacker gets five sends per channel → one destination cap across channels.
- **Keeping old codes valid "to be friendly"** → several live codes multiply guessing odds → only the newest works.
- **Rotating the code before checking the fallback was not already done** → a replayed webhook silently changes the code the user is typing → insert the fallback row first, rotate only if it was new.

## Related

`backend/auth/otp.md` · `security/sms-pumping-otp-fraud.md` · `domains/messaging/delivery-status.md` · `domains/messaging/whatsapp-templates-flows.md` · `domains/messaging/sms.md` · `domains/messaging/voice-ivr.md` · `domains/egypt/phone-numbers.md`
