# Zapier and Make webhooks

- **Situation:** "clients want to connect our app to Zapier / Make", "send new orders to a Zap", a Zapier integration (app) for our SaaS, instant triggers versus polling triggers, a Zap that created the same record five times, Make answering "Queue is full", hooks still firing after the client deleted the Zap, a tenant's data reaching someone else's Zap.
- **Skip when:** tenants register their own webhook URLs for their own systems (`backend/reliability/webhooks-outgoing.md` is the general design this file narrows), or the integration is a direct API they call (`backend/auth/api-keys.md`).
- **Decision:** Zapier and Make are API clients of one tenant: they authenticate with that tenant's scoped API key (or OAuth), subscribe instant triggers through REST-hook endpoints that store the platform's target URL encrypted with the tenant and event, receive deliveries through our outgoing-webhook outbox, and are unsubscribed when the platform says the hook is gone; polling triggers return the newest items first with a stable `id`; actions they call are idempotent by a natural or external key because Zap and scenario replays resend the same input. Platform behaviours were checked in Zapier's and Make's docs in late 2026: confirm in the current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A private Zapier or Make integration for a few tenants: API key auth, polling triggers, idempotent actions |
| Standard | Instant triggers by REST hooks, subscription lifecycle, payload scopes, rate handling |
| Advanced | Public Zapier app or Make app listing, OAuth, per-tenant volume limits, usage reporting |

## Rules

### Minimum — always, never cut

