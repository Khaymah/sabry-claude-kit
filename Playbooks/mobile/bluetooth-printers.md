# Bluetooth printers from the phone or tablet

- **Situation:** printing receipts, kitchen tickets, delivery slips or labels from a React Native app to a Bluetooth thermal printer (58/80 mm), "the printer works on Android but not on iPhone", pairing and remembering the printer, "it printed twice" or "nothing printed but the app said done", paper out, slow printing of Arabic receipts, several phones sharing one printer.
- **Skip when:** what the receipt contains, numbering, copies and Arabic rendering as a raster image: `domains/restaurants/receipts.md`. A printer on the branch LAN or a cloud print service: send over the network instead, same job rules.
- **Decision:** the app prints a stored, immutable job (bytes rendered from the server's receipt snapshot, raster for Arabic) through one serial queue per printer: connect, send in MTU-sized chunks with pacing, disconnect; each job has an id and a status (`Queued`, `Sending`, `Sent`, `Failed`, `Unknown`), a job that failed mid-send becomes `Unknown` and is never auto-retried, and every reprint goes through the reprint path that stamps it as a copy. iOS supports BLE printers only (classic Bluetooth SPP needs an MFi printer), so the printer model is chosen per platform before purchase. The project's printer SDK and models win; no silent auto-retry and the copy stamp are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One device, one printer: saved printer, serial queue, job status, manual "print again" as a copy |
| Standard | Shops and delivery teams: permissions per Android version, chunking and pacing, paper-out handling, printer per station |
| Advanced | Many stations or kitchen routing: printer health reporting, network fallback, per-printer templates and widths |

## Rules

### Minimum — always, never cut

- Print from stored content only: the job bytes come from the order's snapshot (`domains/restaurants/receipts.md`), never from editable screen state; a job id is created once and kept with the order.
- One serial queue per printer in the app; two jobs never interleave bytes on the same connection.
- A failure before any byte was sent is `Failed` and may retry automatically once; a failure after bytes were sent is `Unknown`: the user is asked "did it print?", and printing again goes through the reprint path (stamped copy, counted, permission-checked on the server).
- The printer is saved per device and per station (Android MAC address or BLE peripheral id; iOS peripheral identifiers differ per phone, so iOS stores its own); a wrong saved printer is changed in settings, never by printing to the first device found.
- Printing never blocks closing the sale: the order is saved first (on the server, or in the local outbox of an offline POS, `domains/restaurants/offline-pos.md`), then printed; a printer problem leaves a "not printed" badge on the order with a print button.
- The app never sends printer commands assembled from user text without escaping: item names go through the rendering step (raster or encoded text), so a name containing raw ESC/POS bytes cannot cut paper or open the drawer.

### Standard — adds

- Permissions: Android 12+ asks `BLUETOOTH_SCAN` (declared `neverForLocation`) and `BLUETOOTH_CONNECT` at the moment of pairing; Android 11 and older need location permission for scanning; iOS needs `NSBluetoothAlwaysUsageDescription` in Arabic and English. Denial shows how to enable it, never a crash.
- Scanning filters by the printer's service UUID or name prefix and stops after 10 s; the picker shows signal strength and name, not a raw list of every nearby device.
- BLE writes are chunked to `MTU − 3` bytes (request MTU 185 on Android; iOS negotiates its own) with a short pause between chunks; classic SPP printers on Android take larger chunks. A 576-dot-wide raster receipt is about 72 bytes per line, so keep receipts compact and send raster in bands.
- Connect per job and disconnect after (cheap printers accept one connection at a time); a busy printer is retried with backoff for up to 30 s before the job becomes `Failed`.
- Where the printer supports real-time status (`DLE EOT`), check paper and cover before sending and show "paper out" instead of losing the job.
- Which printer prints what is configured per station on the server (station routing of `domains/restaurants/kitchen-tickets.md`), so a new tablet picks up the right routing after sign-in; the Bluetooth address itself stays on the device.

### Advanced — adds

- Each device reports printer health (last success, last error code, battery where reported) on sync; a station whose printer failed three jobs in a row raises a manager alert.
- Network (LAN, port 9100) fallback for the same job when the Bluetooth printer is unreachable, if the branch has one.
- Templates per printer width (384 / 576 dots) and per kind (receipt, kitchen ticket, label) chosen on the server.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer's iPhone with a cheap classic-Bluetooth printer | Not supported by iOS; app explains and lists supported BLE models; the sale still completes and can be printed from an Android device or the web |
| Connection drops halfway through a receipt | Job marked `Unknown`; user asked "did it print?"; "no" sends a stamped copy through the reprint path, never a silent second original |
| Paper runs out before a job starts | Status check reports paper out; job stays `Queued` with a clear message; prints after the roll is changed |
| Two waiters' phones print to the same kitchen printer at once | Each phone's queue connects, prints, disconnects; the printer accepts one; the other retries with backoff for up to 30 s, then `Failed` with "printer busy" |
| Bluetooth permission denied on Android 14 | Settings screen explains and links to app settings; orders keep working with "not printed" badges |
| Item name contains raw control bytes (`\x1B\x70\x00` to open the drawer) | Rendered as text in the raster image; no command reaches the printer |
| Attacker: a modified app calls the reprint endpoint for another tenant's order | Server reprint endpoint filters by tenant → `404`; reprints need the permission and are audited |
| Arabic receipt of 60 lines at 576 dots over BLE | About 130 KB of raster (60 lines × ~30 dot rows × 72 bytes); at a typical 5–10 KB/s BLE rate that is 13–26 s, sent in bands with a progress bar; the fix is a compact template (fewer lines, 384-dot width, smaller line height), never a retry |
| Data at 100×: a branch with 20 tablets and 4 printers at lunch peak (300 tickets/hour) | Per-printer serial queues, connect-print-disconnect, kitchen tickets routed by station config; no tablet holds a printer connection open |
| Twice / parallel: the cashier taps "print" twice quickly | The second tap finds the job already `Queued`/`Sending` and does nothing; a later tap is a stamped reprint |

## Example — Standard, React Native + `react-native-ble-plx`

```ts
import { BleManager, type Device } from "react-native-ble-plx"

type TPrinter = { DeviceId: string; ServiceUuid: string; CharacteristicUuid: string }
type TPrintJob = { Id: string; Bytes: Uint8Array }

const Ble = new BleManager()
let Queue: Promise<unknown> = Promise.resolve()
const InFlight = new Set<string>()

const ToBase64 = (Chunk: Uint8Array) => btoa(String.fromCharCode(...Chunk))
const Sleep = (Ms: number) => new Promise((R) => setTimeout(R, Ms))

export function Print(Printer: TPrinter, Job: TPrintJob) {
  if (InFlight.has(Job.Id)) return Promise.resolve()
  InFlight.add(Job.Id)
  const Run = Queue.then(() => SendJob(Printer, Job)).finally(() => InFlight.delete(Job.Id))
  Queue = Run.catch(() => undefined)
  return Run
}

async function SendJob(Printer: TPrinter, Job: TPrintJob) {
  let Device: Device | null = null
  let Started = false
  try {
    Device = await Ble.connectToDevice(Printer.DeviceId, { requestMTU: 185, timeout: 8_000 })
    await Device.discoverAllServicesAndCharacteristics()
    const ChunkSize = Math.max(20, Math.min(Device.mtu - 3, 180))
    await LocalDb.MarkJob(Job.Id, "Sending")
    for (let Offset = 0; Offset < Job.Bytes.length; Offset += ChunkSize) {
      Started = true
      await Device.writeCharacteristicWithoutResponseForService(Printer.ServiceUuid, Printer.CharacteristicUuid, ToBase64(Job.Bytes.subarray(Offset, Offset + ChunkSize)))
      await Sleep(15)
    }
    await LocalDb.MarkJob(Job.Id, "Sent")
  } catch (Err) {
    await LocalDb.MarkJob(Job.Id, Started ? "Unknown" : "Failed", Err instanceof Error ? Err.message.slice(0, 200) : "PRINT_ERROR")
    throw Err
  } finally {
    if (Device) await Ble.cancelDeviceConnection(Device.id).catch(() => undefined)
  }
}
```

Typechecked against `react-native-ble-plx` 3.5 (React Native 0.81; `btoa` is built into Hermes). `InFlight` makes a second tap on a queued or sending job a no-op; the caller checks the stored status first, so a job already `Sent` or `Unknown` is printed again only through the reprint path. `LocalDb.MarkJob` persists the status so a restart shows `Unknown` jobs. The example holds one app-wide queue, which also serialises jobs to different printers; per-printer queues are a `Map` of the same chain. `Sent` means the bytes left the phone, not that paper came out; the status check (`DLE EOT`) narrows that gap where supported. Printer service and characteristic UUIDs come from the model's documentation and are stored with the saved printer.

Other stacks: classic SPP on Android via `react-native-bluetooth-classic`; vendor SDKs (Sunmi, Xprinter) through their native modules; Flutter `flutter_blue_plus` for BLE.

## Verify

- [ ] `[M]` Turning the printer off mid-job marks the job `Unknown` and offers a stamped copy, never a second original.
- [ ] `[M]` Closing a sale with the printer off still saves the order with a "not printed" badge.
- [ ] `[S]` Fresh install on Android 12+ asks Bluetooth permissions only when pairing; denial leaves the app usable.
- [ ] `[S]` Two devices printing to one printer both finish within 30 s or report "printer busy".
- [ ] `[A]` A printer failing three jobs in a row raises the station alert.

## Pitfalls

- **Auto-retrying a half-sent job** → duplicate kitchen tickets, double cooking → `Unknown` and ask.
- **Buying classic-Bluetooth printers for an iPhone team** → cannot connect at all → BLE or MFi models, tested before purchase.
- **Holding the connection open** → other devices locked out → connect, print, disconnect.
- **Printing before the server saved the order** → paper receipts for orders that do not exist → save first, then print.

## Related

`domains/restaurants/receipts.md` · `domains/restaurants/kitchen-tickets.md` · `domains/restaurants/offline-pos.md` · `mobile/kiosk-tablets.md` · `backend/data/audit-log.md`
