# Driver and courier app

- **Situation:** the mobile app our own drivers or couriers use: today's jobs, accept or reject, picked up / on the way / delivered / failed, navigation to the customer, calling the customer, collecting cash (COD), photo or OTP proof, working in basements and villages with no signal, cheap Android phones, "the driver marked it delivered from home", "the status went back to on the way".
- **Skip when:** deliveries go to a third-party courier and we only track its status (`domains/commerce/shipping.md`). The server rules are in their own files: assignment (`domains/logistics/delivery-assignment.md`), statuses (`domains/logistics/tracking-status.md`), proof (`domains/logistics/proof-of-delivery.md`), cash (`domains/logistics/cod-settlement.md`), driver eligibility (`domains/logistics/fleet-drivers.md`), GPS (`mobile/background-location.md`).
- **Decision:** the driver app is a thin, offline-first client of those server rules: it shows only the jobs assigned to the signed-in driver, offers only the next allowed statuses, records each action as a queued event with a client event id, device time and the last GPS fix, and sends it through the offline outbox (`mobile/offline-sync.md`); the server decides the status by rank, checks proof, cash and location, and may reject. Customer details are visible only while the job is active, navigation is handed to Google Maps or Waze by URL, and cash amounts come from the server, never typed totals. Screen layout and status names follow the project; server authority and the privacy window are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A few drivers: job list, status buttons, proof photo, navigation handoff, works on weak signal |
| Standard | A real fleet: offline queue, accept with timeout, COD entry, privacy window, shift online/offline, location only on shift |
| Advanced | Large fleets: multi-drop routes, masked calling, fraud signals (distance, speed, timing), device and battery health reporting |

## Rules

### Minimum — always, never cut

- The job list is `GET /driver/jobs` for the session's driver only, paged; a job id that is not assigned to this driver returns `404`, so a changed id in the app shows nothing.
- Status buttons show only the next allowed transitions; the server re-checks every transition and answers `409 DELIVERY_FINAL` or applies by rank (`domains/logistics/tracking-status.md`); the app never sets a status locally without the queued event.
- Each action carries `ClientEventId` (generated when tapped, reused on retry), `OccurredAt` (device time) and the last GPS fix with accuracy; the server stores `OccurredAt` and `ReceivedAt`, clamps an `OccurredAt` more than 5 minutes in the future to `ReceivedAt`, and orders history by it (`domains/logistics/tracking-status.md`).
- `Delivered` needs the proof the delivery's policy requires (OTP, photo, signature), checked on the server (`domains/logistics/proof-of-delivery.md`); `Failed` needs a reason code from a fixed list.
- Cash: the app shows the amount to collect from the server; the driver confirms or enters what was actually collected (digits normalised, minor units), and the server writes the ledger entry (`domains/logistics/cod-settlement.md`). The app never computes a total.
- Customer phone and full address are visible only from `PickedUp` until the job is final plus a short grace (default 2 hours), then hidden from the app and its cache; screenshots are not blocked but nothing is cached after the window.
- Navigation opens Google Maps or Waze through their HTTPS URLs with validated coordinates; the app never builds a URL from free text in the order.

### Standard — adds

- Every action goes through the offline outbox: buttons work with no signal, show "pending" until the server confirms, and show "rejected" with the reason if the server refuses (for example a cancelled order).
- Offers: an offered job shows a countdown (default 60 s); accept and reject are guarded updates on the server (`domains/logistics/delivery-assignment.md`), and an expired offer returns `409 OFFER_EXPIRED` (shown as "expired or taken by another driver").
- Going online opens a shift and starts location tracking; going offline ends both (`mobile/background-location.md`). The app cannot go online if the server says the driver is not eligible (documents, suspension).
- Calling the customer uses the phone dialer with the number from the server, or a masked number when the owner pays for one; chat goes through the app (`domains/messaging/in-app-chat.md`), never the driver's personal WhatsApp by default.
- Proof photos are compressed on the device (long edge 1600 px, JPEG ~0.7), uploaded in the background with retry, and linked to the event by id, so a slow upload never blocks the status (`backend/files/uploads.md`).
- The app is built for a 3 GB Android in the sun: large buttons (at least 56 dp), high contrast, Arabic first, one-hand use, works in battery saver.

### Advanced — adds

