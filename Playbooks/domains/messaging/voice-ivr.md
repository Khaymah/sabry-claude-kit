# Voice calls and IVR

- **Situation:** "call the customer to confirm the cash-on-delivery order: press 1 to confirm, 2 to cancel", voice OTP ("call me with the code"), automated appointment reminder calls, an inbound phone menu ("press 1 for order status"), "the customer pressed 1 twice and we confirmed twice", calls at night, the telecom bill after calls to strange numbers.
- **Skip when:** humans make the calls from a call-centre tool and only the outcome is typed into our app, or a contact-centre platform owns the IVR and sends us a final result webhook (then treat that webhook like any other verified provider event). Speech-to-text and text-to-speech quality: `ai/voice-stt-tts.md`.
- **Decision:** every automated call is a `VoiceCalls` row (one active call per `(TenantId, Purpose, Reference)` by a partial unique index) placed by a job after commit through a provider adapter, after `GuardSms` and inside a local calling window; the provider's signed webhooks move the call status by rank and record the keypad answer once (`UPDATE … WHERE "Result" IS NULL`), and the business effect (confirm or cancel an order) runs from the outbox and re-checks the record's current state. The webhook answers the provider with the next prompt within a second, never after a business call. Windows, retry counts and prompts are defaults when the project has none; the owner's script and provider win. Caps on paid calls, signature checks and never trusting caller ID are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Voice OTP as a last-resort channel |
| Standard | Outbound confirmation or reminder calls with keypad answers and retries |
| Advanced | Inbound IVR menus, call recording, transfers to agents, many tenants on shared numbers |

## Rules

### Minimum — always, never cut

- Every outbound call passes `GuardSms` (`security/sms-pumping-otp-fraud.md`): mobile numbers in allowlisted countries only, global and per-tenant daily caps. Premium-rate and international destinations are how toll fraud runs up the bill.
- The call row and its job are written in the business transaction (`EnqueueMany`, `backend/reliability/background-jobs.md`); the provider is called after commit with our row id as its idempotency or client reference.
- One live call per purpose and reference: partial unique index on `(TenantId, Purpose, Reference) WHERE "Status" IN ('Queued','Dialing','Ringing','InProgress')`; a second attempt cannot start while one is live.
- Provider webhooks verify the signature (`security/incoming-webhook-verification.md`), find the call by `ProviderCallId`, take the tenant from our row; status webhooks dedupe through `ProcessedWebhooks`, the keypad webhook through the `Result IS NULL` guard below. Status moves only up a rank (`Queued` < `Dialing` < `Ringing` < `InProgress` < terminal), as in `domains/messaging/delivery-status.md`.
- The keypad answer is recorded once: `UPDATE "VoiceCalls" SET "Result" = $r WHERE "Id" = $id AND "TenantId" = $t AND "Result" IS NULL RETURNING`; only when a row comes back is the business event written to the outbox with `DedupeKey` `Call:<Id>:Result`.
- Caller ID is not identity: an inbound call never reads out personal or order data, and never performs an action, because the displayed number matches a customer; ask for the order number and send an OTP by SMS to the number on file first.
- Never collect card numbers or passwords by keypad.

### Standard — adds

