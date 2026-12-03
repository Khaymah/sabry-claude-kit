# Barcode and QR scanning with the phone camera

- **Situation:** scanning product barcodes at a shop or warehouse, ticket QR codes at a gate, a QR on a delivery note or invoice, "scan to add to cart", stock counts, "the same item was counted ten times", a QR that opens a strange website, scanning in a dark storeroom, Zebra or Honeywell handhelds with a built-in scanner.
- **Skip when:** generating and printing codes (`backend/files/barcode-qr-generation.md`); what a scan means on the server (picking: `domains/logistics/warehouse-picking.md`; ticket check-in: `domains/booking/events-ticketing-seats.md`; SKU lookup: `domains/commerce/product-variants-skus.md`). This file is the device side.
- **Decision:** scan with `expo-camera`'s `CameraView`, limited to the formats the flow needs, active only while the screen is focused; each code is handled once through a lock (a repeat of the same value within 2 s is ignored, the camera pauses while the server answers); the app checks the shape locally (check digit, length, allowed characters, our own `https` host for QR) and the server decides everything else (which product, whether the ticket is valid, how much stock moves). Scanned content is never opened, executed or trusted as a price, quantity or permission. Formats, cooldowns and codes are defaults when the project has none; the server decision and the "never open scanned URLs" rule are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Occasional scans (add to cart, look up an order): one format set, scan lock, local shape check, manual entry |
| Standard | Shops and warehouses: continuous scanning, haptic feedback, torch, offline queue with scan ids, hardware scanners |
| Advanced | Gates and high volume: offline signed lists, several devices on one task, scan analytics per operator |

## Rules

### Minimum — always, never cut

- `barcodeScannerSettings.barcodeTypes` lists only what the flow reads (`ean13`/`ean8`/`upc_a` for retail goods, `code128` for internal labels, `qr` for tickets and links); fewer formats means fewer misreads.
- One code at a time: a ref lock drops callbacks while a scan is being processed, and the same value is ignored for 2 s after it was handled.
- Local shape check before any request: EAN/UPC check digit, length 1–64 printable ASCII for `code128`, and for QR only `https` URLs on `Config.AppHosts` parsed by the route allow-list (`ParseLink` in `mobile/push-deep-links.md`) or the app's own code prefix; anything else shows "unsupported code".
- Never open a scanned URL in a browser or webview, never dial or send SMS from a scan, never take a price, discount or quantity from the code.
- The server looks up every scan with the tenant filter; another tenant's ticket or product is `404`; ticket check-in is one conditional update (`409 TICKET_ALREADY_USED` for the second).
- Manual entry is always offered (damaged labels, screen readers, no camera permission).
- The camera runs only while the scan screen is focused (`active={IsFocused}`; the OS stops it in the background); permission flow per `mobile/permission-prompts.md`.

### Standard — adds

- Continuous mode for counting and picking: the camera stays mounted; each accepted scan gives a haptic and a short sound and appears at the top of a running list with its result.
- Every scan sent to the server carries a client `ScanId` (UUID), so a resend after a timeout counts once (`domains/logistics/warehouse-picking.md`); scans made offline queue in order and sync later.
- Torch toggle; after 10 s without a detection, a hint to move closer, turn on the torch or type the code.
- Hardware scanners (keyboard wedge): a focused `TextInput` with `showSoftInputOnFocus={false}` collects characters until Enter; characters outside printable ASCII (an Arabic keyboard layout turning digits into letters) are rejected with "set the scanner to English layout" (`backend/files/barcode-qr-generation.md`).
- One-shot scans with no custom UI can use `CameraView.launchScanner` (Google code scanner on Android, DataScannerViewController on iOS 16+), with the same validation on the result.

### Advanced — adds

- Gate devices download the signed ticket list and validate the HMAC offline, then upload scans idempotently (`domains/booking/events-ticketing-seats.md`).
- Per-operator scan rate and error rate reported to the supervisor (wrong item, unknown barcode, overrides).

## Edge cases

| Case | Expected behaviour |
|---|---|
| The camera detects the same EAN 15 times per second | Handled once; the next scan of the same code counts only 2 s after the server answered the first (a slow answer cannot cause a second count), or immediately after a different code |
| Misread EAN-13 with a wrong check digit | Rejected on the device; scanning continues; no request |
| QR contains `https://evil.example/login` or `tel:0900…` | "Unsupported code" shown as text; nothing opened, dialled or fetched |
| QR from our host for another tenant's order | Allow-list passes; the API answers `404`; "not available" |
| Screenshot of one ticket QR shown at two gates | First scan admits; the second gets `409 TICKET_ALREADY_USED` with the first gate and time |
| Scan sent, response lost on weak warehouse Wi-Fi | Resent with the same `ScanId`; the server counts it once |
| Dark storeroom, no detection for 10 s | Torch and manual-entry hints appear; the session stays open |
| Hardware scanner on an Arabic layout types `٦٢٢٣...` or Arabic letters | Digits normalised; letters rejected with the layout hint; nothing sent |
| Old rows: products with barcodes saved with spaces or leading apostrophes from an Excel import | The server compares a trimmed, normalised barcode; a cleanup backfill fixes the stored values |
| Data at 100×: a picker scans 1,500 items an hour, 200 pickers at once (about 85 scans/s) | Camera kept mounted, no photo capture; each scan is one small POST checked by a `(TenantId, Barcode)` unique index lookup; responses render in the running list without re-mounting the camera |
| Twice / parallel: two pickers scan the last unit of the same pick task | The server's conditional update lets one pass; the other gets `409 OVER_PICK` and is told to recount |