- Authenticate every platform call with a tenant API key whose scopes list the events and actions allowed (`backend/auth/api-keys.md`); the tenant comes from the key, never from a field.
- Polling trigger endpoints return at most 50–100 items, newest first, each with a stable unique `id` (Zapier deduplicates new items by it; check Zapier's polling-trigger docs); an "updated item" trigger uses `id = <RecordId>-<Version>` so each change is new once.
- Actions (create order, create contact) accept an external key field (the source system's record id, or an `Idempotency-Key` header when the platform can send one) stored unique per `(TenantId, Source, ExternalKey)`: a replayed Zap run or a Make retry returns the existing record with `200`, never a duplicate (`backend/reliability/idempotency.md`).
- Inputs from platforms are validated like any API input: lengths, numbers, dates, enum values; `400 VALIDATION_FAILED` with `Details` the platform shows to the user.
- Payloads carry only fields the key's scopes allow; no secrets, no other tenant's data, no internal ids beyond what the API exposes.

### Standard — adds

- REST hooks: `POST /hooks` with `{ Event, TargetUrl }` creates an `IntegrationHooks (Id, TenantId, ApiKeyId, Platform, Event, TargetUrlEnc, Status)` row and returns its id; `DELETE /hooks/:Id` removes it. Zapier calls subscribe when a Zap is turned on (with a per-Zap target URL) and unsubscribe when it is turned off or deleted; hooks with no delivery accepted for 30 days are reviewed and cleaned up.
- Target URLs are a credential (anyone with them can inject into the Zap): stored encrypted, never logged, never shown back in full.
- Target URL hosts are restricted to the platforms' webhook hosts from configuration (Zapier's and Make's hook domains), HTTPS only, checked on subscribe and on every send (`security/ssrf.md`); anything else is `400 VALIDATION_FAILED`.
- Delivery uses the outgoing webhook machinery (outbox row in the business transaction, one delivery per hook, retries with backoff), signed as usual even if the platform ignores signatures.
- Gone hooks: when the platform answers that the hook no longer exists (`410 Gone` from Zapier's target URLs, per its REST hook docs), mark the row `Removed` and stop; repeated `404` for a week does the same.
- Make custom webhooks answer `200 Accepted`, `400 Queue is full` (the queue size depends on the client's plan) and `429` when rate-limited (Make's help documents up to 300 incoming requests per 10 seconds): treat `400 Queue is full` and `429` as retryable with backoff and pace deliveries per Make host under that rate. Make's payload limit is not stated on its webhook page: keep payloads small (under 1 MB) by sending ids plus a summary rather than whole documents.
- Deleting or revoking the API key disables its hooks in the same transaction.
- Sample data for the platform editors comes from a "perform list" call returning the tenant's own latest items, or a static sample when the tenant has none; never another tenant's data.

### Advanced — adds

- OAuth 2.0 for a public app (`backend/auth/oauth.md` server side), with scopes mapped to events and actions.
- Per-tenant volume limits for deliveries and action calls (`backend/reliability/quotas-soft-limits.md`), visible in the tenant's settings.
- Usage report per tenant: hooks active, deliveries, failures, actions called.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Zap replayed from Zap history, same input sent again | External key already stored → `200` with the existing record; no duplicate |
| Client turns a Zap off | Unsubscribe deletes the hook row; no more deliveries |
| Client deletes the Zap while our unsubscribe call never came | Target answers `410` → hook `Removed`; deliveries stop |
| Subscribe with `TargetUrl = http://169.254.169.254/` or a non-platform host | `400 VALIDATION_FAILED`; nothing stored |
| Tenant A's key subscribes, tenant B creates an order | B's event never fans out to A's hooks: fan-out filters hooks by the event's `TenantId` |
| Polling trigger for a tenant with 2 million contacts | Returns the newest 100 by an index on `(TenantId, CreatedAt DESC, Id DESC)`; never a full scan or `COUNT(*)` |
| Updated-item trigger for a record edited 3 times between polls | Only the latest version is returned (one `id = Id-Version`); earlier versions are not replayed |
| Make answers `400 Queue is full` | Delivery retried with backoff; after the retry budget it lands in dead letters with the platform's message |
| Payload would be 7 MB (an order with 3,000 lines), over our 1 MB delivery cap | Trimmed to ids and totals plus a link the platform fetches through the API with the key |
| Revoked API key, hooks still active | Revocation disables its hooks in the same transaction; next send is skipped |
| Data at 100×: 5,000 tenants with 3 hooks each, 20 events per second | Fan-out per event is one indexed lookup on `(TenantId, Event) WHERE "Status" = 'Active'`; deliveries are outbox jobs with per-host concurrency, not inline HTTP calls |
| Twice / parallel: a subscribe retried after a timeout, or two subscribes for one target URL at once | Unique `(TenantId, Event, TargetUrlHash)`: the second returns the same hook id |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HookInput = z.object({ Event: z.enum(["Order.Created", "Contact.Created"]), TargetUrl: z.url().max(2048) })

HooksRoutes.post("/hooks", RequireApiKeyScope("hooks:write"), async (C) => {
  const Key = C.get("ApiKey")
  const Body = HookInput.parse(await C.req.json())
  const Url = new URL(Body.TargetUrl)
  if (Url.protocol !== "https:" || !GetSetting("Integrations.AllowedHookHosts").some((H) => Url.hostname === H || Url.hostname.endsWith(`.${H}`))) {
    throw new AppError("VALIDATION_FAILED", 400, { Details: [{ Field: "TargetUrl", Code: "HOST_NOT_ALLOWED" }] })
  }
  if (!Key.Scopes.includes(`events:${Body.Event}`)) throw new AppError("VALIDATION_FAILED", 400, { Details: [{ Field: "Event", Code: "NOT_IN_SCOPE" }] })
  const Id = uuidv7()
  const TargetUrlHash = createHash("sha256").update(Body.TargetUrl).digest("hex")
  const [Row] = await db.insert(IntegrationHooks).values({
    Id, TenantId: Key.TenantId, ApiKeyId: Key.Id, Platform: PlatformFromHost(Url.hostname), Event: Body.Event, TargetUrlHash,
    TargetUrlEnc: await EncryptField(Key.TenantId, "IntegrationHooks.TargetUrlEnc", Id, Body.TargetUrl), Status: "Active",
  }).onConflictDoUpdate({ target: [IntegrationHooks.TenantId, IntegrationHooks.Event, IntegrationHooks.TargetUrlHash], set: { Status: "Active", ApiKeyId: Key.Id } })
    .returning({ Id: IntegrationHooks.Id })
  return C.json({ id: Row.Id }, 201)
})

HooksRoutes.delete("/hooks/:Id", RequireApiKeyScope("hooks:write"), async (C) => {
  const Key = C.get("ApiKey")
  const HookId = z.uuid().safeParse(C.req.param("Id"))
  if (!HookId.success) throw new AppError("HOOK_NOT_FOUND", 404)
  const [Row] = await db.update(IntegrationHooks).set({ Status: "Removed" })
    .where(and(eq(IntegrationHooks.Id, HookId.data), eq(IntegrationHooks.TenantId, Key.TenantId))).returning({ Id: IntegrationHooks.Id })
  if (!Row) throw new AppError("HOOK_NOT_FOUND", 404)
  return C.body(null, 204)
})
```

`AllowedHookHosts` is configuration with the platforms' webhook domains; the send path re-checks the decrypted URL with `SafeFetch`. The unique index is `(TenantId, Event, TargetUrlHash)`, so a repeated subscribe returns the same row. The delivery worker treats `410` from the target as `Status = 'Removed'` with a conditional update. The response field `id` is lowercase because the platforms read it by that name.

## Verify

- [ ] `[M]` The same action call sent twice with one external key creates one record.
- [ ] `[M]` A hook subscribed by tenant A never receives tenant B's events.
- [ ] `[S]` A subscribe with a non-platform host or `http://` returns 400.
- [ ] `[S]` A `410` from a target URL stops deliveries to that hook.
- [ ] `[A]` Revoking an OAuth grant disables every hook it created.

## Pitfalls

- **Creating records from Zapier actions without a key** → Zap replays and Make retries duplicate orders → external key unique per source.
- **Accepting any target URL** → SSRF and data exfiltration through "hooks" → platform host allow-list plus `SafeFetch`.
- **Keeping hooks after the key is revoked** → data keeps flowing to a client who left → disable with the key.

## Related

`backend/reliability/webhooks-outgoing.md` · `backend/auth/api-keys.md` · `backend/reliability/idempotency.md` · `security/ssrf.md` · `architecture/events-side-effects.md` · `backend/reliability/quotas-soft-limits.md`