- Multi-drop routes: the server orders the stops; the driver can reorder only when the owner allows it, and the order is recorded.
- Fraud signals on the server: `Delivered` more than 300 m from the drop-off pin with good accuracy, impossible speed between events, or many deliveries in a minute are flagged for review, not blocked.
- Device health on each sync: battery level, build, pending queue size, last GPS time; dispatch sees drivers whose phones stopped reporting.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Driver taps "Delivered" in a basement with no signal | Event queued with proof; screen shows "pending"; sent when the signal returns; server uses rank so a late "OutForDelivery" cannot move it back |
| Order cancelled by the customer before pickup while the driver drives to the store | Next sync returns the job as `Cancelled`; the queued `PickedUp` is rejected with `409 DELIVERY_FINAL` and shown as rejected; the job leaves the list. After `PickedUp` a delivery cannot be cancelled; it ends `Failed` or `ReturnedToHub` |
| Two taps on "Picked up" | Same button disabled after the first tap; the event is queued once; a retry reuses the `ClientEventId` |
| Driver edits the app to call `/driver/jobs/<other driver's job>` | `404`; nothing returned or changed |
| Driver marks delivered 4 km from the customer | Accepted if the proof is valid, flagged for review with the distance (Advanced); never silently trusted, never blocked by GPS alone |
| COD order of 1,250 EGP, customer pays 1,000 | Driver enters 1,000 and a reason; where the owner allows partial collection the server records `100000` minor units collected, the order keeps a 250 EGP unpaid balance and the driver is not short (`domains/logistics/cod-settlement.md`) |
| Job finished yesterday | Customer phone and address no longer shown or cached on the phone |
| Phone clock set to tomorrow | Server clamps `OccurredAt` to `ReceivedAt` (more than 5 minutes ahead) and keeps both; history and reports use the clamped value |
| Coordinates in the order are `0,0` or text like `javascript:` | Validation fails; navigation button disabled with "location missing"; dispatcher alerted |
| Data at 100×: 2,000 drivers, 60 events each per day, peak at 1 p.m. | Events batched by the outbox (up to 100 per request); job list paged by `(TenantId, DriverId, Status)` index; GPS points batched separately; no per-tap round trip blocks the UI |
| Twice / parallel: the driver's old phone and new phone both send events for one job | Both pass session checks if both are signed in; the server applies by rank and `ClientEventId`, so duplicates are no-ops; signing in on a new phone can revoke the old session if the owner chose one device per driver |

## Example — Standard, Expo + TypeScript

```ts
import { Linking } from "react-native"
import * as Crypto from "expo-crypto"

type TDeliveryStatus = "PickedUp" | "OutForDelivery" | "Arrived" | "Delivered" | "Failed"
const NEXT: Record<string, TDeliveryStatus[]> = {
  Assigned: ["PickedUp"],
  PickedUp: ["OutForDelivery"],
  OutForDelivery: ["Arrived", "Failed"],
  Arrived: ["Delivered", "Failed"],
  Failed: ["OutForDelivery"],
}

export const AllowedNext = (Current: string): TDeliveryStatus[] => NEXT[Current] ?? []

export async function RecordStatus(DeliveryId: string, Current: string, Status: TDeliveryStatus, Extra: { ReasonCode?: string; ProofId?: string } = {}) {
  if (!AllowedNext(Current).includes(Status)) return false
  const Fix = await Location.LastFix()
  const ClientEventId = Crypto.randomUUID()
  await Outbox.Enqueue({
    MutationId: ClientEventId,
    Type: "DeliveryStatus",
    Payload: { DeliveryId, Status, ClientEventId, OccurredAt: new Date().toISOString(), Lat: Fix?.Lat, Lng: Fix?.Lng, AccuracyM: Fix?.AccuracyM, ...Extra },
  })
  return true
}

export async function OpenNavigation(Lat: number, Lng: number, App: "Google" | "Waze") {
  if (!Number.isFinite(Lat) || !Number.isFinite(Lng) || Math.abs(Lat) > 90 || Math.abs(Lng) > 180) return false
  const Dest = `${Lat.toFixed(6)},${Lng.toFixed(6)}`
  const Url = App === "Waze"
    ? `https://waze.com/ul?ll=${encodeURIComponent(Dest)}&navigate=yes`
    : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(Dest)}&travelmode=driving`
  await Linking.openURL(Url)
  return true
}
```

Typechecked with React Native 0.81 and `expo-crypto` 15 (`Outbox` is the offline queue of `mobile/offline-sync.md`, `Location.LastFix` reads the last point recorded by the tracking task). The transition table is the app's copy of the server's, used only to choose which buttons to show; the server's `DeliveryStatus` handler validates the payload (UUIDs, coordinates in range, reason code from the list) and applies it as `domains/logistics/tracking-status.md` shows. The status button is disabled from tap until `RecordStatus` resolves.

Other stacks: Flutter with the same outbox (drift) and `url_launcher` for navigation; a native Android app for fleets that need a foreground service the whole shift.

## Verify

- [ ] `[M]` Requesting another driver's job id returns `404`.
- [ ] `[M]` `Delivered` without the required proof is rejected by the server and shown as rejected.
- [ ] `[S]` Airplane mode: pick up, deliver with photo, reconnect: the server shows both events once, in order.
- [ ] `[S]` A job cancelled before pickup: its queued `PickedUp` comes back as rejected with `DELIVERY_FINAL`.
- [ ] `[S]` The customer's phone is not visible the day after delivery.
- [ ] `[A]` A delivery marked 4 km from the pin appears in the review list.

## Pitfalls

- **Status set locally and synced as "current status"** → late events move deliveries backwards → queued events applied by rank on the server.
- **Totals computed in the app** → wrong cash expectations and disputes → server amounts and ledger.
- **Customer data cached forever** → drivers keep a phone book of customers → privacy window and cache wipe.
- **Proof upload blocking the status** → drivers wait at the door on 2G → upload in the background, link by id.

## Related

`domains/logistics/tracking-status.md` · `domains/logistics/delivery-assignment.md` · `domains/logistics/proof-of-delivery.md` · `domains/logistics/cod-settlement.md` · `domains/logistics/fleet-drivers.md` · `mobile/background-location.md` · `mobile/offline-sync.md` · `mobile/poor-network-handling.md`
