# Odoo ERP sync

- **Situation:** "our app should push orders and invoices to the client's Odoo", "products and stock come from Odoo", customers synced both ways, an Odoo upgrade broke the integration, "the invoice was created twice in Odoo", Odoo Online versus Odoo.sh versus a self-hosted Odoo, XML-RPC or the new JSON-2 API.
- **Skip when:** the ERP is not Odoo (`architecture/anti-corruption-layer.md` holds the generic rules this file applies), or the client only imports spreadsheets into Odoo. Credentials per tenant: `integrations/per-tenant-connections-credentials.md`.
- **Decision:** one Odoo adapter per API generation, chosen by the connection's Odoo version (JSON-2 `/json/2/<model>/<method>` with a bearer API key from Odoo 19, XML-RPC `execute_kw` before it); reads are incremental `search_read` by `write_date` with an overlap window, writes run from Outbox jobs that first search Odoo for our own reference before creating, and every multi-step business action is one server-side method call because each Odoo call is its own transaction. Field ownership is written per model. API facts below come from Odoo's 19.0 external API docs (late 2026); confirm against the client's version, and names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-way pull of products, customers or stock from one Odoo database |
| Standard | Two-way: orders or invoices pushed, field ownership, idempotent creates, API key rotation |
| Advanced | Several companies or databases, Odoo version upgrades in flight, daily money reconciliation |

## Rules

### Minimum — always, never cut