- Calling window per tenant in the customer's zone (default 10:00–21:00 `Africa/Cairo`, `EarliestSend` in `domains/messaging/consent-quiet-hours.md`); a legal limit, if the lawyer confirms one, is a `LegalRules` row. Voice OTP is exempt because the user just asked for it.
- Retries for `NoAnswer` and `Busy`: at most 2 more attempts, 30 minutes apart, inside the window and before the record's deadline (an order not confirmed by its cut-off goes to the owner's rule: manual call list or auto-cancel).
- Answering machine detection on confirmation calls: a machine → hang up without leaving order details, count as `NoAnswer`. Not used for OTP (it delays the code).
- Prompts: prerecorded Egyptian Arabic audio for fixed phrases, TTS only for variable parts; codes and amounts read digit by digit, twice; an invalid or missing key repeats the menu twice, then ends with `NoInput`.
- The business effect re-checks state through the owning playbooks: confirm with `ConfirmCodOrder` (order `Pending`, `ConfirmationStatus = 'Required'`, before `ConfirmDeadline`), cancel with `ChangeStatus(…, "Cancelled")`, which refuses a shipped order; a `409` records the answer and creates a staff task.
- Dialing respects the provider's calls-per-second and concurrent-channel limits through a shared token bucket (`domains/messaging/broadcast-throttling.md`).
- Cost per call (provider's billed seconds and price) stored on the row; daily spend per tenant on the dashboard.

### Advanced — adds

- Recording only after an announced notice; recordings in private tenant-scoped storage with a retention period (`security/personal-data.md`).
- Transfers go only to numbers configured by staff, never to a number entered by the caller (an open transfer is a toll-fraud relay).
- Inbound menus are a stored state machine per tenant, versioned; a call keeps the version it started with.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer presses 1, provider retries the keypad webhook | First request records `Confirmed` and writes one outbox event; the retry finds `Result` set, writes nothing, answers with the closing prompt |
| Customer presses 2 (cancel) after the order was shipped | `Cancelled` recorded on the call; the order is unchanged; a staff task is created |
| Voicemail answers the confirmation call | Machine detected: hang up with no details, `NoAnswer`, next attempt in 30 minutes if inside the window |
| Third attempt unanswered | Final status `NoAnswer`; the order follows the owner's rule (manual list by default) |
| Retry would fall at 21:20 Cairo | Deferred to 10:00 next day local; skipped if the order's confirmation deadline passes first |
| `completed` status arrives before `ringing` | Rank keeps `Completed`; the late `Ringing` is a no-op |
| Two retry jobs fire for the same order | The partial unique index on live calls rejects the second insert; one call is placed |
| Caller presses 9 (no such option) or nothing | Menu repeated twice, then `NoInput` and a polite end |
| Request to call `+88213…` or a foreign landline | `GuardSms` → `400 VALIDATION_FAILED`, nothing dialed |
| Keypad webhook without a valid signature, or for another tenant's call | `401` for a bad signature; a valid one acts only on our row and its tenant; staff of tenant B opening tenant A's call → `404` |
| Inbound caller whose number matches a customer asks for her order address | Not read out; the IVR asks for the order number and sends an SMS code to the number on file |
| Data at 100×: 20,000 confirmation calls a day, provider limit 5 calls/s | Calls paced by the shared bucket (20,000 ÷ 5 = about 67 minutes of dialing); `VoiceCalls` unique on `(Provider, ProviderCallId)` and indexed on `(TenantId, Status, NextAttemptAt)`; not partitioned, because the live-call partial unique index could not then exist without the partition column; rows older than 13 months archived in batches of 10,000 |
| Twice / parallel: the customer presses 1 while the agent cancels the order in the dashboard | Both reach the order through its state transition; whichever commits first wins, the other gets `409` and becomes a staff task |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Answers: Record<string, "Confirmed" | "Cancelled"> = { "1": "Confirmed", "2": "Cancelled" }

App.post("/webhooks/voice/:Provider/gather", async (C) => {
  const Provider = C.req.param("Provider")
  const Raw = await C.req.text()
  const Connection = await VerifyProviderSignature(Provider, Raw, C.req.raw.headers)
  if (!Connection) return C.text("Invalid", 401)
  const Input = ParseGather(Provider, Raw)
  const [Call] = await Db.select({ Id: VoiceCalls.Id, TenantId: VoiceCalls.TenantId, Locale: VoiceCalls.Locale, Tries: VoiceCalls.MenuTries })
    .from(VoiceCalls).where(and(eq(VoiceCalls.Provider, Provider), eq(VoiceCalls.ProviderCallId, Input.CallId)))
  if (!Call) return C.body(Voice.Hangup(), 200, { "Content-Type": Voice.ContentType })
  const Result = Answers[Input.Digits ?? ""]
  if (!Result) {
    const Again = Call.Tries < 2
    await Db.update(VoiceCalls).set({ MenuTries: sql`${VoiceCalls.MenuTries} + 1`, Result: Again ? undefined : "NoInput" })
      .where(and(eq(VoiceCalls.TenantId, Call.TenantId), eq(VoiceCalls.Id, Call.Id), isNull(VoiceCalls.Result)))
    return C.body(Again ? Voice.Menu(Call.Locale) : Voice.Goodbye(Call.Locale), 200, { "Content-Type": Voice.ContentType })
  }
  await Db.transaction(async (Tx) => {
    const [Recorded] = await Tx.update(VoiceCalls).set({ Result })
      .where(and(eq(VoiceCalls.TenantId, Call.TenantId), eq(VoiceCalls.Id, Call.Id), isNull(VoiceCalls.Result)))
      .returning({ Reference: VoiceCalls.Reference, Purpose: VoiceCalls.Purpose })
    if (Recorded) await EnqueueMany(Tx, Call.TenantId, [{ Name: "ApplyCallResult", Data: { CallId: Call.Id, Result }, DedupeKey: `Call:${Call.Id}:Result` }])
  })
  return C.body(Voice.Thanks(Call.Locale, Result), 200, { "Content-Type": Voice.ContentType })
})

export async function ApplyCallResult(TenantId: string, CallId: string, Result: "Confirmed" | "Cancelled", Now: Date) {
  const [Call] = await Db.select({ OrderId: VoiceCalls.Reference }).from(VoiceCalls)
    .where(and(eq(VoiceCalls.TenantId, TenantId), eq(VoiceCalls.Id, CallId), eq(VoiceCalls.Purpose, "CodConfirm")))
  if (!Call) return
  try {
    if (Result === "Confirmed") await ConfirmCodOrder(TenantId, Call.OrderId, "Call", null, Now)
    else await Db.transaction((Tx) => ChangeStatus(Tx, TenantId, Call.OrderId, "Cancelled", CallId, Now, "CustomerCancelledAtConfirmation"))
  } catch (E) {
    if (!(E instanceof AppError) || E.Status !== 409) throw E
    await CreateStaffTask(TenantId, { Kind: "CallAnswerNotApplied", EntityId: Call.OrderId, Note: `${Result}:${E.Code}` })
  }
}
```

`Voice` builds the provider's response document (TwiML-style XML or the provider's JSON); the webhook does two short statements and returns, so the caller hears no silence. `ConfirmCodOrder` (`domains/commerce/cod-order-confirmation.md`) confirms only a `Pending` COD order whose `ConfirmationStatus` is `Required` before its deadline; `ChangeStatus` (`domains/commerce/order-state-machine.md`) cancels only from a status that allows `Cancelled` (never `Shipped`) and returns stock; either one's `409` becomes a staff task. The webhook is the one lookup by provider id without a tenant, under the webhook worker's role; every later statement carries the row's `TenantId`. The keypad guard and the live-call partial unique index were run on PostgreSQL 16 (a replayed keypad update returns no row; a second live call for the same reference fails with `23505`, read with `PgCode` (`backend/data/advisory-locks.md`)).

## Verify

- [ ] `[M]` A voice call to a premium-rate or non-allowlisted number is refused before any provider call.
- [ ] `[M]` Replaying the keypad webhook 3 times confirms the order once.
- [ ] `[M]` An inbound caller cannot hear order details without the SMS code.
- [ ] `[S]` A retry that would land after 21:00 Cairo is scheduled for 10:00 the next day.
- [ ] `[S]` A machine-answered confirmation call leaves no order details.
- [ ] `[S]` Pressing 2 on a shipped order creates a staff task and leaves the order shipped.
- [ ] `[A]` A recording exists only for calls that played the notice.

## Pitfalls

- **Doing the order update inside the keypad webhook and calling other services** → the caller hears silence and the provider retries → record the answer, enqueue the effect.
- **Trusting caller ID** → spoofed calls read customers' data → OTP to the number on file.
- **Unlimited outbound destinations** → international revenue-share fraud overnight → `GuardSms` on every call.
- **Retrying no-answer calls back to back** → the customer gets three calls in five minutes, at night → spaced retries inside the window.

## Related

`security/sms-pumping-otp-fraud.md` · `domains/messaging/otp-channel-fallback.md` · `domains/messaging/delivery-status.md` · `domains/messaging/consent-quiet-hours.md` · `domains/commerce/order-state-machine.md` · `ai/voice-stt-tts.md` · `security/incoming-webhook-verification.md`
