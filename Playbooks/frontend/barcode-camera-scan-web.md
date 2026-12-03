# Barcode and QR scanning in the browser

- **Situation:** scanning product barcodes, QR codes on tickets, invoices or asset tags from a web page: a cashier with a USB or Bluetooth scanner, a stock count on a phone camera, receiving goods, checking in event tickets, "the camera opens black", "it scans the same item five times", "the scanner types Arabic letters", "it works on my laptop but not on the iPhone", "the camera stays on after I leave the page".
- **Skip when:** a native mobile app scans (`mobile/` playbooks); generating the codes and labels: `backend/files/barcode-qr-generation.md`; what a scan does to stock or a pick task: `domains/logistics/warehouse-picking.md`, `domains/inventory/stock-counts.md`; ticket QR signing and check-in: `domains/booking/events-ticketing-seats.md`.
- **Decision:** a hardware scanner (keyboard wedge) feeding one focused scan field that submits on Enter is the default at counters and warehouses; the phone camera, through `@zxing/browser` limited to the formats the business uses, is for staff on phones. Every scan goes to the server as text with a client `ScanId`, after `AsciiDigits` and a check-digit test where the format has one; the server decides what the code means. QR content is untrusted data: never opened, followed or executed. Formats, intervals and names are defaults when the project has none; server-side lookup under the tenant filter, scan idempotency and "QR is data" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One scan field for a hardware scanner, manual typing as fallback |
| Standard | Phone camera scanning, continuous scanning sessions, offline-tolerant retries |
| Advanced | Many devices per site, high scan rates, torch and zoom control, native `BarcodeDetector` |

## Rules

### Minimum — always, never cut

- A scan is a text code sent to the server; the server looks it up by `(TenantId, Code)` and decides (`422 UNKNOWN_BARCODE`, `WRONG_ITEM`, quantities, stock); the client never decides price, quantity or stock from the code.
- Bounds before sending: trim, `AsciiDigits` (`frontend/arabic-latin-numerals.md`), 1–64 printable characters for barcodes, at most 2,048 for QR; EAN-13 and EAN-8 pass their check digit or are rejected with "scan again".
- Each scan carries a `ScanId` (UUID created when the scan is read); a resend after a timeout is counted once (`domains/logistics/warehouse-picking.md`).
- QR content is never navigated to, rendered as HTML or passed to `eval`; a URL in a QR is accepted only if `new URL(Text)` has our exact origin and a known path, then only its token is used.
- Manual entry is always visible next to the camera: denied permission, no camera, a damaged label or a screen reader must not block the task.
- The camera stream is stopped (`controls.stop()`) on unmount, route change and when the tab is hidden; the camera light must go off.

### Standard — adds

- Hardware scanner: one `<input>` with a visible label, `autoComplete="off"`, `dir="ltr"`, focused when the screen opens and after each scan; Enter submits and clears it. Do not steal focus back from other fields the user clicked (`frontend/accessibility.md`).
- Scanners on the Arabic keyboard layout send Arabic letters for Latin codes: digits are mapped by `AsciiDigits`, letters are refused with "set the scanner to US keyboard" (`backend/files/barcode-qr-generation.md`); the scanner model's setting is documented for the client.
- Camera: HTTPS only (`getUserMedia` needs a secure context); `facingMode: { ideal: "environment" }` and 1280 × 720 ideal; formats restricted with zxing hints (EAN-13, Code 128, QR by default); one attempt every 150 ms.
- The same code read again within 1.5 s is ignored (one physical scan produces many frames); counting the same item twice is an explicit "+1" button or a second scan after the pause.
- Feedback per scan: a short beep, `navigator.vibrate?.(50)` where supported, a visual flash, and a polite `role="status"` line with the result ("Rice 5 kg added, 3 in the list"); errors use `role="alert"`.
- Scans are sent in order through a small queue; while one is in flight the next waits; on network failure they stay queued with their `ScanId` and retry (`frontend/offline-pwa-web.md` for longer offline periods).
- `Permissions-Policy: camera=(self)` on our pages and no third-party iframe gets the camera (`security/headers-cors-csrf.md`).

### Advanced — adds

- Native `BarcodeDetector` where `"BarcodeDetector" in window` and it supports the needed formats (feature-detect, never user-agent sniffing), zxing elsewhere.
- Torch and zoom through track constraints on devices that expose them; the zxing torch API is experimental and optional.
- Scan sessions (stock count, receiving) post batches of up to 100 scans with their `ScanId`s and show per-scan results.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Hardware scanner on an Arabic layout sends `٦٢٢١٢٣٤٥٦٧٨٩٠` and Enter | Mapped to `6221234567890`, check digit tested, sent |
| Scanner sends Arabic letters for a Code 128 SKU | Refused locally with the US-layout hint; nothing sent; or `422 UNKNOWN_BARCODE` if it reached the server |
| Camera sees one barcode for 2 seconds | One scan (1.5 s repeat window), one beep, one request |
| User denies camera permission | State "Denied" with how to allow it in the browser and the manual field focused; no retry loop |
| Page opened over `http://` on the shop LAN | `getUserMedia` unavailable; the page says HTTPS is required; manual and hardware entry still work |
| QR contains `javascript:alert(1)` or `https://evil.example/pay` | Treated as text, not navigated; not our origin → "unknown code" |
| Attacker scans a ticket QR of another tenant's event | Server lookup under the tenant filter → `404` / not valid; no event details shown |
| User switches tabs during a scan session | Stream stopped while hidden (camera light off); restarted on return |
| Data at 100×: a warehouse posting 50 scans/s across 40 devices | Each scan is one unique-index lookup and one idempotent insert on the server; clients queue in order and batch when offline; zxing at 150 ms keeps phone CPU and battery usable |
| Twice / parallel: two different items scanned while the first request is pending | Queued in order with their own `ScanId`s; both applied once, in order |
| Twice / parallel: a timed-out scan is resent | Same `ScanId`; the server returns the first result; quantity unchanged |

