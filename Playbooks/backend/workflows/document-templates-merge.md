# Document templates and merge fields

- **Situation:** tenant admins edit their own contract, offer letter, quotation, certificate, receipt or message templates with fields like `{{Customer.Name}}` and `{{Contract.Total}}`; "the old contract changed after we edited the template", a field that prints blank, amounts in words (تفقيط) in Arabic contracts, "can the template show the customer's password hash?".
- **Skip when:** templates are fixed in code and only developers change them (render the view directly), or a provider owns the template (WhatsApp approved templates, `domains/messaging/whatsapp.md`). Turning the HTML into a PDF: `backend/files/pdf-generation.md`.
- **Decision:** templates are logic-less Mustache, validated at save against a per-kind field catalog (unknown fields, triple braces, partials and delimiter changes → `400`), and rendered only against a view model built by code for that kind (formatted strings and arrays, never an entity or ORM object); a template edit creates a new `TemplateVersions` row, and each generated document stores the version id, the view-model snapshot and the file, so it never changes afterwards. Engine, names and codes are defaults when the project has none, and the owner's or project's existing ones win; escaping, the allow-list, the tenant filter and validation at the edge are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few templates per tenant, HTML output, simple fields |
| Standard | Versions, required fields, line loops, PDF output, Arabic formatting, issued documents kept forever |
| Advanced | Word (.docx) output, bulk generation of thousands, e-signature hand-off, per-language variants |

## Rules

### Minimum — always, never cut

- Never a template engine that executes code from the template: no `eval`, `new Function`, lodash `_.template`, EJS or Pug for tenant-edited text. Mustache (`mustache` on npm) or Handlebars without custom helpers.
- Output is HTML-escaped: `{{Field}}` only; `{{{Field}}}`, `{{&Field}}`, partials `{{>…}}` and delimiter changes `{{=…=}}` are rejected at save.
- Every tag must exist in the catalog of that template kind (`Customer.Name`, `Lines[].Description`); an unknown tag is `400 VALIDATION_FAILED` with `Details` listing each one and its position.
- The view model is built by one function per kind from records loaded with the tenant filter, holding only catalog fields as strings, numbers or arrays of such objects; no functions (Mustache calls them as lambdas), no secrets, no ids the reader should not see.
- Template size cap (default 200 KB) and catalog loop sizes (default 1,000 lines) enforced at the edge and at render.

### Standard — adds

- `Templates(TenantId, Kind, Name, CurrentVersionId)` and `TemplateVersions(TemplateId, Version, Body, CreatedBy, CreatedAt)`; editing creates version N+1; a generated document stores `TemplateVersionId`, `Data jsonb` (the view model) and `FileKey`, so re-download serves the stored file and an audit can show exactly what was merged.
- Required fields per kind: if any is empty (customer national ID on a sale contract), generation fails with `409 TEMPLATE_DATA_MISSING { Fields }` instead of printing a blank.
- Formatting happens in the view model, once: dates as `ar-EG` or `en-GB` per template language in the tenant zone, amounts from minor units (`backend/data/money.md`) with the currency, Arabic amounts in words from one tested function (`AmountInWordsAr(150050n, "EGP")` → "ألف وخمسمائة جنيه وخمسون قرشا"), never in the template.
- Document numbers come from `NextNumber` (`backend/data/ids-and-numbers.md`), taken last in the generating transaction.
- Generation runs as a job when output is PDF; the request returns the document id and status (`backend/api/long-running-operations.md`).
- Untrusted text in fields (customer notes) stays escaped; template HTML itself is sanitised at save with the same allow-list as other rich text (`security/xss-user-content.md`).

### Advanced — adds

- Word output fills a `.docx` template with a docx templating library against the same view model and the same catalog check on its tags.
- Bulk generation (10,000 certificates) runs in batches of 200 per job with the template parsed once per batch; each document is idempotent on its key.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Template contains `{{Customer.PasswordHash}}` or `{{constructor}}` | `400 VALIDATION_FAILED`, `Details: [{ Field: "Body", Code: "unknown_field", Params: { Tag } }]`; never saved |
| Template contains `{{{Customer.Notes}}}` or `{{> header}}` | `400` with `Code: "forbidden_tag"` |
| Customer name is `<img src=x onerror=alert(1)>` | Rendered as escaped text; no script runs in the preview or the PDF |
| Template edited after 300 contracts were issued | The 300 keep their stored file and version; new contracts use version N+1 |
| Sale contract with an empty national ID | `409 TEMPLATE_DATA_MISSING { Fields: ["Customer.NationalId"] }`; no document, no number consumed |
| Total `150050` piasters in an Arabic contract | Shows `1,500.50 ج.م` per the tenant format and the words from `AmountInWordsAr`; both from the view model |
| `{{Lines.Description}}` used outside a `{{#Lines}}` loop | `400` at save: loop fields are valid only inside their section |
| Generate a contract for another tenant's sale id | `404 SALE_NOT_FOUND`; the view model loader filters by tenant |
| Data at 100×: 10,000 certificates for a graduation | Jobs of 200; template parsed once per job, records loaded with one `inArray` query per batch; PDFs rendered by the worker pool, not the API |
| Twice / parallel: "Generate" clicked twice for one sale | Unique `(TenantId, EntityType, EntityId, Kind, TemplateVersionId)` for issued kinds; the second returns the first document, one number used |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Mustache from "mustache"

