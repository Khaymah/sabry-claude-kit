# Anti-corruption layer

- **Situation:** integrating an ERP (Odoo, SAP, an in-house accounting system), a government or tax API, a partner or legacy system whose model differs from ours: different status codes, "their customer is our account plus contact", cartons versus pieces, amounts as decimals, local times without a zone, codes nobody documented.
- **Skip when:** a provider whose API maps one to one onto our port (a payment or SMS gateway): the adapter of `architecture/design-patterns.md` is enough. Replacing the other system entirely: `architecture/legacy-strangler-migration.md`.
- **Decision:** the foreign model is translated at one boundary module (`Integrations/<System>`) into our own types before anything else sees it: our ids linked through `ExternalRefs`, our enums through explicit mapping tables where an unknown foreign value is quarantined in `IntegrationIssues` (never defaulted), our units (integer minor units, base quantity, UTC). Core code never stores, branches on or displays foreign codes. The translator is a pure function tested with recorded, redacted real payloads; the adapter does the I/O. Names are defaults when the project has its own; tenant from the verified connection and validation of every foreign payload are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-way import from the foreign system: Zod validation, `ExternalRefs`, mapping tables, quarantine |
| Standard | Two-way sync: ownership per field, versions, idempotent inbound and outbound, matching of existing records |
| Advanced | Several systems or API versions: versioned translators, reconciliation, a mapping editor for staff |

## Rules

### Minimum — always, never cut

- Foreign ids never become our primary keys: `ExternalRefs (TenantId, System, EntityType, ExternalId, InternalId)`, unique per external id and per internal id.
- Every foreign payload is untrusted input: parsed with a Zod schema with size limits before translation; a failing row goes to `IntegrationIssues` with the payload's id and the issue code, and the batch continues.
- Status and code mappings are explicit `Map`s, exhaustive for the values seen; an unknown value is quarantined, never mapped to `Pending` or `Other`.
- Amounts become minor units with the currency's exponent and the foreign system's decimal separator (`backend/data/money.md`); quantities become our base unit through a stated factor; local times are read in the system's zone (Africa/Cairo through the tz database), and a time inside a DST gap or overlap is quarantined.
- Text used for matching goes through `NameKeyV2` and phones through `NormalizePhone`.
- The tenant comes from the integration connection (credentials or verified webhook), never from a field in the payload.

### Standard — adds

- Concept mismatches are written in the module's mapping notes and coded once: a foreign customer becomes our `Account` plus `Contact`, a foreign "invoice with payment" becomes an invoice and a payment.
- Field ownership per entity (`architecture/single-source-of-truth.md`): inbound changes to fields we own are ignored and logged; outbound changes go only for fields they own.
- Inbound processing is idempotent: upsert by `ExternalRefs`, skip when the foreign version or modified time is not newer than the stored one.
- Outbound calls run from jobs off our `Outbox` events, translated by the same module, using the foreign system's idempotency mechanism or a check through `ExternalRefs` before create.
- First sync of existing data proposes matches (tax id, normalized phone) for staff review; names alone never auto-merge.

### Advanced — adds

- One translator per foreign API version, chosen by the connection's configured version.
- Daily reconciliation of counts and money sums per tenant against the foreign system.
- Staff edit unknown-code mappings in the admin console; resolved issues are re-processed by a job.

## Edge cases

| Case | Expected behaviour |
|---|---|
| ERP sends status `ZX9` not in the map | Row quarantined as `UNKNOWN_STATUS`; core unchanged; re-processed after staff add the mapping |
| ERP sends `"1,250.5"` with two-decimal EGP | Parsed to `125050` piasters; `"1,250.555"` is quarantined, never rounded |
| ERP quantity in cartons of 12 | Stored as pieces through the item's factor; an item without a factor is quarantined |
| ERP time `2024-04-26 00:30` local, inside the Cairo spring-forward gap | Quarantined as `INVALID_LOCAL_TIME` |
| Two ERP records point to one of our customers | Second insert hits the unique `InternalId` index and is quarantined as `DUPLICATE_EXTERNAL` |
| Foreign API answers `200` with an error inside the body | Adapter checks the body and maps it to `PROVIDER_REJECTED`; the job retries or quarantines per the error |
| Attacker: payload carries another tenant's id or `TenantId` field | Ignored: the tenant is the connection's; `ExternalRefs` lookups filter by it, so foreign mappings stay invisible |
| Foreign field changes type after their upgrade | Zod fails for those rows; they are quarantined with an alert; the rest of the batch continues |
| Data at 100×: nightly sync of 2M ERP items | Incremental by their modified-since cursor, 500 per page, one `inArray` lookup of `ExternalRefs` per page and one multi-row upsert; never one query per item |
| Twice / parallel: the same page delivered twice, or two sync runs overlap | Advisory lock per `(TenantId, System)`; upserts keyed by `ExternalRefs` and the version check make the replay a no-op |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ErpOrderStatus = new Map<string, TOrderStatus>([["DRAFT", "Pending"], ["CONF", "Processing"], ["SHIP", "Shipped"], ["CANC", "Cancelled"]])

