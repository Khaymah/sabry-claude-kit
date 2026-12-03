# PDF reader screen

- **Situation:** reading a whole PDF inside the app, not just a preview: a 200-page contract or tender booklet (كراسة الشروط), a catalogue, a statement, a scanned file; "the page freezes on a long PDF", "Arabic text shows as boxes or is missing", "search does not find Arabic words", "the iPhone tab crashes when I zoom", "open page 37 from a link", "the PDF asks for a password", "links in the PDF open inside our app", selecting and copying text.
- **Skip when:** a quick look at an attachment (thumbnail, first page, page-by-page preview): `frontend/file-previewers.md`, which also holds the security floor for any PDF (patched PDF.js, files served from the storage origin, access-checked short-lived URLs). Generating PDFs: `backend/files/pdf-generation.md`; printing our own documents: `frontend/print-pages-web.md`.
- **Decision:** the reader is `react-pdf` on a self-hosted PDF.js worker with self-hosted CMaps, standard fonts and wasm decoders, renders only the pages near the viewport into placeholders of known height, fits the container width (recomputed on resize, capped), keeps the text layer for selection, search and screen readers, keeps the current page in the URL (`?Page=37`), asks for passwords in our own dialog, and opens links from the PDF only in a new tab with `noopener`. Libraries, caps and names are defaults when the project has none; the security floor of `frontend/file-previewers.md` is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | PDFs up to ~30 pages read in the app |
| Standard | Long documents, Arabic PDFs, search, deep links, mobile readers |
| Advanced | Very large scans (100 MB+), annotations or highlights saved per user, watermarked sensitive documents |

## Rules

### Minimum — always, never cut

- Everything from `frontend/file-previewers.md` applies: `pdfjs-dist` 4.2.67 or later; on 4.x and 5.x pass `isEvalSupported: false` (6.x removed the eval code path and the option), files from the storage origin through an access-checked signed URL.
- The worker is served from our origin (`new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url)`), set in the same module that renders `<Document>`; never from a public CDN at runtime. CSP: `worker-src 'self'` (`security/csp-deep.md`).
- CMaps, standard fonts and wasm decoders are copied from `pdfjs-dist` into `public/pdfjs/` at build and passed as `cMapUrl`, `standardFontDataUrl`, `wasmUrl`: without CMaps many Arabic and CJK PDFs render empty or as boxes, without wasm some scanned (JPEG 2000) pages stay blank.
- The `options` and `file` objects are stable (module constant or `useMemo`); a new object per render reloads the whole document.
- The viewer component is client-only (`next/dynamic` with `ssr: false` or rendered inside a client boundary) and loaded only on routes that need it.

### Standard — adds

- Render only visible pages ± one screen (`IntersectionObserver` with `rootMargin: "100% 0px"`); other pages are empty boxes with height from the page aspect ratio, so the scrollbar and deep links stay correct.
- Width: container width from a `ResizeObserver`, debounced to one update per frame, capped at 1,200 px; zoom steps (fit width, 100%, 150%, 200%) change `scale`, not the CSS size, so text stays sharp.
- `devicePixelRatio` capped at 2 for canvases: iOS Safari limits total canvas memory per tab, and a 3× retina page at 200% zoom can crash it.
- Text layer on (`TextLayer.css` imported): text can be selected and copied, read by screen readers, and found by search. Annotation layer on for links, with `externalLinkTarget="_blank"` and `externalLinkRel="noopener noreferrer nofollow"`.
- Search: text per page from `getTextContent()` loaded lazily and cached; both the query and the page text are normalised with NFKC (it maps Arabic presentation forms U+FB50–U+FEFF back to base letters) and the `NameKeyV2` fold (`domains/egypt/arabic-text-search.md`); hits are highlighted with `customTextRenderer` returning escaped text only. Some generated Arabic PDFs store glyphs in visual order and cannot be searched reliably: fall back to the server's extracted text and say so.
- Current page in the URL with `router.replace` (no history entry per page); opening `?Page=37` scrolls to that page after load; out-of-range pages clamp to the last page.
- Password-protected files: `onPassword` opens our dialog (never `window.prompt`); a wrong password says so; Cancel closes the reader. The password is never logged or put in the URL.
- Toolbar: page number input with `inputMode="numeric"` and `AsciiDigits`, previous and next as `<button>`s with labels, zoom, download (when the user has the download permission), print of the original file. RTL mirrors the toolbar, not the pages.
- Download and print use the original file through a fresh signed URL; never print the rendered canvases (blurry, slow, huge).