- A dedicated Odoo integration user with only the groups it needs; every call runs under that user's access rights and record rules, so a missing record may be a permission, not a deletion.
- Odoo Online gives external API access only on its Custom plan (check Odoo's pricing page); confirm the client's plan before quoting the project.
- JSON-2: `POST /json/2/<model>/<method>`, header `Authorization: bearer <key>`, `X-Odoo-Database` when one server hosts several databases, all arguments named in the JSON body (`ids`, `context`, `domain`, `fields`, …). Errors come back as `4xx`/`5xx` with `name` (the Python exception) and `message`: map them in the adapter, never show `debug` to users.
- XML-RPC/JSON-RPC (`/xmlrpc/2/object` `execute_kw`) is deprecated since 19; the docs schedule removal for a later major version (Odoo 22 and Odoo Online 21.1 at the time of writing): the connection stores `OdooVersion` and the adapter picks the protocol from it.
- Read shapes defensively: empty fields come as `false`, not `null`; many2one fields as `[id, "Display Name"]` or `false`; datetimes as naive UTC strings `"YYYY-MM-DD HH:MM:SS"`; dates as `"YYYY-MM-DD"`. The Zod schema accepts exactly that and converts once.
- Monetary fields arrive as floats: format with the currency's `decimal_places` (from `res.currency`) to a string, then `ToMinor` (`backend/data/money.md`); never sum Odoo floats in our code.
- Incremental pull: `search_read` with `domain` `[["write_date", ">", <watermark − 5 min>]]`, `order` `"write_date asc, id asc"`, `limit` 200; upsert through `ExternalRefs` only when `write_date` is newer. Archived records are hidden by default: pass `context` `{"active_test": false}` and map `active = false` to our archived state.
- The tenant is the connection's; `company_id` in the payload selects among that tenant's mapped companies only.

### Standard — adds

- Each call commits on its own; two calls (create invoice, then post it) can be interrupted between them. Use the model's single action method where one exists (`action_*`), or a small custom Odoo module method that does the whole step, agreed with the client's Odoo partner.
- Idempotent creates: write our id into a reference field (`client_order_ref` on sale orders, `ref` on partners and moves, or a custom `x_` field) and, after any timeout or `5xx`, `search` by it before creating again.
- Writes come from `Outbox` rows after our transaction commits (`architecture/events-side-effects.md`); a job translates and calls Odoo; never call Odoo inside our transaction.
- Field ownership per model (`architecture/single-source-of-truth.md`): e.g. Odoo owns product cost, stock and posted invoices; we own order lines until confirmed. Inbound changes to our fields are ignored and logged.
- After pushing an order or invoice, read back `amount_total` and `amount_tax` and compare with ours in minor units; a difference (Odoo recomputed taxes or rounding) goes to `IntegrationIssues`, the document stays unconfirmed.
- API keys in Odoo 19 carry a duration (at most three months per the docs): store `ExpiresAt`, warn the tenant admin 14 days ahead, and mark `NeedsAttention` on `401` instead of retrying.
- Multi-company: pass `allowed_company_ids` in `context` for each call and map our branches to Odoo companies explicitly.
- Odoo's own outgoing webhooks (automation rule "Send Webhook Notification") carry selected fields plus `_id`, `_model`, `_action` and no signature in the docs we checked: treat each as a hint, put an unguessable per-connection token in the URL path, and re-read the record through the API before acting.
- Self-hosted Odoo has few workers: at most 2–4 concurrent calls per connection, timeouts of 30 s, and `limit` small enough that one `search_read` stays under the server's request time limit.

### Advanced — adds

- Two translators side by side during a client's Odoo upgrade (17 → 19), switched by `OdooVersion` after a dry-run read.
- Daily reconciliation of invoice counts and totals per day and company against Odoo.
- Egyptian e-invoicing: exactly one system submits to ETA (Odoo's Egyptian localisation or ours, `domains/accounting/e-invoice-egypt.md`); the other only stores the UUID it receives.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Invoice create times out; Odoo actually created it | Retry searches `ref = <our invoice id>` first, links the found record; no second invoice |
| Create succeeded, the follow-up "post" call failed | Job state `CreatedNotPosted`; the retry calls the post action only; a custom single-method call avoids the state entirely |
| `partner_id` is `false` on an order | Accepted by the schema; mapped to "no customer" or quarantined per the entity rule, never `[0]` |
| Price `12.3` with currency decimals 2 | Formatted to `"12.30"` → `1230`; float noise such as `12.299999` formats to `12.30` by the currency rounding |
| Product archived in Odoo | Pulled with `active_test: false`; archived here, not deleted, so old orders keep their line |
| `write_date` ties for 500 records from an Odoo import | Order by `write_date, id` with the 5-minute overlap; upserts are idempotent, so the repeated rows are no-ops |
| API key expired at 3 months | `401` → `NeedsAttention`, one notification; jobs pause; nothing retried in a loop |
| Odoo webhook posted to our URL by someone who guessed the path | Token mismatch → `404`; a valid token only triggers a re-read through the API, so a forged body changes nothing |
| Odoo recomputes tax and `amount_total` differs by 1 piaster | Quarantined `TOTAL_MISMATCH`; document not confirmed; finance decides the rounding rule |
| Payload names another tenant's company id | Ignored; companies resolve only through this connection's map; unknown → `IntegrationIssues` |
| Data at 100×: 400k products on first sync | Pages of 200 by `write_date, id`, one `inArray` lookup of `ExternalRefs` and one multi-row upsert per page, a job checkpoint per page; about 2,000 calls at concurrency 2 |
| Twice / parallel: two jobs push the same order (retry and a manual "resend") | `singletonKey = OrderId` on an `exclusive` queue plus the search-by-reference before create: one Odoo order |

## Example — Standard, Bun + Drizzle

```ts
const OdooProduct = z.object({
  id: z.number().int().positive(),
  name: z.string().max(500),
  default_code: z.union([z.string().max(100), z.literal(false)]),
  list_price: z.number().finite(),
  active: z.boolean(),
  write_date: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/),
})

async function OdooCall<T>(Conn: TConnection, Model: string, Method: string, Body: Record<string, unknown>, Schema: z.ZodType<T>) {
  const Res = await OutboundFetch(`${Conn.Config.BaseUrl}/json/2/${Model}/${Method}`, {
    Provider: "Odoo", method: "POST", TimeoutMs: 30_000, Idempotent: Method === "search_read",
    headers: { Authorization: `bearer ${Conn.Secrets.ApiKey}`, "Content-Type": "application/json", "X-Odoo-Database": Conn.Config.Database },
    body: JSON.stringify(Body),
  })
  if (Res.status === 401) throw new ConnectionAuthError(Conn.Id)
  if (!Res.ok) throw new AppError("PROVIDER_REJECTED", 502, { Provider: "Odoo", Status: Res.status })
  const Parsed = Schema.safeParse(await Res.json())
  if (!Parsed.success) throw new AppError("PROVIDER_BAD_RESPONSE", 502)
  return Parsed.data
}

export async function PullProductsPage(Conn: TConnection, Since: string) {
  return OdooCall(Conn, "product.product", "search_read", {
    domain: [["write_date", ">", Since]],
    fields: ["id", "name", "default_code", "list_price", "active", "write_date"],
    order: "write_date asc, id asc",
    limit: 200,
    context: { active_test: false, allowed_company_ids: Conn.Config.CompanyIds },
  }, z.array(OdooProduct).max(200))
}
```

`Since` is the stored watermark minus five minutes, formatted as Odoo's naive UTC string. `list_price` becomes minor units through the currency's decimals before anything else sees it; `default_code` `false` means "no SKU". `ConnectionAuthError` is caught by the job runner, which sets the connection `NeedsAttention` (`integrations/per-tenant-connections-credentials.md`). `BaseUrl` is typed by the tenant, so it passes the SSRF checks (`security/ssrf.md`). For Odoo before 19 the same function sends `execute_kw` with positional `[db, uid, key, model, method, args, kwargs]` over XML-RPC.

## Verify

- [ ] `[M]` A product archived in Odoo is archived here after the next pull, not deleted.
- [ ] `[M]` A monetary float such as `0.1 + 0.2` from Odoo becomes exactly `30` minor units.
- [ ] `[S]` A simulated timeout after Odoo created an invoice leaves one invoice in Odoo after the retry.
- [ ] `[S]` A pushed order whose Odoo `amount_total` differs is quarantined and stays unconfirmed.
- [ ] `[A]` Switching `OdooVersion` from 17 to 19 passes the same contract fixtures.

## Pitfalls

- **Chaining create, write and post as separate calls** → half-done documents when the second call fails → one action method.
- **Treating `false` as a missing key or a value** → `"False"` strings in our data → schema handles `false` explicitly.
- **Using the admin user's key** → the integration sees and can change everything → a scoped integration user.
- **Assuming the key never expires** → the sync stops silently after three months → expiry tracked and warned.

## Related

`architecture/anti-corruption-layer.md` · `integrations/per-tenant-connections-credentials.md` · `architecture/events-side-effects.md` · `architecture/single-source-of-truth.md` · `backend/reliability/outbound-calls.md` · `domains/accounting/e-invoice-egypt.md` · `backend/data/money.md`
