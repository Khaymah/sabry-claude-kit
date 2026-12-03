# WhatsApp templates lifecycle and Flows

- **Situation:** creating and submitting WhatsApp message templates from our app, "the template was rejected", "the template got paused", Meta changed the category to marketing, Arabic and English versions, error `132000` or `132012` on send, buttons with replies, WhatsApp Flows (a form inside WhatsApp: book an appointment, fill an address), the Flows endpoint and its encryption.
- **Skip when:** the account sends a handful of fixed templates created by hand in WhatsApp Manager and no Flows; then the basics in `domains/messaging/whatsapp.md` are enough. Opt-in, the 24-hour window, inbound webhooks and media: `domains/messaging/whatsapp.md`.
- **Decision:** templates live in our `WhatsAppTemplates(Name, Language, Status, Category)` table (plus tenant, WABA, Meta id and a parameter schema), are submitted through the Graph API, and change state only from Meta's template webhooks; a send uses only an `APPROVED` row whose category matches the message's stream, with parameters cleaned and counted against the schema, and a wording change ships as a new name (`order_shipped_v2`) instead of an edit. A Flow endpoint decrypts each request (RSA-OAEP SHA-256 for the AES key, AES-128-GCM for the body), binds it to a stored single-use `flow_token`, validates the data like any form, and answers encrypted within seconds. Names, limits and codes are defaults when the project has none; Meta's current rules and the owner's provider (Cloud API or a BSP) win. Webhook signatures, token binding and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Several templates managed from our admin, synced statuses |
| Standard | Per-tenant templates, two languages, quick-reply buttons, category and quality tracking |
| Advanced | WhatsApp Flows with an endpoint, many tenants with their own WABA |

## Rules

### Minimum — always, never cut

- Template rows are keyed `(TenantId, WabaId, Name, Language)` (unique); names are lowercase letters, digits and underscores. `ar` and `en` are separate rows, each approved on its own.
- Status changes only from the signed `message_template_status_update` webhook (`APPROVED`, `REJECTED`, `PAUSED`, `DISABLED`, …) or from a sync job reading the Graph API; the admin UI never sets `APPROVED`.
- A send checks at send time: row `APPROVED`, category allowed for the stream (`domains/messaging/transactional-vs-marketing.md`), parameter count equal to the schema. A failed check is a permanent failure with an alert, never a retry loop.
- Parameters are cleaned before sending: newlines and tabs replaced by ` - `, runs of spaces collapsed, length capped (default 100 per parameter, body at most 1,024 characters after filling); Meta rejects newlines, tabs and more than 4 spaces in a row in a body parameter (the exact error code varies by API version: `132018` "issue with the parameters" or a `100` invalid-parameter error).
- Never edit the wording of an approved template that is in use: create `<name>_v2`, wait for approval, switch the catalog, then retire the old one. Meta's template-management page (checked 2026-12) allows an approved template to be edited at most once per 24 hours and 10 times per 30 days, and an approved template's category cannot be edited; a deleted name is blocked for about 30 days. Confirm on Meta's current page.
- Quick-reply button payloads carry our signed reference (`Confirm:<BookingId>:<Hmac>`), verified when the reply arrives; the text the customer sees is never parsed as a command.

### Standard — adds

- Category from Meta (`MARKETING`, `UTILITY`, `AUTHENTICATION`) is stored from the webhook, including `template_category_update`; a re-categorised template is re-checked against the stream at the next send.
- Quality and pausing: Meta's template-pausing page (checked 2026-12) pauses a low-quality template (API `quality_score` `RED`) for 3 hours the first time, 6 hours the second, and disables it the third; confirm on Meta's current page; on `PAUSED` stop its sends (queued transactional ones fall back to SMS once), on `DISABLED` alert and ship a new version.
- Send errors map to actions: `132000` / `132012` parameter mismatch → permanent, alert; `132001` template or language missing → permanent, alert; `132015` paused and `132016` disabled → mark the row, fall back; `131047` outside the 24-hour window → template only; `131049` "not delivered to maintain healthy ecosystem engagement" (marketing held back) → no resend to that user for 24 h; `131050` user stopped marketing → withdraw `Marketing.WhatsApp` (`domains/messaging/consent-quiet-hours.md`); `130429` throughput → slow down (`domains/messaging/broadcast-throttling.md`).
- Authentication templates have Meta-fixed text and a copy-code or one-tap button; only the code is ours (`domains/messaging/otp-channel-fallback.md`).
- Rejection reasons are stored and shown to the tenant admin; a resubmission is a new submission with a new sample.

