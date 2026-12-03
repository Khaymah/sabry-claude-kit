# CAPTCHA and bot challenges on forms

- **Situation:** add a CAPTCHA to sign-up, OTP, password reset or the contact form, "bots are filling our forms", Turnstile vs reCAPTCHA vs hCaptcha, CAPTCHA only after failures, the CAPTCHA provider is down, a mobile app that cannot show a widget, spam leads with gibberish names.
- **Skip when:** the form is behind sign-in and has per-user limits that already make abuse pointless. Where to require it on sign-in: `security/brute-force-lockout.md`; scraping and quotas: `security/scraping-bot-abuse.md`; edge challenges: `devops/cloudflare-ddos-waf.md`.
- **Decision:** a CAPTCHA is one layer at the points bots profit from (sign-up, OTP and reset sends, public forms, repeated failures), verified once on the server with success, hostname and action all checked, before any costly work; rate limits and budgets stay in place because solver farms pass CAPTCHAs. Turnstile is the default provider when the project has none; when the provider is unreachable, actions that cost money (SMS) fail closed and the rest keep their other limits. Codes and thresholds are defaults; server-side verification and limits behind it stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any public form that sends SMS or email or creates accounts: server-verified CAPTCHA plus a honeypot |
| Standard | Production: adaptive challenges, per-action fail mode, pass-rate metrics, mobile alternative |
| Advanced | Targeted attacks: attestation for mobile, per-tenant hostnames, solver-farm detection by economics |

## Rules

### Minimum — always, never cut

- Verify on the server: `POST https://challenges.cloudflare.com/turnstile/v0/siteverify` with `secret`, `response` and `remoteip`; accept only `success: true`, a `hostname` in our allowed list and the expected `action`. The browser's "solved" callback is never proof.
- The secret key lives in server config (`security/secrets.md`); only the site key reaches the browser.
- Order per request: input validation (token at most 2,048 characters) → cheap rate limits → CAPTCHA verify → attempt reservation and real work. Never call the provider inside a database transaction.
- A token is valid 300 seconds and meant for one validation, but the provider's reuse detection is eventually consistent (Cloudflare's docs: replays within about 5 seconds can pass). So we mark each token used ourselves (`SET NX` on its hash for 300 s) before calling siteverify; the form resets the widget after any failed submit.
- Missing or failed token → `400 CAPTCHA_FAILED`, and nothing else happens (no SMS, no account, no email).
- Public forms also carry a honeypot field and a server-signed render timestamp; a filled honeypot or a submit under 2 seconds gets the normal success response and nothing is stored.
- Never the only control: OTP still has per-number and daily budgets (`backend/auth/otp.md`), sign-up still verifies email or phone.

### Standard — adds

- Adaptive: sign-in shows the widget only after 3 failures for the identifier or when the global failure ratio is high (`security/brute-force-lockout.md`); OTP resend, sign-up and public forms always.
- Provider unreachable (3 s timeout): OTP and SMS sends return `503 CAPTCHA_UNAVAILABLE` with `Retry-After: 30`; sign-in for an identifier past 3 failures waits the same way; contact forms are accepted into a moderation queue.
- Metrics: verify calls, pass ratio and error codes per action; alert when the pass ratio jumps (a solver farm) or the error rate climbs (key or hostname misconfigured).
- Native mobile apps do not embed the web widget in the normal flow; they rely on per-device limits and, at Advanced, attestation.
- Accessibility: the widget is the invisible or managed mode; a user who cannot pass it has a support contact, never a dead end (`frontend/accessibility.md`).

### Advanced — adds

- White-label or custom domains: the allowed hostname list is read per tenant from its verified domains.
- Mobile: Play Integrity or App Attest verdicts verified on the server before OTP sends.
- Economics over puzzles: per-target and global daily budgets make each solved CAPTCHA worth less than it costs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| OTP send with no token | `400 CAPTCHA_FAILED`; no SMS |
| A token reused from an earlier solved page | Our used-token key exists (or the provider answers `timeout-or-duplicate`); `400 CAPTCHA_FAILED` |
| Token solved on another site that embeds our site key | `hostname` is not in our list; `400 CAPTCHA_FAILED` |
| Token issued for action `contact` sent to OTP send | Action mismatch; `400 CAPTCHA_FAILED` |
| User leaves the form open for 10 minutes, then submits | Expired token; `400 CAPTCHA_FAILED`; the widget resets and the user retries |
| Provider times out during OTP send | `503 CAPTCHA_UNAVAILABLE`, `Retry-After: 30`; no SMS |
| A 5,000-character token string | `400 VALIDATION_FAILED` at the edge; the provider is not called |
| Honeypot filled on the contact form | `200` with the normal body; nothing stored; counted in metrics |
| Cross-tenant: token solved on tenant A's custom domain, posted to tenant B's API | `hostname` is not one of B's domains; `400 CAPTCHA_FAILED` |
| Data at 100×: 1,000 OTP sends a second during an attack | Per-IP limits reject most before the provider call; verify calls run with keep-alive, a 3 s timeout and a concurrency cap of 200; the SMS budget caps the rest |
| Twice / parallel: the same token sent in two requests at once (single-packet replay) | Our `SET NX` on the token hash lets one through; the other gets `400 CAPTCHA_FAILED` without calling the provider, whose own duplicate check may lag by seconds |
| Provider returns a 200 with a body that is not the expected JSON | `503 CAPTCHA_UNAVAILABLE`, never a `500` and never a pass |

