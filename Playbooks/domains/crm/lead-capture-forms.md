# Lead capture forms

- **Situation:** "حط فورم على الموقع والليد تنزل عند السيلز", a contact-us or "request a call" form on the website or a landing page, an embeddable form snippet for a client's site, UTM and campaign tracking on leads, "the form is full of spam", "the same person submitted three times", a lead whose name shows a script in the CRM.
- **Skip when:** the form lives on Facebook or Instagram (`integrations/facebook-lead-ads.md`), or the client's site posts to a CRM they already pay for. Admin-built general surveys: `domains/content/surveys-forms.md`.
- **Decision:** a public form posts to an unauthenticated endpoint keyed by a random `FormKey`; the tenant, pipeline and team come from the `LeadForms` row, never from the body; the server verifies Turnstile and a honeypot, rate-limits per IP and per form, validates against the form's own field list, stores the submission once per `ClientSubmissionId` and answers `202` with the same body for accepted, duplicate and silently dropped spam; a job then normalises the phone, links or creates the contact and creates or touches the lead. Names, limits and codes are defaults when the project has none; the owner's rules and existing code win. Tenant from the form row, server-side validation, rate limits and escaping on display are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One form on the company's own site, a handful of leads a day |
| Standard | Several forms and landing pages, UTM attribution, consent checkbox, dedupe against existing contacts, ads traffic |
| Advanced | Forms embedded on clients' own domains, thousands of submissions a day, per-form routing and A/B landing pages |

## Rules

### Minimum — always, never cut

- `LeadForms(TenantId, Id, FormKey, PipelineId, TeamId, Fields jsonb, AllowedOrigins text[], MaxPerMinute, IsActive)`; `FormKey` is 22+ random URL-safe characters, unique globally. An unknown or inactive key → `404 FORM_NOT_FOUND`.
- The body may carry only the form's declared field keys plus `ClientSubmissionId`, `CaptchaToken`, the honeypot and UTM keys; `OwnerId`, `TeamId`, `TenantId`, `Status` or any other key is dropped, never applied (`security/mass-assignment.md`).
- Each field is validated at the edge: text at most 200 characters (message 2,000), email by a simple pattern and 254 characters, at most 30 fields; failure → `400 VALIDATION_FAILED` with `Details` for every field.
- The phone goes through `NormalizePhone` (`domains/egypt/phone-numbers.md`); a person is filling the form, so an invalid phone is `400 VALIDATION_FAILED` on `Phone`, not a stored raw value.
- Submitted values are stored and shown as plain text: the CRM renders them escaped, the lead list never uses `innerHTML`, and exports neutralise leading `= + - @` (`security/csv-formula-injection.md`).
- Every submission is a `FormSubmissions` row before any processing, so a crash in the lead job loses nothing.

### Standard — adds

- Turnstile is verified on the server with hostname and action checked (`security/captcha-bot-defence.md`); a filled honeypot or a submit faster than 2 s after render is accepted with `202` and marked `Spam`, so bots learn nothing.
- Limits: 5 submissions per IP per 10 minutes and a per-form ceiling per minute from `SystemSettings` → `429 RATE_LIMITED` with `Retry-After` (`backend/reliability/rate-limit.md`).
- Unique `(TenantId, FormId, ClientSubmissionId)`: a double click or a retried request returns the same `202`.
- The lead job links to an existing contact by phone or email (`domains/crm/contacts-dedup.md`), locks that contact row (`FOR UPDATE`) and only then looks for its open lead, so two submissions processed at once cannot both create one; if that contact has an open lead in the form's pipeline, it adds a "form re-submitted" activity and notifies the owner instead of creating a second lead (default; the owner may choose a new lead per submission).
- UTM fields (`utm_source`, `utm_medium`, `utm_campaign`, `utm_content`, `utm_term`), `gclid`/`fbclid` and the landing URL are stored on the submission and copied to the lead's `Source*` columns, each trimmed to 200 characters.
- A consent checkbox, unticked by default, writes a consent event with the form's text version (`domains/crm/consent-unsubscribes.md`); no tick means no marketing, the lead is still created.
- CORS for the endpoint allows the form's `AllowedOrigins` without credentials; no cookie is read, so the endpoint carries no session (`security/headers-cors-csrf.md`).
- New leads go to assignment at once (`domains/crm/lead-assignment.md`); the response-time clock starts at the submission time.

### Advanced — adds