### Advanced — adds

- Flows: a `flow_token` of 128 random bits per send, stored hashed in `WhatsAppFlowSessions(TenantId, ContactId, FlowId, Purpose, TokenHash, ExpiresAt, CompletedAt)`; the endpoint and the completion message (`interactive.nfm_reply` with `response_json`) are accepted only for a live, unused token, and the contact and tenant come from the session row, never from the form data.
- The endpoint verifies `X-Hub-Signature-256` (`sha256=` + HMAC-SHA256 of the raw body with the app secret) and returns HTTP `432` on mismatch, decrypts, answers `ping` with `{ data: { status: "active" } }`, returns `421` when decryption fails (the client refetches our public key and retries) and `427` for an expired or used token (codes from Meta's Flows endpoint error-code page, checked 2026-12); the private key lives in secrets and rotation uploads the new public key first.
- Flow data is validated per screen with a strict schema (`backend/api/request-validation.md`); free-text fields are capped and stored as untrusted text.
- Completion is applied once: `UPDATE "WhatsAppFlowSessions" SET "CompletedAt" = now() WHERE "TokenHash" = $h AND "CompletedAt" IS NULL RETURNING`, then the business effect through the outbox.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer address with a line break used as a parameter | Sent as "Street 5 - Floor 2"; never a parameter-format rejection |
| Admin edits the approved `order_shipped` wording | Saved as `order_shipped_v2` pending approval; sends keep using the approved v1 until v2 is `APPROVED` |
| Template paused for low quality during a campaign | Webhook marks it `PAUSED`; marketing sends stop; queued transactional sends fall back to SMS once; alert |
| Meta re-categorises a utility template to marketing | Category updated; next send needs marketing consent and the marketing stream, or the message is skipped with a config alert |
| Send to a user who stopped marketing messages (`131050`) | Permanent failure; `Marketing.WhatsApp` withdrawal written; utility messages still allowed |
| Approved `en` exists, `ar` was rejected | Arabic users get no WhatsApp for that kind; the next channel is used; an alert shows the rejection reason |
| Flow request encrypted with our previous public key | Decryption fails → HTTP `421`; the client refetches the key and retries |
| Flow request with an expired or already completed token | HTTP `427`; nothing stored |
| Completion message replayed by Meta | `CompletedAt IS NULL` guard: one booking; the replay returns `200` and does nothing |
| Flow request with a forged or missing `X-Hub-Signature-256` | HTTP `432`; nothing decrypted or stored |
| Flow data contains another customer's `ContactId` or another tenant's branch id | Ignored: contact and tenant come from the session row; a branch id not in that tenant fails validation (`404` semantics, nothing created) |
| Data at 100×: 300 tenants with their own WABA, 20,000 Flow requests an hour | Template sync per WABA on a schedule plus webhooks; the endpoint is stateless apart from one lookup on the unique `TokenHash` index; RSA decrypt is about a millisecond per request |
| Twice / parallel: two admins submit the same template name and language | Unique `(TenantId, WabaId, Name, Language)`: the second gets `409 TEMPLATE_EXISTS`; one Graph API submission |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TFlowBody = { encrypted_flow_data: string; encrypted_aes_key: string; initial_vector: string }

export const CleanParam = (Value: string, Max = 100) =>
  Value.replace(/[\r\n\t]+/g, " - ").replace(/ {2,}/g, " ").trim().slice(0, Max)

export function DecryptFlowRequest(Body: TFlowBody, PrivateKeyPem: string) {
  const AesKey = privateDecrypt({ key: PrivateKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(Body.encrypted_aes_key, "base64"))
  const Data = Buffer.from(Body.encrypted_flow_data, "base64")
  const Iv = Buffer.from(Body.initial_vector, "base64")
  if (AesKey.length !== 16 || Iv.length !== 16 || Data.length <= 16) throw new Error("FLOW_DECRYPT_FAILED")
  const Decipher = createDecipheriv("aes-128-gcm", AesKey, Iv, { authTagLength: 16 })
  Decipher.setAuthTag(Data.subarray(-16))
  const Plain = Buffer.concat([Decipher.update(Data.subarray(0, -16)), Decipher.final()]).toString("utf8")
  return { Payload: JSON.parse(Plain) as { action: string; flow_token?: string; screen?: string; data?: unknown }, AesKey, Iv }
}

export function EncryptFlowResponse(Response: object, AesKey: Buffer, Iv: Buffer) {
  const Flipped = Buffer.from(Iv.map((B) => ~B & 0xff))
  const Cipher = createCipheriv("aes-128-gcm", AesKey, Flipped)
  return Buffer.concat([Cipher.update(JSON.stringify(Response), "utf8"), Cipher.final(), Cipher.getAuthTag()]).toString("base64")
}

App.post("/webhooks/whatsapp/flows", async (C) => {
  const Raw = await C.req.text()
  if (Raw.length > 64_000) return C.text("Too large", 413)
  if (!VerifyMetaSignature(Raw, C.req.header("x-hub-signature-256"))) return new Response("Invalid signature", { status: 432 })
  let Request: ReturnType<typeof DecryptFlowRequest>
  try { Request = DecryptFlowRequest(JSON.parse(Raw) as TFlowBody, GetSetting<string>("WhatsApp.FlowPrivateKey")) } catch { return C.text("Decrypt failed", 421) }
  const { Payload, AesKey, Iv } = Request
  const Reply = (Body: object) => C.text(EncryptFlowResponse(Body, AesKey, Iv))
  if (Payload.action === "ping") return Reply({ data: { status: "active" } })
  const Hash = createHash("sha256").update(Payload.flow_token ?? "").digest("hex")
  const [Session] = await Db.select({ TenantId: WhatsAppFlowSessions.TenantId, ContactId: WhatsAppFlowSessions.ContactId, Purpose: WhatsAppFlowSessions.Purpose })
    .from(WhatsAppFlowSessions)
    .where(and(eq(WhatsAppFlowSessions.TokenHash, Hash), isNull(WhatsAppFlowSessions.CompletedAt), gt(WhatsAppFlowSessions.ExpiresAt, new Date())))
  if (!Session) return new Response("Flow token invalid", { status: 427 })
  const Next = await FlowScreens[Session.Purpose].Handle(Session, Payload.screen ?? "", Payload.data)
  return Reply(Next)
})
```

`FlowScreens[Purpose].Handle` validates the screen's data with a strict Zod schema, reads only the session's tenant, and returns the next screen or an error message for the same screen; it writes nothing final (the completion message does). Hono's typed `C.text` has no `427` or `432`, hence the plain `Response`. `VerifyMetaSignature` is the `X-Hub-Signature-256` check of `domains/messaging/whatsapp.md`. The decrypt and encrypt pair was round-tripped in Bun 1.4 with a fresh RSA-2048 key (ping in, `{"data":{"status":"active"}}` out with the flipped IV; a corrupted tag throws, which the route turns into `421`).

## Verify

- [ ] `[M]` A template whose row is `PENDING` or `REJECTED` is never passed to the send API.
- [ ] `[M]` A parameter containing `\n` and five spaces is sent cleaned.
- [ ] `[S]` A `template_category_update` webhook to `MARKETING` makes the next send pass the consent gate.
- [ ] `[S]` A `131050` failure writes a `Marketing.WhatsApp` withdrawal.
- [ ] `[A]` A Flow request with a bad signature gets `432`, a bad ciphertext `421`, an expired token `427`, a ping the encrypted active status.
- [ ] `[A]` Replaying a Flow completion creates one booking.

## Pitfalls

- **Editing approved templates in place** → in-flight sends hit the pending version or the edit limit → new versioned name.
- **Passing raw customer text as parameters** → `132018` failures on every address with a line break → clean parameters.
- **Trusting ids inside Flow data** → a crafted form books for another customer → session row decides identity.
- **Retrying parameter-mismatch errors** → thousands of failed sends after one template edit → permanent failure and alert.

## Related

`domains/messaging/whatsapp.md` · `domains/messaging/transactional-vs-marketing.md` · `domains/messaging/consent-quiet-hours.md` · `domains/messaging/otp-channel-fallback.md` · `domains/messaging/broadcast-throttling.md` · `security/incoming-webhook-verification.md` · `backend/api/request-validation.md`
