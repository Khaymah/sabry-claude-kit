# Printing from the browser

- **Situation:** a "Print" button on a web page: invoice or quotation on A4, customer statement, delivery note, shipping label, a filtered report, "the print cuts the table", "Arabic prints in a different font", "the print shows the sidebar and buttons", "the header does not repeat on page 2".
- **Skip when:** the document is an issued legal record that must look the same forever or be emailed (render a stored PDF on the server: `backend/files/pdf-generation.md`), or a thermal POS receipt (`domains/restaurants/receipts.md`).
- **Decision:** printing uses a dedicated print route (`/print/invoices/[Id]`) rendered on the server from the stored document data, with its own print stylesheet (`@page` size and margins, a `<table>` with `<thead>` that repeats, no app shell), and calls `window.print()` only after fonts and images have loaded. The screen view is never printed as-is. The project's print layout, paper sizes and branding win over the defaults below; the permission and tenant check on the print route stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One printable document type, A4, browser print |
| Standard | Several documents, Arabic and English, multi-page tables, labels |
| Advanced | Batch printing of many documents, exact label sheets, print audit |

## Rules

### Minimum — always, never cut

- The print route is a normal protected page: session, permission and tenant filter on the load (`auth-ui.md`, `backend/data/multi-tenancy.md`); an id from another tenant is `notFound()`.
- Render from the stored document (invoice lines with their price snapshots, totals from the row), never from the screen's client state or a recomputation in the browser (`backend/data/money.md`).
- Print CSS hides navigation, buttons and toasts; shows only the document. Use `@media print` or the print route's own layout.
- `@page { size: A4; margin: 12mm }` (or the owner's paper size); content widths in `mm` or `%`, never fixed `px` widths wider than the page.
- Wait for `document.fonts.ready` and every `<img>` `decode()` before `window.print()`; otherwise Arabic prints in a fallback font and the logo is blank.
- Never put tokens or signed URLs in the printed page's visible text or footer; browsers print the URL in the header unless the user turns it off, so the print URL carries only ids.

### Standard — adds

- Long tables: a real `<table>` with `<thead>` (repeats on every page in Chromium and Firefox) and `tr { break-inside: avoid }`; totals block with `break-inside: avoid`; page breaks between documents with `break-before: page`.
- Arabic: `dir="rtl"` on the document, the same web font as the screen loaded with `font-display: block` on the print route (a swap prints the fallback), numbers in bidi-isolated cells (`<bdi>` or `unicode-bidi: isolate`) so codes and amounts keep their order.
- Amounts and dates formatted with `Intl` for the document's locale and the tenant zone (`Africa/Cairo`), the same as the PDF version.
- QR codes (e-invoice / e-receipt links) rendered as SVG on the server so they print sharp; their content comes from the stored submission, not regenerated (`domains/accounting/e-invoice-egypt.md`).
- Colours: print in black and white by default (`print-color-adjust: exact` only for elements that need colour, such as a status stamp).
- Reprints of an issued invoice show "Copy" when the project counts copies (`domains/restaurants/receipts.md` pattern).
- Label sheets use a fixed grid in `mm` for the sheet model (for example 3 × 8 on A4) and a "print alignment test" page.

### Advanced — adds

- Batch print of many invoices: a server job builds one PDF (`backend/files/pdf-generation.md`); the browser downloads it instead of opening 200 tabs.
- Print events are audit-logged for documents where copies matter (cheques, certificates).
- A print preview in the app (the same route in an iframe) with paper size selection.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker changes `/print/invoices/<Id>` to another tenant's invoice id | Tenant-scoped load finds nothing: `404` page, no partial document |
| Customer name contains `<script>` or `<img onerror>` | Rendered as text by React; the print route never uses `dangerouslySetInnerHTML` for customer data |
| Invoice with 180 lines | Spans several pages; header row repeats on each page; no row is cut across pages; totals on the last page |
| Arabic font not yet loaded when the user presses Print | The button is disabled until `document.fonts.ready` resolves; print uses the right font |
| Product code `SKU-12/A` and amount inside an Arabic cell | Isolated with `<bdi>`; prints in reading order, not reversed |
| User prints from the regular screen with Ctrl+P | Screen `@media print` rules hide the shell and link to the print route; the document still prints cleanly |
| Invoice edited after issue, user reprints | Issued invoices are immutable; the print shows the issued data, a credit note is a separate document |
| Letter-size paper in the printer, page set to A4 | Margins of 12 mm keep content inside both; the owner's paper size wins if stated |
| Data at 100×: print 500 delivery notes for today's dispatch | One server-built PDF job rendering in batches of 50 documents, lines loaded with one tenant-filtered `inArray` query per batch; the browser downloads one file; never 500 print routes loaded in the browser |
| Twice / parallel: print button pressed twice | The second press is ignored while the print dialog is open (`afterprint` resets the flag); one dialog |

## Example — Standard, Next.js

```tsx
export default async function PrintInvoicePage({ params }: { params: Promise<{ Id: string }> }) {
  const { Id } = await params
  if (!z.string().uuid().safeParse(Id).success) notFound()
  const Session = await RequireUser("Invoices.View")
  const Invoice = await LoadIssuedInvoice(Session.TenantId, Id)
  if (!Invoice) notFound()
  const Money = new Intl.NumberFormat(Invoice.Locale, { style: "currency", currency: Invoice.Currency })
  return (
    <main dir={Invoice.Locale.startsWith("ar") ? "rtl" : "ltr"} className="PrintDoc">
      <PrintHeader Invoice={Invoice} />
      <table>
        <thead><tr><th>{T("Item")}</th><th>{T("Qty")}</th><th>{T("Price")}</th><th>{T("Total")}</th></tr></thead>
        <tbody>
          {Invoice.Lines.map((L) => (
            <tr key={L.Id}>
              <td>{L.NameSnapshot}</td>
              <td><bdi>{L.Quantity}</bdi></td>
              <td><bdi>{Money.format(Number(L.UnitPriceMinor) / 100)}</bdi></td>
              <td><bdi>{Money.format(Number(L.LineTotalMinor) / 100)}</bdi></td>
            </tr>
          ))}
        </tbody>
      </table>
      <Totals Invoice={Invoice} Money={Money} />
      <PrintButton />
    </main>
  )
}

"use client"
export function PrintButton() {
  const [Ready, SetReady] = useState(false)
  const Printing = useRef(false)
  useEffect(() => {
    const Images = Array.from(document.images).map((I) => I.decode().catch(() => undefined))
    Promise.all([document.fonts.ready, ...Images]).then(() => SetReady(true))
    const Reset = () => { Printing.current = false }
    window.addEventListener("afterprint", Reset)
    return () => window.removeEventListener("afterprint", Reset)
  }, [])
  const Print = () => {
    if (Printing.current) return
    Printing.current = true
    window.print()
  }
  return <button className="print:hidden" disabled={!Ready} onClick={Print}>{T("Print")}</button>
}
```

```css
@page { size: A4; margin: 12mm; }
@media print {
  .PrintDoc table { width: 100%; border-collapse: collapse; }
  .PrintDoc thead { display: table-header-group; }
  .PrintDoc tr, .Totals { break-inside: avoid; }
}
```

`LoadIssuedInvoice` filters by `TenantId` and returns the stored snapshot; `PrintButton` lives in its own client file. The minor-unit division assumes a 2-decimal currency; use the exponent table otherwise (`backend/data/money.md`). Other stacks: any framework works the same; `react-to-print` prints a component but keep the dedicated data load and font wait.

## Verify

- [ ] `[M]` Open a print route with another tenant's invoice id: 404.
- [ ] `[M]` Print preview shows no sidebar, buttons or toasts; Arabic uses the brand font.
- [ ] `[S]` A 180-line invoice: header repeats, no row is split, totals stay together.
- [ ] `[S]` Codes and amounts in Arabic cells print in the right order.
- [ ] `[A]` Batch of 500 documents arrives as one PDF download.

## Pitfalls

- **Printing the screen page** → sidebar, cut tables, client-state totals → dedicated print route.
- **`window.print()` on mount** → fallback font and empty images → wait for fonts and images.
- **`div` grids for invoice lines** → header does not repeat, rows split → real table.
- **Recomputing totals in the print view** → print differs from the stored invoice → stored values.

## Related

`backend/files/pdf-generation.md` · `domains/restaurants/receipts.md` · `domains/accounting/e-invoice-egypt.md` · `frontend/rtl-i18n.md` · `frontend/auth-ui.md` · `backend/data/money.md`