## Example — Standard, Next.js + @zxing/browser 0.2

```tsx
"use client"

export function ValidEan13(Code: string) {
  if (!/^[0-9]{13}$/.test(Code)) return false
  const Sum = [...Code.slice(0, 12)].reduce((S, D, I) => S + Number(D) * (I % 2 ? 3 : 1), 0)
  return (10 - (Sum % 10)) % 10 === Number(Code[12])
}

const Hints = new Map<DecodeHintType, unknown>([[DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.EAN_13, BarcodeFormat.CODE_128, BarcodeFormat.QR_CODE]]])

export function useCameraScanner(OnCode: (Code: string, Format: string) => void) {
  const Video = useRef<HTMLVideoElement>(null)
  const [State, SetState] = useState<"Idle" | "Starting" | "Scanning" | "Denied" | "NoCamera" | "Failed">("Idle")
  const Last = useRef({ Code: "", At: 0 })
  useEffect(() => {
    if (!Video.current) return
    let Controls: IScannerControls | null = null
    let Cancelled = false
    let Generation = 0
    const Reader = new BrowserMultiFormatReader(Hints, { delayBetweenScanAttempts: 150, delayBetweenScanSuccess: 300 })
    const Start = async () => {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return SetState("Failed")
      const Mine = ++Generation
      SetState("Starting")
      try {
        const Started = await Reader.decodeFromConstraints({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } }, Video.current!, (Result) => {
          if (!Result) return
          const Code = Result.getText().trim()
          const Now = Date.now()
          if (Code === Last.current.Code && Now - Last.current.At < 1_500) return
          Last.current = { Code, At: Now }
          OnCode(Code, BarcodeFormat[Result.getBarcodeFormat()])
        })
        if (Cancelled || Mine !== Generation) return Started.stop()
        Controls = Started
        SetState("Scanning")
      } catch (E) {
        const Name = E instanceof DOMException ? E.name : ""
        if (Mine === Generation) SetState(Name === "NotAllowedError" ? "Denied" : Name === "NotFoundError" || Name === "OverconstrainedError" ? "NoCamera" : "Failed")
      }
    }
    const OnVisibility = () => {
      if (document.visibilityState === "hidden") { Generation++; Controls?.stop(); Controls = null; SetState("Idle") }
      else if (!Controls) Start()
    }
    Start()
    document.addEventListener("visibilitychange", OnVisibility)
    return () => { Cancelled = true; Controls?.stop(); document.removeEventListener("visibilitychange", OnVisibility) }
  }, [OnCode])
  return { Video, State }
}
```

Imports: `BrowserMultiFormatReader`, `BarcodeFormat` and `IScannerControls` from `@zxing/browser`, `DecodeHintType` from `@zxing/library`. `Generation` makes a start that resolves after the tab was hidden, or after a newer start, stop its own stream, so the camera never stays on behind a hidden tab. `OnCode` must be stable (`useCallback`); it runs `AsciiDigits`, the check digit for EAN formats, then pushes `{ ScanId: crypto.randomUUID(), Code }` onto the ordered send queue. The page renders `<video ref={Video} muted playsInline aria-hidden="true" />` (`playsInline` keeps iOS from going full screen) next to the labelled manual field. Typechecked with `@zxing/browser` 0.2.1, React 19 and TypeScript 5.9; `ValidEan13` returned `true` for `4006381333931` and `false` for a changed last digit under Bun. Load the scanner screen with `next/dynamic` so zxing (about 490 KB minified, 125 KB gzipped in a Bun build of `@zxing/browser` 0.2.1) stays out of other routes. Other stacks: Vue uses the same reader; a PWA wrapper does not change the HTTPS and permission rules.

## Verify

- [ ] `[M]` A hardware scanner on the Arabic layout scanning an EAN-13 sends the Latin digits once.
- [ ] `[M]` Leave the scan page: the camera indicator turns off.
- [ ] `[M]` Scan a QR holding `javascript:` or a foreign URL: no navigation, "unknown code".
- [ ] `[S]` Hold one barcode in view for 3 s: one request in the network panel.
- [ ] `[S]` Deny camera permission: manual entry is focused and the scan can still be completed.
- [ ] `[A]` On a device with `BarcodeDetector` the native path is used; elsewhere zxing; same results on a test sheet.

## Pitfalls

- **Opening the URL inside a QR** → phishing and `javascript:` execution → treat as data, own-origin tokens only.
- **Leaving the stream running** → battery drain and a camera light users distrust → stop on hide and unmount.
- **All formats enabled** → slower decoding and misreads (UPC read as EAN) → the business's formats only.
- **Client-side stock or price from the code** → wrong items accepted → server lookup per scan.

## Related

`backend/files/barcode-qr-generation.md` · `domains/logistics/warehouse-picking.md` · `domains/inventory/stock-counts.md` · `frontend/arabic-latin-numerals.md` · `frontend/offline-pwa-web.md` · `frontend/touch-mobile-web.md` · `security/headers-cors-csrf.md`
