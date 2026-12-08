# OTP code entry and SMS autofill

- **Situation:** the screen where the user types the code sent by SMS or WhatsApp: "make the code fill itself", iOS "From Messages" suggestion, Android SMS Retriever and the app hash, six separate boxes, pasting the whole SMS, Arabic-Indic digits, "resend code" timer, "the code works on Android in debug but not from the Play Store".
- **Skip when:** generating, hashing, rate-limiting and verifying codes (`backend/auth/otp.md`), SMS cost fraud (`security/sms-pumping-otp-fraud.md`), authenticator-app TOTP (no SMS to read). This file is the app side and the message template that autofill needs.
- **Decision:** one real `TextInput` (six boxes, if wanted, are drawn over it) with `textContentType="oneTimeCode"` and `autoComplete="one-time-code"` on iOS and `autoComplete="sms-otp"` on Android, `number-pad`, digits normalised and cut to six in code (never `maxLength={6}`, which truncates a pasted SMS before it is parsed); when six digits are present the app submits once; Android zero-tap reading uses the SMS Retriever API with the app hash of the Play App Signing key appended to the SMS, never the `READ_SMS` permission; the server sends a per-platform template and stays the only judge of the code. Template wording, lengths and timers are defaults when the project has none; no SMS permission and server-side verification are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Phone verification: one input with OS autofill hints, normalised digits, single submit, resend timer from the server |
| Standard | Sign-in by code in production: SMS Retriever on Android, per-platform templates, paste handling, error states |
| Advanced | Domain-bound codes, WhatsApp authentication templates with copy-code or one-tap, delivery metrics per route |

## Rules

### Minimum — always, never cut

- One `TextInput` holds the code; separate boxes are only a visual layer over it, so OS autofill and paste work.
- iOS: `textContentType="oneTimeCode"` and `autoComplete="one-time-code"`; Android: `autoComplete="sms-otp"`; both `keyboardType="number-pad"`. `maxLength` stays loose (200): the OS truncates a paste to `maxLength` before `onChangeText`, so a pasted SMS cut to 6 characters loses the code.
- Input is normalised as typed: Arabic-Indic and Persian digits to ASCII, everything else dropped; a pasted "رمز التحقق 482913" keeps `482913`, and digits inside the hash line are never glued onto the code.
- Six digits submit automatically once; the input is locked while the request runs; a wrong code clears the field and shows the server's message.
- The app never verifies, stores or logs the code, and never shows it in a toast or analytics event.
- Never request `READ_SMS` or `RECEIVE_SMS` (store policy rejects it for OTP); block them in config if a library adds them (`mobile/permission-prompts.md`).
- The resend button is disabled for the server's cooldown (`429 RATE_LIMITED` with `Retry-After`, default 60 s); the timer comes from the server answer, not a client constant.

### Standard — adds

- Android SMS Retriever (zero-tap): the app starts listening when the code screen opens and again on every resend (a Retriever session ends after 5 minutes), and stops when the screen closes; the SMS ends with the 11-character app hash.
- The app hash is computed from the Play App Signing certificate (the one Google signs store builds with), not the upload key; debug, preview and production builds each have their own hash, and the server keeps the list per environment in `SystemSettings`.
- The server picks the template by the requesting app's platform (`X-App-Platform`): Android gets the hash line, iOS does not; both stay within one SMS segment (70 characters for Arabic text).
- The code screen shows the destination masked (`+20 10•• ••• 789`) and a "wrong number?" link back.
- Error states from the server: wrong code (attempts left), expired (resend), too many attempts (wait), all with one message style.

### Advanced — adds

