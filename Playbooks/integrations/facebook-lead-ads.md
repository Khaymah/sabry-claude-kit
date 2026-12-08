# Facebook and Instagram Lead Ads

- **Situation:** "the leads from the Facebook form should appear in our CRM", "لما حد يملا الفورم على فيسبوك يوصل للسيلز فورا", Meta Lead Ads (Instant Forms) on Facebook or Instagram, leads missing after a few days, a client's page connected through "Connect with Facebook", the same lead twice, sales calling a lead an hour late.
- **Skip when:** the client downloads the CSV from Meta and imports it (use `backend/files/idempotent-imports.md`), or a CRM the client already pays for (HubSpot, Zoho) receives the leads natively. Pipeline, stages and round-robin after the lead exists: `domains/crm/leads-pipeline.md`.
- **Decision:** the `leadgen` webhook is only a signal carrying ids: we verify `X-Hub-Signature-256` with the app secret over the raw body, record each `(ConnectionId, leadgen_id)` once, and a job fetches the lead from the Graph API with the page's token, maps `field_data` through a per-form mapping and creates the lead idempotently; a polling job over `/<FORM_ID>/leads` since a watermark catches what webhooks missed. Field names and codes are defaults when the project has none; signature verification, the tenant taken from the connected page and idempotent creation are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One client page: webhook, signature, fetch by id, unique lead per `leadgen_id` |
| Standard | Several tenants' pages: per-page connections, per-form field mapping, backfill poller, phone normalisation, `NeedsAttention` on token loss |
| Advanced | Agencies and many pages: lead routing rules per form, speed-to-lead alerts, conversion feedback to Meta (`integrations/meta-conversions-api.md`) |

## Rules

### Minimum — always, never cut

- Verify the subscription `GET` by comparing `hub.verify_token` with our stored token in constant time and echoing `hub.challenge`; any mismatch is `403` with no body.
- Every `POST` is verified before parsing: `X-Hub-Signature-256` is `sha256=` + hex HMAC-SHA256 of the raw body with the **app secret** (one per Meta app, from `SystemSettings` secrets), compared with `timingSafeEqual` after a length check; failure is `401` (`security/incoming-webhook-verification.md`).
- The webhook body contains ids only (`leadgen_id`, `page_id`, `form_id`, `ad_id`, `created_time`); the lead's answers come from `GET /<LEAD_ID>` with the page's token. Never build a lead from the webhook body.
- The tenant comes from the page: the job looks up `Connections` with `Provider = 'MetaLeads'` and `ExternalAccountId = page_id` (`integrations/per-tenant-connections-credentials.md`); an unknown page is recorded as an anomaly and ignored, never assigned to a default tenant.
- Meta batches up to 1,000 changes in one delivery (and does not guarantee batching): split `entry[].changes[]` and record each lead separately; answer `200` after recording, within a second.
- `Leads` is unique on `(TenantId, Source, ExternalId)` with `Source = 'MetaLeadAds'` and `ExternalId = leadgen_id`; the create job inserts with `ON CONFLICT DO NOTHING`.
- Lead answers are personal data: store the raw `field_data` in a column with the lead's retention, never in logs (`security/log-scrubbing-pii.md`).

### Standard — adds

