# AI vendors and tenant data

- **Situation:** "is it OK to send our clients' data to Claude", a client's security questionnaire about the AI provider, "where is the AI processed", "do they train on our data", DPA and sub-processor lists, a bank or government client that requires data to stay in a region, Bedrock or Vertex instead of the direct API, a tenant who wants AI off.
- **Skip when:** the AI only sees public or synthetic data. Redacting identifiers before the call: `ai/pii-redaction.md`; the law's features and dated legal values: `security/privacy-law-egypt.md`; regional cells: `architecture/data-residency-multi-region.md`.
- **Decision:** every AI feature sends data only under an approved, dated `AiVendorDecisions` row per `(Feature, Provider, Endpoint)` stating the data classes allowed, the provider's retention and training terms as confirmed, the region, the residency cells it may serve and who approved it; the `LlmClient` adapter checks that row, the tenant's AI settings and the data classes of the request before every call, so an unapproved feature, cell or class falls back to redacted text or no call. Table and class names are defaults when the project has none; the owner's and their lawyer's decisions win; "no approved row, no tenant data" and tenant opt-out are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any AI feature touching tenant data: decision row per feature, adapter check, tenant opt-out, provider account hygiene |
| Standard | Paying B2B tenants: data classes per call, sub-processor list per cell, provider-side objects tracked and deleted, review dates |
| Advanced | Regulated clients: separate provider accounts per cell, zero-retention terms with only eligible features used, DPIA per feature |

## Rules

### Minimum — always, never cut

- `AiVendorDecisions(Feature, Provider, Endpoint, DataClasses, Region, Cells, RetentionTerms, TrainingTerms, DpaRef, ApprovedBy, ApprovedAt, ReviewBy, Version)`: one row per feature and route; `Endpoint` names the actual processor (Anthropic API, Amazon Bedrock, Google Vertex AI, Microsoft Foundry are different contracts and terms).
- Provider terms (retention days, training use, zero-retention availability, regions) are recorded as confirmed from the current contract and docs on a date, never as facts in code; legal readings of a transfer are the lawyer's, as dated `LegalRules` rows (`security/privacy-law-egypt.md`).
- The adapter refuses a call with `AI_VENDOR_NOT_APPROVED` (500, alert) when the feature has no active row for its route; CI enumerates features and fails when one lacks a row.
- Data classes per request (`Public`, `Business`, `Contact`, `IdDocument`, `Health`, `Financial`, `Children`) are declared by the feature; a class not in the row → `Contact` is redacted (`ai/pii-redaction.md`), anything heavier is refused (`AI_DATA_CLASS_NOT_APPROVED`).
- Tenant settings: `AiEnabled` and `AiSendPersonalData` per feature (default off for personal data); a tenant with AI off gets the feature's non-AI path, and the adapter refuses any call carrying that tenant; with personal data off, `Contact` is redacted and `IdDocument`, `Health` and `Children` are refused even where the decision row allows them.
- Provider accounts: one per environment; production keys only in the secret store (`security/secrets.md`); console and workspace access limited to named staff and reviewed quarterly; a provider spend cap set (`ai/cost-limits.md`).
- Non-production environments never send production tenant data to any provider; tests use synthetic or de-identified data (`backend/data/data-masking-nonprod.md`).
- Our own logs hold no prompts or answers (`ai/llm-calls.md`), so the vendor decision is not undone by our logging.

### Standard — adds

- Provider-side stored objects are tracked per tenant: uploaded files, batch results, any server-kept conversation state (`ai/batch-processing.md`). Tenant offboarding and deletion requests delete them through the provider's API (`domains/saas/tenant-offboarding.md`).
- Each stateful or retention-changing provider feature a route uses (file storage, batches, server-kept threads, longer cache lifetimes) is listed in its decision row, since retention and zero-retention eligibility differ per feature; check the provider docs.
- Where the provider offers request-level processing geography, the route sets it from the tenant's cell (for Claude, the `inference_geo` request parameter on supported models; check the SDK version) and the usage row records the served region.
- The tenant-facing sub-processor page lists provider, purpose and region for the tenant's own cell; changes are announced with the notice period in the contract.
- `ReviewBy` (default 12 months, or on any provider terms change) raises a task; an expired review alerts the owner, it does not silently stop service.
- Fallback models and providers need their own rows (`ai/provider-fallback.md`).

### Advanced — adds

- Regulated tenants or cells use separate provider accounts or workspaces, with keys scoped to that cell.
- Zero-retention terms where contracted, with a CI check that those routes use only features eligible under them.
- A data-protection impact note per high-risk feature (fields, purpose, provider, retention, region, mitigations).

## Edge cases