- Embeds on clients' domains use a script that posts to our API; `AllowedOrigins` blocks other sites' browsers, while non-browser bots are held by the captcha and limits, since `Origin` can be forged outside a browser.
- Per-form routing rules (product, governorate field) choose the team before round-robin.
- Daily spam ratio per form; above a threshold the form requires the captcha on every submit and the owner is alerted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Name field `<img src=x onerror=alert(1)>` | Stored as typed; the lead screen shows the literal text; no script runs in the CRM or in the notification email |
| Body adds `"OwnerId": "<a rep>"` or `"TenantId": "<another tenant>"` | Keys dropped; tenant, pipeline and team come from the `LeadForms` row |
| Honeypot filled, or submitted 400 ms after render | `202` with the normal body; row stored as `Spam`, no lead, no notification |
| A bot posts 1,000 submissions a minute from rotating IPs | Captcha fails → `400 CAPTCHA_FAILED`; the per-form ceiling → `429`; the owner gets one alert, not a thousand leads |
| Phone `٠١٠ ١٢٣ ٤٥٦٧٨` | Normalised to `+201012345678`; `0123` → `400 VALIDATION_FAILED` with `Details` on `Phone` |
| The same person submits again 10 minutes later, or twice at once with different `ClientSubmissionId`s | One lead (the job locks the contact row before checking for an open lead); an activity "form re-submitted" on it and the owner notified |
| A key of a form that was deactivated | `404 FORM_NOT_FOUND`; nothing stored |
| A 3 MB body or 500 fields | `413` above the body limit (16 KB); 31 fields → `400 VALIDATION_FAILED` |
| Old leads created before UTM capture | Source columns null and shown as "unknown"; reports never count them as "direct" |
| Data at 100×: an ad campaign sends 50 submissions/s | The request does one insert plus one `Enqueue` and answers; lead creation runs in jobs; lookups use unique `(TenantId, PhoneE164)` and `(TenantId, FormId, ClientSubmissionId)` |
| Twice / parallel: the browser retries after a timeout with the same `ClientSubmissionId` | The second insert hits the unique key; same `202`, one lead |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Reserved = z.object({
  ClientSubmissionId: z.string().uuid(),
  CaptchaToken: z.string().min(1).max(2048),
  Website: z.string().max(200).optional(),
  RenderedAt: z.coerce.number().int().positive(),
  Utm: z.record(z.string().regex(/^(utm_(source|medium|campaign|content|term)|gclid|fbclid)$/), z.string().max(200)).default({}),
})

PublicForms.post("/public/forms/:FormKey/submissions", bodyLimit({ maxSize: 16 * 1024 }), async (C) => {
  const FormKey = C.req.param("FormKey")
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(FormKey)) throw new AppError("FORM_NOT_FOUND", 404)
  const [Form] = await db.select().from(LeadForms).where(and(eq(LeadForms.FormKey, FormKey), eq(LeadForms.IsActive, true)))
  if (!Form) throw new AppError("FORM_NOT_FOUND", 404)
  await RateLimit(`form-ip:${C.get("ClientIp")}`, 5, 600)
  await RateLimit(`form:${Form.Id}`, Form.MaxPerMinute, 60)
  const Raw = await C.req.json()
  const Meta = Reserved.parse(Raw)
  const Answers = BuildFormSchema(Form.Fields).parse(Raw)
  const IsSpam = Boolean(Meta.Website) || Date.now() - Meta.RenderedAt < 2_000
  if (!IsSpam) await VerifyCaptcha(Meta.CaptchaToken, "lead-form", C.get("ClientIp"), Form.AllowedOrigins.map((O) => new URL(O).hostname))
  await db.transaction(async (Tx) => {
    const [Row] = await Tx.insert(FormSubmissions).values({
      TenantId: Form.TenantId, FormId: Form.Id, ClientSubmissionId: Meta.ClientSubmissionId,
      Answers, Utm: Meta.Utm, Status: IsSpam ? "Spam" : "Received",
    }).onConflictDoNothing({ target: [FormSubmissions.TenantId, FormSubmissions.FormId, FormSubmissions.ClientSubmissionId] }).returning({ Id: FormSubmissions.Id })
    if (Row && !IsSpam) await Enqueue(Tx, Form.TenantId, "Leads.FromForm", { SubmissionId: Row.Id })
  })
  return C.json({ Success: true }, 202)
})
```

`BuildFormSchema` turns the stored field list into a strict Zod object (unknown keys stripped, `Phone` refined by `NormalizePhone`, lengths as above) and throws `VALIDATION_FAILED` with every field's error. `VerifyCaptcha` throws `400 CAPTCHA_FAILED`; `RateLimit` throws `429 RATE_LIMITED`. The `Leads.FromForm` handler loads the submission with its tenant, links the contact through the unique keys and creates the lead with `ON CONFLICT` on `(TenantId, Source, ExternalId)` where `ExternalId` is the submission id.

## Verify

- [ ] `[M]` A body with `OwnerId` or another `TenantId` creates a lead in the form's tenant with the assigned owner, not the sent one.
- [ ] `[M]` A name with `<script>` renders as text in the lead screen and the email.
- [ ] `[S]` Posting the same `ClientSubmissionId` 5 times creates one submission and one lead.
- [ ] `[S]` A filled honeypot returns the same `202` and creates no lead.
- [ ] `[A]` A form embedded on a domain outside `AllowedOrigins` fails in the browser on CORS.

## Pitfalls

- **Tenant or pipeline id in a hidden input** → anyone can drop leads into any tenant → resolve from `FormKey`.
- **Creating the lead inside the request with provider and dedupe calls** → slow form and lost leads on errors → store the submission, process in a job.
- **Telling bots they were caught (`400 SPAM`)** → they adapt → the same `202`.
- **Rendering answers with `innerHTML` in the CRM** → stored XSS against every rep → plain text.

## Related

`domains/crm/lead-assignment.md` · `domains/crm/contacts-dedup.md` · `security/captcha-bot-defence.md` · `backend/reliability/rate-limit.md` · `security/xss-user-content.md` · `integrations/facebook-lead-ads.md`
