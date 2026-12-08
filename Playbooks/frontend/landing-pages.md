# Landing pages

- **Situation:** a campaign or product landing page: ads on Facebook, TikTok or Google pointing to one page, a lead form ("سيب رقمك ونكلمك"), a WhatsApp button, "which ad brought this lead", "the page is slow on mobile data", "bots fill the form with junk", an A/B test of the headline, "the pixel says 100 leads but the CRM has 60", a Ramadan offer page with a countdown.
- **Skip when:** the plumbing that makes a public page indexable (metadata, canonical, sitemap, JSON-LD, hreflang): `frontend/seo-technical.md`; loading pixels and tags: `quality/performance/third-party-scripts.md`; the banner: `frontend/cookie-consent-ui.md`; what happens to the lead after it is stored: `domains/crm/leads-pipeline.md`.
- **Decision:** a landing page is a statically generated server component in the `(marketing)` route group with its headline, offer and form in the first HTML, one primary call to action, and a first-load JavaScript budget checked in CI; the lead form posts to our own server action guarded by a honeypot, a signed render time, a per-IP rate limit and Turnstile, with the phone normalised and the tenant taken from the site, never the form; first-touch UTM parameters are captured in middleware into a bounded `HttpOnly` cookie and attached to the lead on the server; pixels fire only after consent and only from the thank-you state. Budgets, names and limits are defaults when the project has none; bot protection, server-side attribution and consent are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One page, one form, a WhatsApp button |
| Standard | Paid campaigns: attribution, consent, bot protection, performance budget, Arabic and English |
| Advanced | Many campaign pages edited by marketing, A/B tests, high traffic bursts from ads |

## Rules

### Minimum — always, never cut

- Content and form are in the server HTML (SSG or ISR): an ad click on a 3G phone sees the offer before any JavaScript runs. No client `fetch` above the fold.
- One lead endpoint for every landing page: a server action or `POST /api/leads` that validates with Zod (name 2–100 chars, phone through `NormalizePhone`, message ≤ 1,000 chars), takes the `TenantId` from the site's configuration, and never trusts hidden fields for price, campaign cost, owner or status.
- Bot floor (`security/captcha-bot-defence.md`): honeypot field and a server-signed render time (under 2 s or forged → the same success answer, nothing stored), a per-IP limit (default 5/min; mobile carriers put many visitors behind one IP, so Turnstile is the real gate and the limit is raised if real leads hit it), and Turnstile verified on the server before any SMS, email or CRM work.
- The form keeps its values on failure and shows field errors from the server (`frontend/forms.md`); success shows a thank-you state with what happens next ("we call you within one working day").
- The WhatsApp button is a plain link `https://wa.me/<digits>?text=<encodeURIComponent(text)>` (international number, digits only, no `+`), with the number from config, never a script widget on first load.

### Standard — adds

- Performance budget for the `(marketing)` group: LCP under 2.5 s on a mid Android over 4G, CLS under 0.1, first-load JS under 100 KB gzipped (CI check on the build report); hero image through `next/image` with `priority`, explicit size and AVIF or WebP; fonts per `quality/performance/font-loading.md`; video is a poster with a click-to-load facade.
- Attribution: middleware stores the first touch (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`, `gclid`, `fbclid`, landing path) in an `Attribution` cookie for 30 days: allow-listed keys only, each value ≤ 100 chars of letters, digits, `_ . - /`, the whole cookie ≤ 1 KB, never overwritten by a later visit. The server reads it when storing the lead and re-applies the same allow-list and character rule (the visitor can edit the cookie); the form has no UTM hidden fields.
- Each form render carries an `IdempotencyKey`; a double submit or a retry creates one lead (`backend/reliability/idempotency.md`). The same phone again within 24 hours adds an activity to the open lead instead of a new one (`domains/crm/leads-pipeline.md`).
- Conversion events (`Lead`) fire once from the thank-you state after the server confirmed, with our lead id as the event id for dedupe with server-side forwarding, and only with marketing consent (`frontend/analytics-tracking-client.md`); never on button click.
- Countdowns use a server-provided `EndsAt` in UTC and render in `Africa/Cairo`; when it passes the page shows "offer ended", and the server refuses the expired offer whatever the page says.
- Arabic first: `dir="rtl"` on the server, numbers per `frontend/arabic-latin-numerals.md`, the phone field `dir="ltr"` with `inputMode="tel"` (`frontend/phone-input.md`).

### Advanced — adds

- A/B tests: middleware assigns the variant into a signed cookie and rewrites to a variant path (`/ar/offer` → `/ar/offer/b`) so each variant is cached by URL with no flicker; the canonical stays the base URL; exposure is logged with the lead (`frontend/feature-flags-client.md`).
- Pages composed by marketing from approved blocks in the CMS (`domains/content/cms-publishing.md`); no raw HTML or script fields.
- Ad traffic spikes: pages served from the CDN cache; the lead action is the only dynamic call and is rate limited.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Bot fills the hidden `Website` field | Same success answer, nothing stored, counted in metrics |
| Script posts the action directly 200 times a minute from one IP | Five pass the limit, the rest get `RATE_LIMITED`; each passing one still needs a valid Turnstile token |
| Form submitted with `TenantId`, `OwnerId` or `Status` added in DevTools | Not in the schema, ignored; the tenant comes from the site; the lead starts in the default stage |
| `?utm_campaign=<script>alert(1)</script>`, or the visitor edits the `Attribution` cookie by hand | Fails the character rule in middleware and again on the server; that key is dropped, the lead is still stored; no markup reaches the database |
| Visitor clicks an ad, leaves, returns from Google a week later and submits | First-touch cookie still holds the ad campaign; the lead shows the ad as source |
| Phone typed `٠١٠١٢٣٤٥٦٧٨` | Normalised to `+201012345678`; same as the Latin form for dedupe |
| Visitor declined marketing consent | Lead stored with attribution; no pixel event; reports count the lead from our database |
| Offer `EndsAt` passed while the page was open | Countdown shows "ended"; submitting the expired offer is refused by the server with the current offers |
| Data at 100×: an ad sends 3,000 visitors in 5 minutes | Static page from the CDN; the lead action takes a few hundred writes, each one indexed insert; no server render per visit |
| Twice / parallel: submit tapped twice on a slow network | Button disabled while pending; the same `IdempotencyKey` returns the first result; one lead, one conversion event |

## Example — Standard, Next.js server action

```ts
"use server"

const LeadInput = z.object({
  Name: z.string().trim().min(2).max(100),
  Phone: z.string().trim().max(30),
  Message: z.string().trim().max(1000).default(""),
  Website: z.string().max(0),
  Stamp: z.string().max(200),
  Captcha: z.string().max(2048),
  IdempotencyKey: z.uuid(),
})
const AttributionKeys = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "gclid", "fbclid", "landing_path"]
const AttributionValue = z.string().regex(/^[\p{L}\p{N}_.\/-]{1,100}$/u).optional().catch(undefined)
const AttributionSchema = z.object(Object.fromEntries(AttributionKeys.map((K) => [K, AttributionValue]))).catch({})