## Example — Standard, Bun + Hono

```ts
const TurnstileResult = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  "error-codes": z.array(z.string()).default([]),
})

export async function VerifyCaptcha(Token: string, Action: string, Ip: string, AllowedHosts: string[]) {
  if (!Token || Token.length > 2048) throw new AppError("CAPTCHA_FAILED", 400)
  const First = await Redis.set(`captcha:${Sha256(Token)}`, "1", "EX", 300, "NX").catch(() => { throw new AppError("CAPTCHA_UNAVAILABLE", 503) })
  if (First !== "OK") throw new AppError("CAPTCHA_FAILED", 400)
  const Body = new URLSearchParams({ secret: GetSecret("Turnstile.SecretKey"), response: Token, remoteip: Ip })
  let Res: Response
  try {
    Res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: Body, signal: AbortSignal.timeout(3000) })
  } catch {
    throw new AppError("CAPTCHA_UNAVAILABLE", 503)
  }
  if (!Res.ok) throw new AppError("CAPTCHA_UNAVAILABLE", 503)
  const Parsed = TurnstileResult.safeParse(await Res.json().catch(() => null))
  if (!Parsed.success) throw new AppError("CAPTCHA_UNAVAILABLE", 503)
  const Result = Parsed.data
  CaptchaMetrics.Record(Action, Result.success, Result["error-codes"])
  if (!Result.success || Result.action !== Action || !Result.hostname || !AllowedHosts.includes(Result.hostname)) throw new AppError("CAPTCHA_FAILED", 400)
}

AuthRoutes.post("/otp/send", RateLimit("OtpIp", (C) => C.get("ClientIp"), true), zValidator("json", OtpSendInput), async (C) => {
  const Input = C.req.valid("json")
  try {
    await VerifyCaptcha(Input.CaptchaToken, "otp-send", C.get("ClientIp"), GetSetting("Captcha.Hosts"))
  } catch (Err) {
    if (Err instanceof AppError && Err.Status === 503) C.header("Retry-After", "30")
    throw Err
  }
  await SendOtp(C.get("TenantId"), NormalizePhone(Input.Phone))
  return C.json({ Success: true })
})
```

The frontend renders the widget with `data-action="otp-send"` so the action comes back in the result. Endpoint, fields (`success`, `hostname`, `action`, `error-codes`), the 2,048-character cap and 300-second validity were checked against Cloudflare's server-side validation page; re-check on upgrades. Use Cloudflare's documented test keys in CI, never the live secret. hCaptcha verifies at `https://api.hcaptcha.com/siteverify` with the same shape; reCAPTCHA v3 returns a `score` that needs a threshold per action.

Other stacks: the same server call from any language; Laravel and Django packages exist but must still check hostname and action.

## Verify

- [ ] `[M]` OTP send without a token, with a used token and with a wrong-action token: all 400, no SMS in the provider log.
- [ ] `[M]` `grep -rn "Turnstile.SecretKey\|TURNSTILE_SECRET" frontend/` finds nothing.
- [ ] `[M]` A honeypot-filled contact form stores nothing and returns 200.
- [ ] `[S]` Blocking the provider host makes OTP send return 503 with `Retry-After`.
- [ ] `[S]` The pass-ratio metric exists per action and has an alert.
- [ ] `[A]` A custom-domain tenant's form passes; the same token on another tenant fails.

## Pitfalls

- **Trusting the widget's client callback** → bots skip the widget entirely → server verification.
- **Not checking `hostname` and `action`** → tokens farmed on another page work everywhere → check both.
- **CAPTCHA as the only defence on OTP** → solver farms send thousands of SMS → per-number and daily budgets too.

## Related

`security/brute-force-lockout.md` · `security/scraping-bot-abuse.md` · `backend/auth/otp.md` · `backend/reliability/rate-limit.md` · `devops/cloudflare-ddos-waf.md` · `domains/content/surveys-forms.md`