### Advanced — adds

- Files over 50 MB load by range (storage exposes `Accept-Ranges` and `Content-Range` through CORS) with `disableAutoFetch: true`, so only viewed pages are fetched.
- Highlights and notes are stored per user with page number and normalised text quote, never as coordinates alone (they shift with re-rendering).
- Sensitive documents: server-rendered page images with a viewer watermark instead of the raw PDF (`frontend/file-previewers.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| 300-page tender booklet on a mid Android | About 3–5 pages rendered at any time; memory stays flat while scrolling; the first page paints in under 2 s on 4G |
| Arabic PDF with CID fonts and no embedded CMap | Rendered correctly because `cMapUrl` points to our copy; without it the text is boxes or missing |
| Search for `الشروط` in a PDF whose text uses presentation forms | NFKC turns `ﺍﻟﺸﺮﻭﻁ` into base letters; the hit is found and highlighted |
| Arabic PDF whose text layer is in visual (reversed) order | Search finds nothing; the reader offers search over the server-extracted text; selection still works per glyph |
| Link `?Page=999` on a 40-page file | Clamped to page 40; no error |
| Password-protected statement, wrong password twice | Dialog says "wrong password" each time; Cancel closes; no password in logs or URL |
| PDF with a link to `javascript:` or a phishing site | PDF.js keeps only `http`, `https`, `ftp`, `mailto` and `tel` links (its `_isValidProtocol` in 6.5), so `javascript:` is dropped; others open in a new tab with `noopener noreferrer`; the app's page is never navigated |
| Crafted PDF exploiting the font engine | Patched PDF.js (no eval path), served from the storage origin; the app's cookies are out of reach (`frontend/file-previewers.md`) |
| Another tenant's `FileId` in the reader URL | Signed URL request answers `404`; the reader shows the not-found state |
| Data at 100×: a 150 MB scanned PDF | Range loading fetches only viewed pages; DPR cap and page windowing keep iOS under its canvas limit |
| Twice / parallel: user drags the window wider while a page renders | Width updates once per frame; react-pdf cancels the outdated render; one render per visible page at the final width |
| Twice / parallel: user opens another file before the first finishes loading | The first loading task is destroyed on unmount or `file` change; only the second renders |

## Example — Standard, Next.js + react-pdf 11

```tsx
"use client"

pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString()

const PdfOptions = { cMapUrl: "/pdfjs/cmaps/", cMapPacked: true, standardFontDataUrl: "/pdfjs/standard_fonts/", wasmUrl: "/pdfjs/wasm/" }

export function PdfReader({ Url, StartPage, OnPageChange, AskPassword }: { Url: string; StartPage: number; OnPageChange: (Page: number) => void; AskPassword: (Wrong: boolean) => Promise<string | null> }) {
  const Box = useRef<HTMLDivElement>(null)
  const [Doc, SetDoc] = useState<PDFDocumentProxy | null>(null)
  const [Width, SetWidth] = useState(0)
  const [Ratio, SetRatio] = useState(1.414)
  const [Visible, SetVisible] = useState<Set<number>>(() => new Set([StartPage]))
  const File = useMemo(() => ({ url: Url }), [Url])

  useEffect(() => {
    const El = Box.current
    if (!El) return
    let Frame = 0
    const Observer = new ResizeObserver(([Entry]) => {
      cancelAnimationFrame(Frame)
      Frame = requestAnimationFrame(() => SetWidth(Math.min(Math.floor(Entry.contentRect.width), 1200)))
    })
    Observer.observe(El)
    return () => { Observer.disconnect(); cancelAnimationFrame(Frame) }
  }, [])

  const Ready = Doc !== null && Width > 0
  useEffect(() => {
    const El = Box.current
    if (!El || !Doc || !Ready) return
    const Observer = new IntersectionObserver((Entries) => SetVisible((Prev) => {
      const Next = new Set(Prev)
      for (const E of Entries) {
        const N = Number((E.target as HTMLElement).dataset.page)
        if (E.isIntersecting) Next.add(N)
        else Next.delete(N)
      }
      if (Next.size) OnPageChange(Math.min(...Next))
      return Next
    }), { root: El, rootMargin: "100% 0px" })
    El.querySelectorAll("[data-page]").forEach((Node) => Observer.observe(Node))
    El.querySelector(`[data-page="${Math.min(Math.max(1, StartPage), Doc.numPages)}"]`)?.scrollIntoView()
    return () => Observer.disconnect()
  }, [Doc, Ready])

  return (
    <div ref={Box} className="h-[80dvh] overflow-auto" tabIndex={0} aria-label={Labels.Document}>
      <Document file={File} options={PdfOptions} externalLinkTarget="_blank" externalLinkRel="noopener noreferrer nofollow"
        onLoadSuccess={async (Loaded) => {
          const View = (await Loaded.getPage(1)).getViewport({ scale: 1 })
          SetRatio(View.height / View.width)
          SetDoc(Loaded)
        }}
        onPassword={(Callback, Reason) => { AskPassword(Reason === PasswordResponses.INCORRECT_PASSWORD).then(Callback) }}
        error={<PreviewFailed />} loading={<PreviewSkeleton />}>
        {Doc && Width > 0 && Array.from({ length: Doc.numPages }, (_, I) => I + 1).map((N) => (
          <div key={N} data-page={N} style={{ minHeight: Math.round(Width * Ratio) }} className="mb-3">
            {Visible.has(N) && <Page pageNumber={N} width={Width} devicePixelRatio={Math.min(window.devicePixelRatio || 1, 2)} renderTextLayer renderAnnotationLayer />}
          </div>
        ))}
      </Document>
    </div>
  )
}
```

Imports: `Document`, `Page`, `pdfjs`, `PasswordResponses` from `react-pdf`, `PDFDocumentProxy` from `pdfjs-dist`, and the two CSS files `react-pdf/dist/Page/TextLayer.css` and `AnnotationLayer.css`. A build step copies `node_modules/pdfjs-dist/{cmaps,standard_fonts,wasm}` to `public/pdfjs/`. Typechecked with `react-pdf` 11.1 and `pdfjs-dist` 6.5 (option names checked in its `DocumentInitParameters`; `isEvalSupported` is gone in 6.x), React 19 and TypeScript 5.9; not run in a browser here. `OnPageChange` writes `?Page=` with `router.replace`; `StartPage` is `?Page=` parsed as an integer (anything else is 1). The observer starts only once the document and the width are known, because the page boxes do not exist before. Other stacks: Vue uses `vue-pdf-embed` or PDF.js's own `PDFViewer` component with the same options.

## Verify

- [ ] `[M]` Network panel: worker, CMaps and fonts come from our origin; `pdfjs-dist` version is 4.2.67 or later.
- [ ] `[M]` An Arabic PDF without embedded CMaps renders its text.
- [ ] `[S]` Scroll a 300-page file on a phone: Performance memory stays flat; only nearby pages have canvases in the DOM.
- [ ] `[S]` Search an Arabic word in a presentation-form PDF finds it; selecting and copying gives readable Arabic.
- [ ] `[S]` Open `?Page=37`: the reader lands on page 37; scrolling updates the URL without history entries.
- [ ] `[A]` A 150 MB file fetches only the viewed ranges (206 responses).

## Pitfalls

- **Rendering every page at once** → minutes of CPU and a crashed tab on long files → windowed pages with placeholders.
- **`options={{ … }}` inline** → the document reloads on every render → module constant.
- **Worker from unpkg** → breaks offline and under CSP, version drift → bundled worker.
- **Text layer off for speed** → no search, no copy, nothing for screen readers → keep it on, window the pages instead.

## Related

`frontend/file-previewers.md` · `backend/files/signed-urls-storage.md` · `backend/files/pdf-generation.md` · `domains/egypt/arabic-text-search.md` · `security/csp-deep.md` · `frontend/web-performance.md` · `frontend/accessibility.md`