- One `Connections` row per page with a long-lived Page token in `SecretsEnc`; connecting subscribes the app to the page (`POST /<PAGE_ID>/subscribed_apps` with `subscribed_fields=leadgen`), and the connection test checks it can read one lead. Permissions the app needs (`leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement`, `ads_management`) are listed in Meta's current docs; confirm them before app review.
- Leads Access Manager on the client's Business account can block our app even with a valid token: a permission error on fetch sets the connection to `NeedsAttention` with a message telling the client to grant the app lead access.
- `FormFieldMappings (TenantId, ConnectionId, FormId, FieldKey, TargetField)`: standard keys (`full_name`, `email`, `phone_number`, `city`) map by default; custom question keys are mapped by the tenant; an unmapped key stays in the raw answers and is shown on the lead, never dropped.
- Phones through `NormalizePhone` (Egyptian numbers typed as `010…`, `+2010…` or with Arabic-Indic digits); an invalid phone keeps the raw text and flags the lead `PhoneInvalid` instead of rejecting it. Names and emails feed the duplicate check of `domains/crm/contacts-dedup.md`.
- Backfill poller every 15 minutes per active form: `GET /<FORM_ID>/leads` filtered on `time_created` `GREATER_THAN` the watermark minus 30 minutes of overlap, cursor-paged; it creates through the same idempotent insert, so webhook and poller never double a lead. Meta retries a failed delivery with decreasing frequency and drops it after 36 hours (Meta's webhooks docs), so the poller is the only recovery after a longer outage.
- `created_time` is stored as UTC; reports show it in the tenant zone (`backend/data/time-zones.md`).

### Advanced — adds

- Routing rules per form or campaign (`ad_id`, `form_id`) to teams; a lead not contacted within the tenant's target minutes alerts the team lead.
- Lead quality feedback (qualified, converted) sent back as CRM events through `integrations/meta-conversions-api.md`.
- Fetch rate per page is held under Meta's lead-reading limit (calculated from the page's recent lead volume) with the throttle of `integrations/provider-quotas.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Forged `POST` with a made-up lead, or a valid body with one byte changed | `401`; nothing recorded beyond a security event |
| Delivery for a `page_id` no tenant has connected (app installed on a page then disconnected) | `200`; page id logged as unconnected, nothing recorded, no Graph call, no lead |
| Agency case: the same page connected by tenant A and tenant B | One recorded event per connection (`ProcessedWebhooks` unique on `(Provider, ConnectionId, EventId)`); each tenant gets its own lead |
| Page token revoked (admin removed, password changed) while leads arrive | Fetch fails with an auth error → connection `NeedsAttention`, recorded rows stay `Received`; after reconnect the poller and pending events create the leads |
| Lead deleted by the advertiser before our fetch | Graph answers not found → event marked `Gone`, no lead, no retry loop |
| Phone `٠١٠١٢٣٤٥٦٧٨` with Arabic-Indic digits | Normalised to `+201012345678`; a phone that fails parsing is kept raw with `PhoneInvalid` |
| Form changed: a question renamed, so a new key appears | Unmapped key stored in raw answers and shown; the tenant maps it; old leads keep their mapping |
| Data at 100×: a campaign brings 20,000 leads in an hour, batches of 1,000 changes | Handler does one multi-row insert into `ProcessedWebhooks` per delivery and one `Boss.insert` of the new rows' ids; fetch jobs run at the page's allowed rate; lookups by unique `(TenantId, Source, ExternalId)` |
| Twice / parallel: webhook and poller find the same lead at the same moment, or Meta redelivers | Unique `(TenantId, Source, ExternalId)`: one lead; the second insert does nothing and assignment runs once |

## Example — Standard, Bun + Hono + Drizzle

```ts
MetaRoutes.post("/webhooks/meta/leads", bodyLimit({ maxSize: 2 * 1024 * 1024 }), async (C) => {
  const Raw = Buffer.from(await C.req.arrayBuffer())
  const Header = C.req.header("X-Hub-Signature-256") ?? ""
  const Given = Buffer.from(Header.replace(/^sha256=/, ""), "hex")
  const Expected = createHmac("sha256", GetSecret("Meta.AppSecret")).update(Raw).digest()
  if (!Header.startsWith("sha256=") || Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) {
    await LogSecurityEvent(C, "Webhook.SignatureInvalid", { Provider: "MetaLeads" })
    throw new AppError("WEBHOOK_SIGNATURE_INVALID", 401)
  }
  let Json: unknown = null
  try { Json = JSON.parse(Raw.toString("utf8")) } catch {}
  const Body = MetaLeadDelivery.safeParse(Json)
  if (!Body.success) return C.body(null, 200)
  const Changes = Body.data.entry.flatMap((E) => E.changes.filter((Ch) => Ch.field === "leadgen").map((Ch) => Ch.value))
  const PageIds = [...new Set(Changes.map((V) => V.page_id))]
  if (PageIds.length === 0) return C.body(null, 200)
  const Conns = await db.select({ Id: Connections.Id, TenantId: Connections.TenantId, PageId: Connections.ExternalAccountId }).from(Connections)
    .where(and(eq(Connections.Provider, "MetaLeads"), inArray(Connections.ExternalAccountId, PageIds), ne(Connections.Status, "Disconnected")))
  const Unknown = PageIds.filter((P) => !Conns.some((Cn) => Cn.PageId === P))
  if (Unknown.length > 0) Logger.warn({ Provider: "MetaLeads", UnknownPages: Unknown }, "webhook for unconnected page")
  const Rows = Changes.flatMap((V) => Conns.filter((Cn) => Cn.PageId === V.page_id)
    .map((Cn) => ({ Provider: "MetaLeads", ConnectionId: Cn.Id, TenantId: Cn.TenantId, EventId: V.leadgen_id, Status: "Received" })))
  if (Rows.length === 0) return C.body(null, 200)
  const New = await db.insert(ProcessedWebhooks).values(Rows).onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (New.length > 0) await Boss.insert("Leads.FetchMeta", New.map((R) => ({ data: { WebhookId: R.Id } })))
  return C.body(null, 200)
})
```

`MetaLeadDelivery` is a Zod schema with `leadgen_id`, `page_id`, `form_id` as digit strings up to 32 characters and at most 1,000 changes. Only newly inserted rows are enqueued (pg-boss v12 `insert(name, jobs)`); a crash between insert and enqueue is caught by the sweeper of `security/incoming-webhook-verification.md`, which re-enqueues rows still `Received` after a minute. `Leads.FetchMeta` runs per row: load the connection with the row's tenant, `GET /<LEAD_ID>?fields=id,created_time,ad_id,form_id,field_data` with the page token through `OutboundFetch`, map, insert the lead with `ON CONFLICT DO NOTHING`, then mark the row `Processed`. Deliveries for a `page_id` with no connection insert nothing; only the page id is logged. The Graph API version is a setting, upgraded deliberately before Meta retires the old one.

Other stacks: the official Facebook Business SDKs (Node, PHP, Python) fetch leads; the verification and idempotent insert stay ours.

## Verify

- [ ] `[M]` A delivery with a wrong signature returns 401 and creates nothing.
- [ ] `[M]` The same delivery sent three times creates one lead.
- [ ] `[S]` A lead created while the webhook route is down appears through the poller within 15 minutes.
- [ ] `[S]` Revoking the page token turns the connection `NeedsAttention` and notifies the tenant once.
- [ ] `[A]` A lead not contacted within the target minutes raises one alert.

## Pitfalls

- **Creating the lead from the webhook payload** → empty leads (the payload has no answers) → fetch by `leadgen_id`.
- **Signing check with a per-tenant secret** → every check fails; Meta signs with the app secret → app secret, tenant from `page_id`.
- **Relying on webhooks alone** → leads lost after a 36-hour outage or token loss → watermark poller.
- **Hard-coding the Graph API version in many places** → a forced upgrade breaks everything at once → one setting in the adapter.

## Related

`domains/crm/leads-pipeline.md` · `domains/crm/contacts-dedup.md` · `domains/egypt/phone-numbers.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `backend/reliability/outbound-calls.md`