- Domain-bound codes on iOS: the last SMS line is `@app.example.com #482913`, so Safari and the app only offer the code on our associated domain.
- WhatsApp authentication templates with a copy-code button, or one-tap autofill on Android where Meta supports it (needs the app's package and signature hash registered with Meta; confirm the current Meta rules).
- Per-route delivery and verify rates watched for broken routes or fraud (`backend/auth/otp.md` Advanced).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User pastes `١٢٣٤٥٦` from a message shown in Arabic digits | Field holds `123456`; submitted once |
| User pastes the whole SMS text, hash line included | The standalone six-digit group is kept (the hash's digits are ignored); auto-submit |
| Android zero-tap works in the debug build but not from the Play Store | The SMS carries the debug or upload-key hash; fixed by sending the hash of the Play App Signing key for production |
| Code arrives after it expired (slow SMS route) | Server says expired; the field clears; "resend" is offered when the cooldown ends |
| User requests three codes and the first arrives last | Only the newest code is valid on the server (`backend/auth/otp.md`); autofill of the older one gets "wrong code" and the newer message follows |
| Attacker automates guesses through the app's verify call | Server allows 5 attempts per code and rate-limits per IP and destination; the app's lock adds nothing to security |
| Arabic template plus the hash line exceeds 70 characters | Template fails the length check in the server's template test; never split into two segments |
| User leaves the code screen and the SMS arrives later | Retriever listener was stopped; nothing is read; returning shows the code in the iOS / keyboard suggestion only |
| Old rows: templates without the hash line used by older builds | Hash appended for Android requests from builds that support the Retriever; older builds keep manual entry |
| Data at 100×: 50 code requests/s at a campaign launch | Templates are cached per platform and language; sending goes through the queue with the SMS fraud gate (`security/sms-pumping-otp-fraud.md`); the app only waits for the server answer |
| Twice / parallel: autofill and the user's typing both complete the code at the same moment | The submit lock sends one request; the server's single conditional update accepts the code once |

## Example — Standard, Expo SDK 58 (React Native `TextInput`, `react-native-otp-verify`)

```tsx
import { useEffect, useRef, useState } from "react"
import { Platform, TextInput } from "react-native"
import { removeListener, startOtpListener } from "react-native-otp-verify"

export const ToAsciiDigits = (S: string) =>
  S.replace(/[٠-٩۰-۹]/g, (D) => String(D.charCodeAt(0) - (D.charCodeAt(0) >= 0x06f0 ? 0x06f0 : 0x0660)))

export function ExtractCode(Raw: string) {
  const Ascii = ToAsciiDigits(Raw)
  return /(^|\D)(\d{6})(?!\d)/.exec(Ascii)?.[2] ?? Ascii.replace(/\D/g, "").slice(0, 6)
}

export function OtpInput({ OnComplete, Disabled, SentAt }: { OnComplete: (Code: string) => Promise<void>; Disabled: boolean; SentAt: number }) {
  const [Code, SetCode] = useState("")
  const Busy = useRef(false)

  const Accept = async (Raw: string) => {
    const Next = ExtractCode(Raw)
    SetCode(Next)
    if (Next.length !== 6 || Busy.current) return
    Busy.current = true
    try {
      await OnComplete(Next)
    } catch {
      SetCode("")
    } finally {
      Busy.current = false
    }
  }
  const AcceptRef = useRef(Accept)
  AcceptRef.current = Accept

  useEffect(() => {
    if (Platform.OS !== "android") return
    void startOtpListener((Message) => {
      const Found = /(^|\D)(\d{6})(?!\d)/.exec(ToAsciiDigits(String(Message)))?.[2]
      if (Found) void AcceptRef.current(Found)
    })
    return () => removeListener()
  }, [SentAt])

  return (
    <TextInput
      value={Code}
      onChangeText={(S) => void Accept(S)}
      editable={!Disabled}
      keyboardType="number-pad"
      maxLength={200}
      textContentType="oneTimeCode"
      autoComplete={Platform.OS === "ios" ? "one-time-code" : "sms-otp"}
      importantForAutofill="yes"
      accessibilityLabel={T("Otp.Label")}
      style={{ writingDirection: "ltr", textAlign: "center", letterSpacing: 12, fontSize: 24 }}
    />
  )
}
```

`OnComplete` posts the code through `ApiFetch` (no idempotency key needed: verification is one conditional update on the server) and throws on a wrong code, which clears the field. `SentAt` changes on every successful send or resend, which restarts the Retriever. Android SMS template from the server, with the hash for the production signing key from `SystemSettings`:

```text
رمز الدخول 482913 لا تشاركه مع أحد
FA+9qCX9VSu
```

`react-native-otp-verify` needs a development build (not Expo Go); `getHash()` from the same library prints the hash for the build it runs in, which is how each environment's hash is recorded. Typechecked with `tsc --strict` against React Native 0.88 `TextInput` (`autoComplete` values `one-time-code` and `sms-otp`, `textContentType`, `importantForAutofill`) and `react-native-otp-verify` 1.2 typings; `ExtractCode` was run on Arabic-Indic, Persian and full-SMS inputs. The library is a legacy bridge module (`NativeModules` plus `NativeEventEmitter`, no TurboModule spec), so on the New Architecture it relies on React Native's interop layer: its Android build was not run here, so confirm zero-tap in a dev build of your SDK version, or swap in a maintained SMS Retriever module with the same hash rules.

Other stacks: Flutter `pinput` with `autofillHints: [AutofillHints.oneTimeCode]` and `smart_auth` for the SMS Retriever / User Consent APIs.

## Verify

- [ ] `[M]` On iOS, an SMS with the code shows "From Messages" above the keyboard; one tap fills and submits once.
- [ ] `[M]` `grep -rn "READ_SMS\|RECEIVE_SMS" android/ app.config.ts` finds nothing, and the store build's manifest has neither.
- [ ] `[M]` Pasting Arabic-Indic digits submits the ASCII code.
- [ ] `[S]` A Play internal-track build fills the code with no tap from an SMS carrying the production hash.
- [ ] `[S]` The resend timer equals the server's `Retry-After`.
- [ ] `[A]` A domain-bound SMS is offered in the app and on our website, not elsewhere.

## Pitfalls

- **Six separate `TextInput`s** → OS autofill and paste fill only the first box → one input, boxes drawn over it.
- **Upload-key hash in production SMS** → zero-tap works for testers only → Play App Signing key hash.
- **`READ_SMS` permission to read the code** → store rejection and a privacy problem → SMS Retriever or OS autofill.
- **Client-side resend timer only** → users hit `429` repeatedly → timer from the server's answer.

## Related

`backend/auth/otp.md` · `security/sms-pumping-otp-fraud.md` · `domains/messaging/sms.md` · `domains/messaging/whatsapp.md` · `mobile/forms-keyboard.md` · `mobile/permission-prompts.md` · `domains/egypt/phone-numbers.md`