## Example — Standard, Expo SDK 58 (`expo-camera`)

```tsx
import { CameraView, type BarcodeScanningResult } from "expo-camera"
import { useIsFocused } from "expo-router"
import { useCallback, useRef, useState } from "react"
import * as Haptics from "expo-haptics"

export function IsValidGtin(Code: string) {
  if (!/^(\d{8}|\d{12}|\d{13})$/.test(Code)) return false
  const Digits = Code.split("").map(Number)
  const Check = Digits.pop()!
  const Sum = Digits.reverse().reduce((S, D, I) => S + D * (I % 2 === 0 ? 3 : 1), 0)
  return (10 - (Sum % 10)) % 10 === Check
}

export function ClassifyScan(R: BarcodeScanningResult): { Kind: "Product"; Code: string } | { Kind: "Link"; Url: string } | null {
  const Data = R.data.trim()
  if (R.type === "qr") return ParseLink(Data) ? { Kind: "Link", Url: Data } : null
  if (R.type === "code128") return /^[\x21-\x7e]{1,64}$/.test(Data) ? { Kind: "Product", Code: Data } : null
  return IsValidGtin(Data) ? { Kind: "Product", Code: Data } : null
}

export function ScanScreen({ TaskId }: { TaskId: string }) {
  const IsFocused = useIsFocused()
  const [Torch, SetTorch] = useState(false)
  const Busy = useRef(false)
  const Last = useRef({ Value: "", At: 0 })

  const OnScanned = useCallback(async (R: BarcodeScanningResult) => {
    if (Busy.current) return
    if (R.data === Last.current.Value && Date.now() - Last.current.At < 2_000) return
    Last.current = { Value: R.data, At: Date.now() }
    const Scan = ClassifyScan(R)
    if (!Scan) return ShowScanResult({ Status: "Unsupported" })
    Busy.current = true
    try {
      if (Scan.Kind === "Link") return void OpenLink(Scan.Url)
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      ShowScanResult(await SubmitScan({ TaskId, Barcode: Scan.Code, ScanId: NewIdempotencyKey() }))
    } finally {
      Last.current = { Value: R.data, At: Date.now() }
      Busy.current = false
    }
  }, [TaskId])

  return (
    <CameraView
      style={{ flex: 1 }}
      facing="back"
      active={IsFocused}
      enableTorch={Torch}
      barcodeScannerSettings={{ barcodeTypes: ["ean13", "ean8", "upc_a", "code128", "qr"] }}
      onBarcodeScanned={OnScanned}
    />
  )
}
```

`SubmitScan` posts through `ApiFetch` and queues the scan with its `ScanId` when offline; the server answers `422 UNKNOWN_BARCODE`, `422 WRONG_ITEM` or `409 OVER_PICK` per `domains/logistics/warehouse-picking.md`, which `ShowScanResult` renders with the reason. `OpenLink` is the deep-link handler from `mobile/push-deep-links.md`, so a QR link follows the same allow-list, auth and `404` rules as any other link. iOS may report a UPC-A as a 13-digit EAN with a leading `0`, so the server compares GTINs left-padded to 14 digits. The torch button and manual entry field sit on top of the camera view. Typechecked with `tsc --strict` against `expo-camera` 58.0 (`CameraView` props `active`, `enableTorch`, `barcodeScannerSettings`, `onBarcodeScanned`), `expo-haptics` and `expo-router`'s `useIsFocused`; `IsValidGtin` was run against known valid and corrupted EAN-13 and UPC-A codes.

Other stacks: `react-native-vision-camera` with its code scanner when the project already uses it; Flutter `mobile_scanner` with the same lock and validation; Zebra DataWedge intents instead of keyboard wedge on managed fleets.

## Verify

- [ ] `[M]` Hold one barcode in view for 10 s: one scan recorded.
- [ ] `[M]` Scan a QR pointing to an outside site: nothing opens, "unsupported code" shows.
- [ ] `[M]` Leave the scan screen: the camera indicator turns off.
- [ ] `[S]` Cut the network mid-scan and retry: the server shows one movement for that `ScanId`.
- [ ] `[S]` A hardware scanner on an Arabic layout produces the layout hint, not a wrong lookup.
- [ ] `[A]` A gate device in airplane mode admits a valid ticket once and rejects a forged one.

## Pitfalls

- **No scan lock** → the same item counted many times per second → ref lock plus same-value cooldown.
- **`Linking.openURL(scan.data)`** → phishing pages and premium-rate calls from a sticker → allow-list or plain text.
- **Price or quantity encoded in the code and trusted** → anyone can print a cheaper label → server lookup.
- **Camera left active on other screens** → battery drain and the privacy indicator stays on → `active` follows focus.

## Related

`backend/files/barcode-qr-generation.md` · `domains/logistics/warehouse-picking.md` · `domains/booking/events-ticketing-seats.md` · `domains/commerce/product-variants-skus.md` · `mobile/push-deep-links.md` · `mobile/permission-prompts.md` · `mobile/api-client-mobile.md`
