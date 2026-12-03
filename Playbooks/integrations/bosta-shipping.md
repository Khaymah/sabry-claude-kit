# Bosta shipping

- **Situation:** shipping with Bosta in Egypt: creating deliveries from our orders, AWB printing, "the status on Bosta doesn't match ours", Bosta webhook states and exception reasons (NDR), cash on delivery collected by Bosta, return and exchange orders, "the address was rejected", the API key stopped working.
- **Skip when:** another carrier (`integrations/aramex-dhl.md`), or orders are uploaded to Bosta's dashboard by hand. Carrier-neutral label lifecycle: `domains/logistics/carrier-labels.md`; fees, status ranks and COD rules: `domains/commerce/shipping.md`, `domains/logistics/tracking-status.md`.
- **Decision:** Bosta is one carrier adapter behind the carrier port: deliveries are created from committed `Shipments` rows with `businessReference` = our shipment id and a validated Bosta address (city plus district id from Bosta's own lists), webhooks are authenticated by a per-connection secret header we configure in Bosta (Bosta does not sign them), deduplicated on `(trackingNumber, state, timeStamp)`, mapped from Bosta's numeric `state` per delivery `type` to our statuses by rank, and anything touching COD money is confirmed by reading the delivery back. Field names and codes were read from Bosta's docs in late 2026: confirm in the current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One Bosta account, deliver orders (type 10), webhook status updates |
| Standard | Production: address validation from district lists, NDR handling, returns and exchanges, COD reconciliation |
| Advanced | Several Bosta accounts or business locations, bulk creation runs, failover to another carrier |

## Rules

### Minimum — always, never cut

- API key from the Bosta dashboard (generated after an OTP, shown once) sent as `Authorization: <key>` to `https://app.bosta.co/api/v2/…`; use a Read/Write key (no delete) for the integration and store it in the connection's secrets.
- Create with `POST /api/v2/deliveries?apiVersion=1` after the `Shipments` row is committed; `type` 10 (deliver), 15 (cash collection), 25 (customer return pickup), 30 (exchange); `businessReference` = our `Shipments.Id`; `dropOffAddress` for 10 and 30, `pickupAddress` for 15 and 25.
- Addresses use Bosta's lists: `city` plus `districtId` (or `cityId` plus `districtName`), `firstLine` longer than 5 characters. Cache `GET /api/v2/cities/getAllDistricts?countryId=…` daily and refuse a district whose `dropOffAvailability` (or `pickupAvailability` for pickups) is false before calling Bosta.
- Phones are converted from our E.164 to the format Bosta expects in the adapter (`domains/egypt/phone-numbers.md`).
- Webhooks: configure the URL with a custom authorization header name and value in Bosta's dashboard (or `webhookUrl` plus `webhookCustomHeaders` per delivery); the value is a random per-connection secret compared in constant time. Missing or wrong → `401`. The URL carries the connection id, never the secret.
- Webhooks fire on state changes only, not on creation: the creation response is our source for the tracking number.
- `trackingNumber` is stored as text (it arrives as a number in samples), unique per `(Carrier, TrackingNumber)`; `businessReference` in the webhook must belong to this connection's tenant.

### Standard — adds

- Dedupe key: `<trackingNumber>:<state>:<timeStamp>` in `ProcessedWebhooks`; `timeStamp` is epoch milliseconds of the change and orders events by real time, not arrival.
- Map `(type, state)` to our status through an explicit table: the webhook `type` is a string (`SEND`, `EXCHANGE`, `CUSTOMER_RETURN_PICKUP`, `RTO`, `SIGN_AND_RETURN`, `FXF_SEND`) and a code can mean a different step per type (41 on `SEND` is out with the courier; on `RTO` the parcel is coming back to us). Codes in the docs include 10 pickup requested, 20 route assigned, 21 picked up from business, 24 received at warehouse, 30 in transit between hubs, 41 picked up, 45 delivered, 46 returned to business, 47 exception, 48 terminated, 49 cancelled, 60 returned to stock, 100 lost, 101 damaged, 102 investigation, 103 awaiting your action, 104 archived, 105 on hold. Unknown codes go to `IntegrationIssues`, never to a default status.
- Exceptions (`state` 47) carry `exceptionCode` and `exceptionReason` (forward codes 1–14, return codes 20–30, plus 100/101): map each code from Bosta's current list to an action; address or phone problems open a task to contact the customer and update the address through Bosta, refusals and out-of-coverage start the return path (`domains/logistics/reverse-logistics.md`).
- `cod` is reported on the delivered state; the job reads the delivery back (`GET` by tracking number) and compares the collected amount with our expected COD in minor units before writing a COD receivable; a mismatch is flagged.
- `allowToOpenPackage: true` requires `deliveryImages` with 1–10 product photo URLs (an `ALLOW_TO_OPEN_THE_PACKAGE` entry; error 2150 otherwise); prepaid parts go in `escrowInfo.amountToBeCollected` and are part of `cod`, not added to it.
- `deliveryPromiseDate` is a `DD-MM-YYYY` date with no time zone: store it as a Cairo calendar date (`backend/data/time-zones.md`).
- After an ambiguous create failure, look the delivery up by our `businessReference` if Bosta's search offers it (check the API reference); otherwise stop and send the shipment to review (`domains/logistics/carrier-labels.md`).
- No public rate limits found in the docs: at most 5 concurrent calls per connection, backoff on `429` and `5xx`.

### Advanced — adds

- Bulk creation (`POST /api/v2/deliveries/bulk?apiVersion=1`) for large runs, with per-item results mapped back by `businessReference`; error 1061 means some items failed and must be retried individually.
- Several business locations: `businessLocationId` from our warehouse mapping.
- COD settlement statements from Bosta matched per tracking number (`domains/fintech/reconciliation.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Webhook without our custom header, or with a wrong value | `401`; a security event with the connection id; no row |
| Same state change delivered twice | Same `trackingNumber:state:timeStamp` → no-op `200` |
| `state` 24 (warehouse) arrives after 45 (delivered) | Stored as an event; current status does not move backwards (rank rule) |
| `state` 41 on a deliver order versus on an RTO | Mapped by `(type, state)`: out for delivery versus returning to us |
| Unknown `state` 106 | `IntegrationIssues` `UNKNOWN_STATE`, alert; status unchanged until mapped |
| District not served for drop-off | Refused before calling Bosta: `400 SHIPPING_ZONE_UNSERVED` (default code); the order can choose another carrier |
| Delivered with `cod` 450 while we expected 500 EGP | Receivable recorded as 450 after the read-back, mismatch flagged for staff; the order is not marked fully paid |
| Webhook names a `businessReference` of another tenant's shipment | Lookup with the connection's tenant finds nothing → anomaly, `200`, no change |
| Exception whose code Bosta lists as an address problem | Customer-contact task created once per delivery and attempt (`numberOfAttempts`), not once per duplicate webhook |
| Data at 100×: 30k deliveries in a sale week, 6 state changes each | About 180k webhooks; handler does one header compare, one insert, one enqueue; events table indexed `(TenantId, ShipmentId, OccurredAt)` |
| Twice / parallel: create job retried after a timeout | Lookup by reference first, or review queue; never a blind second create |

## Example — Standard, Bun + Hono + Drizzle

```ts
const BostaStatus = new Map<string, TShipmentStatus>([
  ["SEND:10", "Created"], ["SEND:21", "PickedUp"], ["SEND:24", "AtHub"], ["SEND:30", "InTransit"], ["SEND:41", "OutForDelivery"],
  ["SEND:45", "Delivered"], ["SEND:47", "Exception"], ["SEND:49", "Cancelled"], ["RTO:41", "Returning"], ["RTO:46", "Returned"],
])

const BostaWebhook = z.object({
  trackingNumber: z.union([z.string().max(32), z.number().int().nonnegative()]).transform(String),
  state: z.number().int().min(0).max(999),
  type: z.string().max(40),
  timeStamp: z.number().int().positive(),
  businessReference: z.string().max(64).optional(),
  exceptionCode: z.number().int().optional(),
  cod: z.number().nonnegative().optional(),
}).passthrough()

BostaRoutes.post("/webhooks/bosta/:ConnectionId", bodyLimit({ maxSize: 64 * 1024 }), async (C) => {
  const ConnectionId = C.req.param("ConnectionId")
  if (!z.uuid().safeParse(ConnectionId).success) return C.body(null, 404)
  const Conn = await FindActiveConnection("Bosta", ConnectionId)
  if (!Conn) return C.body(null, 404)
  const Given = Buffer.from(C.req.header(Conn.Config.WebhookHeaderName) ?? "")
  const Expected = Buffer.from(Conn.Secrets.WebhookHeaderValue)
  if (Given.length !== Expected.length || !timingSafeEqual(Given, Expected)) throw new AppError("WEBHOOK_SIGNATURE_INVALID", 401)
  const Event = BostaWebhook.safeParse(await C.req.json().catch(() => null))
  if (!Event.success) return C.body(null, 200)
  const E = Event.data
  const [Row] = await db.insert(ProcessedWebhooks)
    .values({ Provider: "Bosta", ConnectionId, TenantId: Conn.TenantId, EventId: `${E.trackingNumber}:${E.state}:${E.timeStamp}`, Status: "Received" })
    .onConflictDoNothing().returning({ Id: ProcessedWebhooks.Id })
  if (Row) await Boss.send("Bosta.Apply", { WebhookId: Row.Id })
  return C.body(null, 200)
})
```

The job maps `${type}:${state}` through `BostaStatus` (the table is longer in a real project; unknown keys are quarantined), loads the shipment by `businessReference` with the connection's tenant, appends a `DeliveryEvents` row at `timeStamp` and moves the status forward by rank (`domains/logistics/tracking-status.md`). A malformed body after a valid header is recorded as a dead letter by the full handler (`security/incoming-webhook-verification.md`), shortened here. `cod` is never trusted from the webhook alone. Bosta's documented webhook source IPs can be allow-listed at Nginx on top of the header.

## Verify

- [ ] `[M]` A webhook without the configured header returns 401 and writes nothing.
- [ ] `[M]` An address in a district with `dropOffAvailability: false` is refused before any Bosta call.
- [ ] `[S]` Replaying a day's webhooks in shuffled order ends with the same statuses as in order.
- [ ] `[S]` A delivered webhook with a different `cod` flags a mismatch after the read-back.
- [ ] `[A]` A bulk run with 3 invalid items creates the rest and lists the 3 with their errors.

## Pitfalls

- **Treating Bosta webhooks as signed** → anyone with the URL can mark orders delivered → secret header plus read-back for money.
- **Mapping `state` without `type`** → returns shown as "out for delivery" to the customer → `(type, state)` map.
- **Free-text addresses** → creation errors and wrong hubs → city and district ids from Bosta's lists.

## Related

`domains/logistics/carrier-labels.md` · `domains/commerce/shipping.md` · `domains/logistics/tracking-status.md` · `domains/logistics/reverse-logistics.md` · `security/incoming-webhook-verification.md` · `integrations/per-tenant-connections-credentials.md` · `domains/egypt/addresses-governorates.md`