const ErpOrder = z.object({
  id: z.string().max(64),
  state: z.string().max(20),
  amount_total: z.string().max(24),
  currency: z.string().length(3),
  write_date: z.string().max(32),
})

export function TranslateOrder(Raw: unknown): { Ok: true; Order: TInboundOrder } | { Ok: false; Code: string; ExternalId?: string } {
  const Parsed = ErpOrder.safeParse(Raw)
  if (!Parsed.success) return { Ok: false, Code: "INVALID_PAYLOAD" }
  const P = Parsed.data
  const Status = ErpOrderStatus.get(P.state)
  if (!Status) return { Ok: false, Code: "UNKNOWN_STATUS", ExternalId: P.id }
  const Modified = CairoLocalToUtc(P.write_date)
  if (!Modified) return { Ok: false, Code: "INVALID_LOCAL_TIME", ExternalId: P.id }
  try {
    return { Ok: true, Order: { ExternalId: P.id, Status, TotalMinor: ToMinor(P.amount_total, P.currency), Currency: P.currency, ExternalModifiedAt: Modified } }
  } catch {
    return { Ok: false, Code: "INVALID_AMOUNT", ExternalId: P.id }
  }
}

export async function IngestOrdersPage(Tx: TTx, TenantId: string, Page: unknown[]) {
  if (Page.length > 500) throw new AppError("INTEGRATION_PAGE_TOO_LARGE", 500)
  const Results = Page.map(TranslateOrder)
  const Good = Results.flatMap((R) => (R.Ok ? [R.Order] : []))
  const Issues = Results.flatMap((R) => (R.Ok ? [] : [{ TenantId, System: "Erp", EntityType: "Order", ExternalId: R.ExternalId ?? null, Code: R.Code }]))
  const Refs = Good.length
    ? await Tx.select({ ExternalId: ExternalRefs.ExternalId, InternalId: ExternalRefs.InternalId }).from(ExternalRefs)
        .where(and(eq(ExternalRefs.TenantId, TenantId), eq(ExternalRefs.System, "Erp"), eq(ExternalRefs.EntityType, "Order"), inArray(ExternalRefs.ExternalId, Good.map((G) => G.ExternalId))))
    : []
  await OrdersService.UpsertFromErp(Tx, TenantId, Good, new Map(Refs.map((R) => [R.ExternalId, R.InternalId])))
  if (Issues.length) await Tx.insert(IntegrationIssues).values(Issues).onConflictDoNothing()
}
```

`ToMinor` is the parser of `backend/data/money.md` (it throws on extra decimals); `CairoLocalToUtc` returns `null` for times in a DST gap or overlap. `UpsertFromErp` creates missing `ExternalRefs` rows and orders, and updates existing ones only where `ExternalModifiedAt` is newer. A page over 500 rows fails the run instead of dropping rows, so the cursor never moves past unread data; `IntegrationIssues` is unique on `(TenantId, System, EntityType, ExternalId, Code)` so a replayed page adds no duplicate issue. Snake-case names exist only in the foreign schema; nothing past `TranslateOrder` sees them. `ExternalRefs` is defined in `architecture/build-vs-buy.md`.

Other stacks: the same translator and tables in any language; an integration platform (n8n, an iPaaS) may move data, but the mapping rules still live in our module.

## Verify

- [ ] `[M]` `grep -rn "\"CONF\"\|\"SHIP\"" Src/` finds foreign codes only inside `Integrations/Erp`.
- [ ] `[M]` A payload with an unknown status creates an `IntegrationIssues` row and no order.
- [ ] `[M]` Recorded real payloads (redacted) pass the translator tests.
- [ ] `[S]` Ingesting the same page twice leaves counts and versions unchanged.
- [ ] `[A]` Reconciliation reports equal counts and sums per tenant after a full sync.

## Pitfalls

- **Foreign codes stored in our tables** → every screen and report learns the ERP's vocabulary → translate at the boundary.
- **Defaulting unknown values** → wrong statuses spread silently → quarantine and alert.
- **Tenant taken from the payload** → one connection writes into another tenant → tenant from the connection.
- **Lookups per item** → a 2M-item sync takes hours and hammers the database → one `inArray` lookup per page.

## Related

`architecture/design-patterns.md` · `architecture/single-source-of-truth.md` · `architecture/legacy-strangler-migration.md` · `backend/reliability/outbound-calls.md` · `backend/data/money.md` · `security/incoming-webhook-verification.md`