Mustache.templateCache = undefined

const Catalog: Record<string, Set<string>> = {
  SaleContract: new Set(["Customer.Name", "Customer.NationalId", "Contract.Number", "Contract.Date", "Contract.Total", "Contract.TotalInWords", "Lines", "Lines[].Description", "Lines[].Amount"]),
}

type TToken = [string, string, number, number, TToken[]?]

export function ValidateTemplate(Kind: string, Body: string) {
  if (Body.length > 200_000) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Body", Code: "too_big", Params: { Max: 200_000 } }])
  const Allowed = Catalog[Kind]
  if (!Allowed) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Kind", Code: "invalid_enum" }])
  const Errors: { Field: string; Code: string; Params: Record<string, unknown> }[] = []
  const Walk = (Tokens: TToken[], Prefixes: string[]) => {
    for (const [Type, Name, Start, , Children] of Tokens) {
      if (Type === "text" || Type === "!") continue
      if (Type !== "name" && Type !== "#" && Type !== "^") { Errors.push({ Field: "Body", Code: "forbidden_tag", Params: { At: Start } }); continue }
      const Path = Name.includes("[") ? undefined : Prefixes.map((P) => P + Name).find((P) => Allowed.has(P))
      if (!Path) Errors.push({ Field: "Body", Code: "unknown_field", Params: { Tag: Name.slice(0, 100), At: Start } })
      if (Children) Walk(Children, Path ? [`${Path}[].`, ...Prefixes] : Prefixes)
    }
  }
  try { Walk(Mustache.parse(Body) as unknown as TToken[], [""]) } catch { Errors.push({ Field: "Body", Code: "invalid_syntax", Params: {} }) }
  if (Errors.length) throw new AppError("VALIDATION_FAILED", 400, Errors.slice(0, 50))
}

export async function BuildSaleContractView(Tx: TTx, TenantId: string, SaleId: string, Lang: "ar" | "en") {
  const Sale = await LoadSale(Tx, TenantId, SaleId)
  if (!Sale) throw new AppError("SALE_NOT_FOUND", 404)
  const Missing = [!Sale.Customer.NationalId && "Customer.NationalId"].filter(Boolean)
  if (Missing.length) throw new AppError("TEMPLATE_DATA_MISSING", 409, { Fields: Missing })
  return {
    Customer: { Name: Sale.Customer.Name, NationalId: Sale.Customer.NationalId },
    Contract: { Number: Sale.Number, Date: FormatDate(Sale.SoldAt, Sale.Zone, Lang), Total: FormatMoney(Sale.TotalMinor, Sale.Currency, Lang), TotalInWords: AmountInWordsAr(Sale.TotalMinor, Sale.Currency) },
    Lines: Sale.Lines.slice(0, 1_000).map((L) => ({ Description: L.Description, Amount: FormatMoney(L.AmountMinor, Sale.Currency, Lang) })),
  }
}

export const RenderHtml = (Body: string, View: object) => Mustache.render(Body, View)
```

`Mustache.parse` turns `{{{x}}}` and `{{&x}}` into `&` tokens and nests section children at index 4, so the walk rejects unescaped output, partials (`>`) and delimiter changes (`=`) by type (checked against mustache 4.2.0). A tag spelled with `[` (`{{Lines[].Description}}`) is rejected, since the catalog's `[]` keys are reachable only through the section prefix. `templateCache = undefined` stops mustache keeping every parsed tenant template in memory for the life of the process. A tag inside a section resolves against the section first and then its parents, which the prefix list mirrors; loop fields are catalogued as `Lines[].Description`, so they pass only inside `{{#Lines}}`. The generator stores `View` as `Data` with the document; the PDF job renders `RenderHtml(Version.Body, Data)`.

Other stacks: Handlebars with `knownHelpersOnly: true` and no registered helpers; Python `chevron` (Mustache); never Jinja2 on tenant text without its sandbox.

## Verify

- [ ] `[M]` Saving a template with an unknown field, `{{{`, `{{>` or `{{=` returns 400.
- [ ] `[M]` A field value with HTML renders escaped.
- [ ] `[S]` Editing a template leaves issued documents byte-identical on download.
- [ ] `[S]` Missing required data returns 409 and consumes no document number.
- [ ] `[S]` `AmountInWordsAr` tests: 0, 1, 2, 11, 100, 1,000,000 and amounts with piasters.
- [ ] `[A]` A bulk run of 10,000 generates each document once after a retried batch.

## Pitfalls

- **Rendering the ORM entity** → any column (hash, cost, internal notes) printable by a tenant admin → catalog-only view model.
- **Formatting inside the template (`{{#money}}` helpers)** → inconsistent rounding and an engine that runs code → formatted strings in the view model.
- **Re-rendering issued documents with the current template** → signed contracts change → stored version, data and file.
- **Blank fields printed silently** → legally weak contracts → required-field check with 409.

## Related

`backend/files/pdf-generation.md` · `security/xss-user-content.md` · `security/injection.md` · `backend/data/ids-and-numbers.md` · `backend/data/money.md` · `domains/real-estate/contracts.md`