export async function SubmitLead(Form: FormData): Promise<{ Ok: boolean; Code?: string; Details?: { Field: string; Code: string }[] }> {
  const Raw = Object.fromEntries(["Name", "Phone", "Message", "Website", "Stamp", "Captcha", "IdempotencyKey"].map((K) => [K, String(Form.get(K) ?? "")]))
  if (Raw.Website) return { Ok: true }
  const Parsed = LeadInput.safeParse(Raw)
  if (!Parsed.success) return { Ok: false, Code: "VALIDATION_FAILED", Details: Parsed.error.issues.slice(0, 50).map((I) => ({ Field: I.path.join("."), Code: I.code })) }
  const RenderedAt = VerifyRenderStamp(Parsed.data.Stamp)
  if (RenderedAt === null || Date.now() - RenderedAt < 2_000) return { Ok: true }
  const Ip = (await headers()).get("x-real-ip") ?? "unknown"
  if (!(await TakeRateLimit(`lead:${Ip}`, 5))) return { Ok: false, Code: "RATE_LIMITED" }
  if (!(await VerifyTurnstile(Parsed.data.Captcha, Ip, "lead"))) return { Ok: false, Code: "CAPTCHA_FAILED" }
  const Phone = NormalizePhone(Parsed.data.Phone)
  if (!Phone) return { Ok: false, Code: "VALIDATION_FAILED", Details: [{ Field: "Phone", Code: "invalid_format" }] }
  const Cookie = (await cookies()).get("Attribution")?.value ?? "{}"
  let Attribution: Record<string, string | undefined> = {}
  try { if (Cookie.length <= 1024) Attribution = AttributionSchema.parse(JSON.parse(decodeURIComponent(Cookie))) } catch {}
  await LeadsService.CreateFromWeb({ TenantId: CurrentSiteTenantId(), Name: Parsed.data.Name, Phone, Message: Parsed.data.Message, Attribution, IdempotencyKey: Parsed.data.IdempotencyKey })
  return { Ok: true }
}
```

`VerifyRenderStamp` checks an HMAC over the render time (pages are static, so a tiny route handler issues the stamp when the form becomes visible, and the form makes its `IdempotencyKey` with `crypto.randomUUID()` on mount, never in the static HTML, where every visitor would share it); `x-real-ip` is set by Nginx and overwritten there, never taken from the client. `CaptureAttribution` in middleware copies the allow-listed parameters into the cookie as described above. `LeadsService.CreateFromWeb` stores the lead and the idempotency key in one transaction and enqueues the notification through the Outbox (`backend/reliability/background-jobs.md`); no SMS or CRM call runs inside the action's transaction. Typechecked with Next 15.5 and Zod 4. Other stacks: Astro or a static site posts the same form to `POST /api/leads` on the Hono API with the same checks.

## Verify

- [ ] `[M]` View source on a 3G-throttled load: headline, offer and form are in the HTML.
- [ ] `[M]` A honeypot-filled or 1-second submit returns success and stores nothing.
- [ ] `[S]` Lighthouse mobile: LCP under 2.5 s, CLS under 0.1; the build report shows first-load JS under budget.
- [ ] `[S]` Visit with UTM params, submit a week later: the lead carries the original campaign.
- [ ] `[S]` Double submit: one lead, one `Lead` event, only with marketing consent.
- [ ] `[A]` Variant B is served from its own cached URL with no flicker; leads record the variant.

## Pitfalls

- **UTM values in hidden form fields** → anyone edits the source of a lead → middleware cookie read on the server.
- **Pixel `Lead` event on button click** → counts failures and bots, CRM and ads disagree → fire after the server confirms.
- **Client-side A/B swap** → headline flicker and layout shift → server-side variant path.
- **Chat widget script on load** → hundreds of KB before the offer paints → `wa.me` link or facade.

## Related

`frontend/seo-technical.md` · `frontend/cookie-consent-ui.md` · `quality/performance/third-party-scripts.md` · `security/captcha-bot-defence.md` · `domains/crm/leads-pipeline.md` · `frontend/analytics-tracking-client.md` · `frontend/web-performance.md` · `frontend/forms.md`