| Case | Expected behaviour |
|---|---|
| New feature merged without a decision row | CI enumeration fails; at runtime the adapter refuses with `AI_VENDOR_NOT_APPROVED` and alerts; no tenant data leaves |
| Tenant switches AI off | Every AI feature takes its non-AI path for that tenant within seconds; queued AI jobs for it are cancelled |
| Feature sends a national ID image but the row allows only `Contact` | Refused with `AI_DATA_CLASS_NOT_APPROVED`; the extraction waits for a human or an updated decision |
| Tenant in a Saudi cell, the route's endpoint processes in the US only | Route not allowed for that cell; the fallback is checked the same way; no call |
| Tenant offboards with batch results still held by the provider | Offboarding job deletes the batches and files tracked for the tenant; deletion recorded |
| Developer pastes production prompts into a personal provider account to debug | Forbidden by policy; prompts are not in our logs to copy; debugging uses synthetic replays |
| Provider changes its retention terms | Decision rows for that provider get an immediate review task; the owner re-approves or switches routes |
| Client header `X-AI-Region: us` | Ignored; region comes from the tenant's cell |
| Tenant admin opens another tenant's AI settings by id | Tenant filter → `404` |
| Data at 100×: 10M AI calls a day | Decisions and tenant settings cached as an in-memory snapshot refreshed on change; the per-call check is a map lookup |
| Twice / parallel: two staff edit the same decision row | `Version` check; the second save gets `409 EDIT_CONFLICT`; both audited |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TDataClass = "Public" | "Business" | "Contact" | "IdDocument" | "Health" | "Financial" | "Children"
const HeavyPersonal: TDataClass[] = ["IdDocument", "Health", "Children"]

export function AssertVendorAllowed(Snap: TVendorSnapshot, Req: { TenantId: string; Feature: string; Provider: string; Endpoint: string; DataClasses: TDataClass[] }) {
  const Tenant = Snap.Tenants.get(Req.TenantId)
  if (!Tenant || !Tenant.AiEnabled || Tenant.DisabledFeatures.has(Req.Feature)) throw new AppError("AI_DISABLED_FOR_TENANT", 409)
  const Row = Snap.Decisions.get(`${Req.Feature}|${Req.Provider}|${Req.Endpoint}`)
  if (!Row || Row.ApprovedAt === null) throw new AppError("AI_VENDOR_NOT_APPROVED", 500)
  if (!Row.Cells.includes(Tenant.Cell)) throw new AppError("AI_VENDOR_NOT_APPROVED", 500)
  const Missing = Req.DataClasses.filter((C) => !Row.DataClasses.includes(C))
  const PersonalAllowed = Tenant.AiSendPersonalData.has(Req.Feature)
  const Redact = Missing.includes("Contact") || (Req.DataClasses.includes("Contact") && !PersonalAllowed)
  const Blocked = Req.DataClasses.filter((C) => (C !== "Contact" && Missing.includes(C)) || (!PersonalAllowed && HeavyPersonal.includes(C)))
  if (Blocked.length) throw new AppError("AI_DATA_CLASS_NOT_APPROVED", 500, [{ Field: "DataClasses", Code: "not_approved", Params: { Classes: Blocked } }])
  return { Redact, Region: Tenant.CellRegion }
}
```

The adapter calls `AssertVendorAllowed` before redaction and before the provider call, then redacts when `Redact` is true (`ai/pii-redaction.md`). The route catches `AI_DISABLED_FOR_TENANT` and takes the non-AI path, so the user never sees it as an error. `TVendorSnapshot` is loaded from `AiVendorDecisions` and `TenantSettings` and refreshed on `NOTIFY`, like the kill switches (`backend/reliability/kill-switches.md`). `Region` feeds the processing-geography setting where the endpoint supports one.

Other stacks: the same check in the adapter of any language; the decision table can live in the project's settings store.

## Verify

- [ ] `[M]` CI lists every AI feature and fails when one has no approved decision row.
- [ ] `[M]` A tenant with AI off produces zero provider calls in a test that exercises every feature.
- [ ] `[M]` A request with a data class outside the row is refused before any network call.
- [ ] `[S]` Offboarding a test tenant deletes its provider-side files and batches.
- [ ] `[S]` The sub-processor page for a tenant shows only its cell's providers.
- [ ] `[A]` Zero-retention routes use no provider feature outside the eligible list.

## Pitfalls

- **"They don't train on API data" as the whole answer** → retention, region and sub-processors ignored → a decision row per feature.
- **Treating Bedrock, Vertex and the direct API as the same vendor** → wrong terms in the questionnaire → one row per endpoint.
- **Forgetting provider-side files and batches at offboarding** → tenant data outlives the contract → track and delete.
- **Production data in staging's provider account** → a second, unreviewed processor → synthetic data outside production.

## Related

`ai/pii-redaction.md` · `security/privacy-law-egypt.md` · `security/personal-data.md` · `architecture/data-residency-multi-region.md` · `ai/llm-calls.md` · `ai/provider-fallback.md` · `ai/batch-processing.md` · `domains/saas/tenant-offboarding.md` · `backend/data/data-masking-nonprod.md`
