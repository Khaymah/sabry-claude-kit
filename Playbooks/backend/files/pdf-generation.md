# PDF generation (Arabic RTL)

- **Situation:** invoices, receipts, quotations, certificates, reports and statements as PDF; "Arabic letters come out disconnected or reversed", numbers and English codes jumping around inside Arabic text, PDFs that take long and block the server, "the old invoice changed after we edited the template".
- **Skip when:** the provider already renders the document (the ETA e-invoice portal's own PDF, a payment receipt from the gateway), or users only need the browser's print of a page.
- **Decision:** render HTML templates with headless Chromium (Playwright) in a background job, with fonts embedded from local files, JavaScript off and all network blocked; the PDF is stored in private storage under a key derived from the template version and the data hash, and an issued document (invoice, receipt) is generated once and never re-rendered with a newer template. Library, fonts and limits are defaults when the project has none, and the owner's or project's existing ones win; escaping, network blocking and the tenant filter are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two short documents, low volume |
| Standard | Invoices and receipts customers keep, Arabic and English, month-end batches |
| Advanced | Hundreds of pages, thousands per hour, digital signatures, archival PDF/A |

## Rules

### Minimum — always, never cut

- Use a renderer that shapes Arabic and applies the bidi algorithm: Chromium. `pdfkit`, `jsPDF` and `pdfmake` without extra shaping produce disconnected or reversed Arabic; do not use them for Arabic text.
- `<html lang="ar" dir="rtl">` for Arabic documents; every embedded LTR value (SKU, IBAN, phone, email, invoice number, mixed codes) is wrapped in `<bdi>` or `<span dir="ltr">`.
- Fonts are local files embedded via `@font-face` (an Arabic face such as Noto Naskh Arabic, Cairo or IBM Plex Sans Arabic plus a Latin fallback); never a CDN font fetched at render time.
- All data is HTML-escaped by the template engine; no raw HTML from users. JavaScript disabled in the page; every request except the template's own assets (fulfilled from memory) is aborted, so `<img src="http://169.254.169.254/…">` or `<iframe src="file:///etc/passwd">` in a customer name cannot fetch anything.
- Generation runs in a job, never in the request (`quality/performance/event-loop-cpu.md`); the endpoint returns `202 { DocumentId }` and the client polls or is notified.
- Stored as private files (`backend/files/signed-urls-storage.md`); access follows the parent record's permission, tenant-filtered.

### Standard — adds

- `Documents(Id, TenantId, Kind, EntityId, TemplateVersion, DataHash, FileId, Status, IssuedAt)`, unique `(TenantId, Kind, EntityId, TemplateVersion, DataHash)`; the same request reuses the stored PDF.
- Issued documents (invoice, receipt, credit note) are frozen: the data snapshot and `TemplateVersion` are stored at issue; later template or data changes never re-render them. Corrections are new documents (credit note), not edits (`domains/billing/vat-egypt.md`).
- Amounts come in minor units and are formatted once with `Intl.NumberFormat` for the document's locale (`ar-EG` shows Arabic-Indic digits; choose Latin digits with `-u-nu-latn` when the owner prefers) (`backend/data/money.md`); dates in the tenant zone (`backend/data/time-zones.md`).
- Tables: `thead { display: table-header-group }` repeats headers on each page; rows `break-inside: avoid`; page numbers through Playwright's `footerTemplate`.
- One shared browser per worker process; a new context per job; concurrency per worker = cores − 1; page timeout 30 s; the browser is restarted after N jobs or on crash.
- Worker runs as a separate PM2 app with the Chromium dependencies installed (`devops/vps-setup.md`); memory limit set.
- E-invoice QR code or verification link generated from stored fields, never recomputed from current data.

### Advanced — adds

- Large reports (hundreds of pages) rendered in sections and merged (`pdf-lib`), with progress.
- Digital signatures (PAdES) or PDF/A for archives when a regulator or client requires it.
- Font subsetting to keep files small for SMS or WhatsApp links.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic customer name with an English company name and a phone `+20 10 1234 5678` | Arabic shaped and RTL; the English name and phone render LTR in place because each is wrapped in `<bdi>` |
| Invoice number `INV-2026-0012` in an Arabic sentence | Wrapped LTR; the hyphens and digits keep their order |
| Customer name `<img src=http://169.254.169.254/latest/meta-data>` | Escaped and printed as text; no request leaves the renderer |
| Template changed after 500 invoices were issued | The 500 stored PDFs are unchanged; re-downloading returns the stored file; new invoices use the new version |
| Emoji or a rare character missing from the Arabic font | Falls back to the Latin font or a declared emoji font; never a blank box from a missing CDN font |
| Chromium hangs on a page | Timeout at 30 s; context closed; job retried; after the retry limit it is dead-lettered (`backend/reliability/retries-dead-letters.md`) |
| User clicks Download before the PDF exists | `202 { Status: "Pending" }`; when ready, `302` to a signed URL |
| Amount `1234567` piasters on an `ar-EG` invoice | Formatted from the integer as 12,345.67 EGP in Arabic-Indic digits with Arabic separators (or Latin digits if the owner chose them); never a float conversion |
| Another tenant's `DocumentId` | `404` |
| Data at 100×: 10k invoices at month-end close | Jobs queued with bounded concurrency per worker, one browser per worker, stored by hash; the web process is never involved |
| Twice / parallel: two requests for the same invoice PDF at once | The unique `Documents` row lets one insert win and only that request enqueues the render job (`singletonKey = Pdf:<DocumentId>` on an `exclusive`-policy queue); the other reads the existing row and polls; a retried job exits when `Status` is already `Ready`: one render, both get the same file |

## Example — Standard, Bun + Playwright

```ts
import { chromium, type Browser } from "playwright"

let SharedBrowser: Browser | null = null
const BrowserInstance = async () => (SharedBrowser ??= await chromium.launch({ args: ["--disable-dev-shm-usage"] }))

export async function RenderPdf(Html: string): Promise<Uint8Array> {
  const Context = await (await BrowserInstance()).newContext({ javaScriptEnabled: false })
  try {
    await Context.route("**/*", (Route) => {
      const Asset = LocalAssets.get(Route.request().url())
      return Asset ? Route.fulfill({ body: Asset.Bytes, contentType: Asset.Type }) : Route.abort()
    })
    const Page = await Context.newPage()
    await Page.setContent(Html, { waitUntil: "load", timeout: 30_000 })
    return await Page.pdf({ format: "A4", printBackground: true, displayHeaderFooter: true, footerTemplate: PageNumberFooter, margin: { top: "16mm", bottom: "18mm", left: "12mm", right: "12mm" } })
  } finally {
    await Context.close()
  }
}

export async function GenerateInvoicePdf(DocumentId: string) {
  const Doc = await LoadDocument(DocumentId)
  if (!Doc || Doc.Status === "Ready") return
  const Html = RenderTemplate(`invoice.v${Doc.TemplateVersion}.ar`, Doc.Snapshot)
  const Bytes = await RenderPdf(Html)
  const FileId = await StorePrivateFile(Doc.TenantId, "Invoices", Bytes, "application/pdf", `${Doc.Number}.pdf`)
  await Db.update(Documents).set({ FileId, Status: "Ready" })
    .where(and(eq(Documents.TenantId, Doc.TenantId), eq(Documents.Id, DocumentId), eq(Documents.Status, "Pending")))
}
```

`RenderTemplate` uses an auto-escaping engine (Eta, Handlebars or JSX to string). Fonts and the logo are referenced as `https://assets.local/<name>`; `LocalAssets` maps those URLs to files read from disk at start-up, so the page never reaches the network and `data:` URIs stay unaffected by routing.

Other stacks: Gotenberg (a Chromium service in Docker) when the app cannot install Chromium; WeasyPrint in Python handles Arabic with HarfBuzz.

## Verify

- [ ] `[M]` A PDF with "محمد أحمد – ACME Ltd – +20 10 1234 5678" shows connected Arabic and the English parts in order.
- [ ] `[M]` A customer name containing an `<img>` to an external URL produces no outbound request (check the route log).
- [ ] `[M]` `/health` answers in < 50 ms while 20 PDFs render.
- [ ] `[S]` Changing the template does not change a previously issued invoice download.
- [ ] `[S]` Two parallel requests for one invoice produce one render.
- [ ] `[A]` A 300-page report completes with progress and flat web-process memory.

## Pitfalls

- **pdfkit or jsPDF for Arabic** → reversed, unjoined letters → Chromium (or HarfBuzz-based engine).
- **Rendering in the request** → the event loop blocks, timeouts under load → job.
- **Re-rendering issued invoices on each download** → historical documents change → frozen snapshot and stored file.
- **Network open in the renderer** → SSRF and slow renders on a dead CDN → block all but local assets.

## Related

`frontend/rtl-i18n.md` · `quality/performance/event-loop-cpu.md` · `backend/files/signed-urls-storage.md` · `backend/reliability/background-jobs.md` · `domains/billing/vat-egypt.md` · `backend/data/money.md`
