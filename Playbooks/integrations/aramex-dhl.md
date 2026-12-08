# Aramex and DHL

- **Situation:** international or Gulf shipping with Aramex or DHL Express from Egypt: creating shipments and AWBs through their APIs, "the API said 200 but no shipment was created", tracking by polling or DHL's push subscription, DHL's tracking quota of a few hundred calls a day, customs data for exports, test credentials that behave differently from live.
- **Skip when:** local Egyptian delivery with Bosta (`integrations/bosta-shipping.md`) or labels made by hand on the carrier portal. Carrier-neutral label lifecycle: `domains/logistics/carrier-labels.md`; tracking state rules: `domains/logistics/tracking-status.md`.
- **Decision:** each carrier is an adapter behind the carrier port; a carrier response is successful only when its own error flag says so (Aramex returns `HasErrors` and notifications inside a normal HTTP response), our shipment id goes in the carrier's reference field, labels are stored at creation, and tracking is a polling job that spends a per-carrier daily call budget on non-final shipments by priority instead of polling everything. Endpoints, quotas and field names below were checked where the carriers' public pages allowed in late 2026; much of it sits in account-specific manuals, so confirm with the client's carrier account manager and the current docs. Names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One carrier, a few international shipments a day, labels created on demand |
| Standard | Production: reference mapping, budgeted tracking, customs data, rate quotes, error mapping |
| Advanced | Both carriers plus local ones, carrier choice by rules, invoice and duty reconciliation |

## Rules

### Minimum — always, never cut

- Aramex Shipping Services API: credentials travel in a `ClientInfo` block (user name, password, account number, account PIN and the account entity and country fields listed in Aramex's manual), stored in the connection's secrets and never logged; the request and response logs redact the whole block.
- An Aramex call is successful only when `HasErrors` is false; otherwise the `Notifications` (code and message) are mapped to our errors. Never treat HTTP `200` alone as success.
- Our `Shipments.Id` goes in the carrier's reference field (Aramex `Reference1` on the shipment; DHL's customer reference fields); the AWB or tracking number is stored as text, unique per `(Carrier, TrackingNumber)`.
- DHL Express (MyDHL API, REST): HTTP Basic auth with the API user and password DHL issues to the client's Express account; test and production use different base paths (`https://express.api.dhl.com/mydhlapi/test` and `https://express.api.dhl.com/mydhlapi` per DHL's portal), so the connection's mode chooses the path.
- Labels and commercial invoices returned as files at creation are stored in private storage right away (`backend/files/uploads.md`); reprints never call the carrier.
- Shipments are created from a committed `Shipments` row by a job; an ambiguous failure is resolved by a lookup by reference or a review queue, never a blind second create (`domains/logistics/carrier-labels.md`).

### Standard — adds

- DHL offers a Shipment Tracking Unified Push API (subscription, access on request): use it where granted, with the same verify-record-enqueue webhook handler. Otherwise, and for Aramex, a polling job per carrier reads non-final shipments by priority (out for delivery and customs holds first, then older than 24 h silent), at most once per shipment per window, and stops at final states.
- DHL Shipment Tracking (Unified) API, `https://api-eu.dhl.com/track/shipments` with the key in the `DHL-API-Key` header, starts at 250 calls per day and at most one call every 5 seconds per DHL's portal, a tier DHL calls unsuitable for production; higher quotas are granted per use case on request. The job keeps a daily counter per API key and leaves 10% for on-demand "track now" clicks; `429` stops the run until the next window.
- The DHL Express test environment also has a small daily cap (500 service calls per the MyDHL docs at the time of writing): CI uses recorded fixtures (`quality/testability/mocking-providers.md`), not the carrier.
- Customs for exports: every line has an HS code, description in English, quantity, unit value and currency, country of origin; declared value comes from our order lines in minor units, formatted per the carrier; the Incoterm (`DAP` receiver pays duties, `DDP` shipper pays) is chosen per order and shown to the customer.
- Weights and dimensions in the carrier's units with dimensional weight computed as the carrier's contract states; the rate quote is stored with the shipment and compared with the invoice later.
- Carrier timestamps carry their own offsets or local times at the scan location: store them in UTC with the original string beside them (`backend/data/time-zones.md`).
- Map carrier event codes through an explicit table per carrier; unknown codes go to `IntegrationIssues`.
- Phone numbers and addresses are converted in the adapter (E.164, Latin script where the carrier requires it, transliteration reviewed for Arabic names).

### Advanced — adds

- Carrier choice by rules (destination, weight, price from the stored quote, current health) with one adapter per carrier.
- Carrier invoices matched per AWB to the stored quote; duty and tax bills for `DDP` matched to orders (`domains/fintech/reconciliation.md`).
- A tracking aggregator is considered only when the polling budget cannot cover the volume (`architecture/build-vs-buy.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Aramex answers HTTP `200` with `HasErrors: true` and a notification about the address | Shipment `Failed` with the mapped code, shown to staff; no retry (validation error) |
| Aramex call times out after creating the AWB | The retry looks the shipment up by `Reference1` if the API offers it, else the shipment goes to review; no second AWB |
| DHL tracking quota exhausted at 15:00 | Job stops with `429`, resumes next window; "track now" uses the reserved 10%; the customer page shows the last known event with its time |
| 3,000 open DHL shipments, 250 calls a day | Priority order: out for delivery, customs hold, oldest silent; each shipment is polled at least every few days; the owner is told the quota needs an upgrade |
| Export line without an HS code | `400 VALIDATION_FAILED` before calling the carrier; no paid label for a shipment customs would stop |
| Declared value `"1250.5"` USD | Formatted from minor units `125050` with 2 decimals; never computed with floats |
| Scan event `2026-03-27T10:00:00+03:00` from Riyadh | Stored as `07:00Z` with the original string; Cairo display uses `DayBounds` |
| Test credentials used against the production path | Auth fails → `PROVIDER_CONFIG_INVALID`, connection `NeedsAttention`; no retry storm |
| Staff of tenant A request the label of tenant B's shipment | `404`; no carrier call |
| Data at 100×: 50k international shipments a month | Creation jobs at carrier-safe concurrency; tracking needs an upgraded quota or the carrier's bulk tracking; polling reads due shipments from a partial index `("ConnectionId", "NextPollAt") WHERE "Status" NOT IN ('Delivered', 'Cancelled', 'Returned')`, with the status list written as literals in the query so a prepared (generic) plan still matches the index |
| Twice / parallel: the create job runs twice after a worker crash | `singletonKey = ShipmentId` on an `exclusive` queue plus the guarded `Requested → Creating` update: one carrier call |

## Example — Standard, TypeScript

```ts
const AramexResult = z.object({
  HasErrors: z.boolean(),
  Notifications: z.array(z.object({ Code: z.string().max(50), Message: z.string().max(500) })).max(50).nullable().optional(),
}).passthrough()

export function CheckAramex<T>(Raw: unknown, Schema: z.ZodType<T>): T {
  const Base = AramexResult.safeParse(Raw)
  if (!Base.success) throw new AppError("PROVIDER_BAD_RESPONSE", 502, { Provider: "Aramex" })
  if (Base.data.HasErrors) throw new CarrierValidationError(MapAramexCodes(Base.data.Notifications ?? []))
  const Parsed = Schema.safeParse(Raw)
  if (!Parsed.success) throw new AppError("PROVIDER_BAD_RESPONSE", 502, { Provider: "Aramex" })
  return Parsed.data
}

export async function PollDhlTracking(TenantId: string, ConnectionId: string) {
  const Budget = await TakeDailyBudget(ConnectionId, "DhlTracking", 0.9)
  if (Budget <= 0) return
  const Due = await db.select({ Id: Shipments.Id, TrackingNumber: Shipments.TrackingNumber }).from(Shipments)
    .where(and(eq(Shipments.TenantId, TenantId), eq(Shipments.ConnectionId, ConnectionId), lte(Shipments.NextPollAt, new Date()),
      sql`${Shipments.Status} NOT IN ('Delivered', 'Cancelled', 'Returned')`))
    .orderBy(asc(Shipments.PollPriority), asc(Shipments.NextPollAt)).limit(Budget)
  for (const [I, S] of Due.entries()) {
    await Boss.send("Dhl.TrackOne", { TenantId, ShipmentId: S.Id }, { startAfter: I * 5 })
  }
}
```

`TakeDailyBudget` atomically reserves the calls left for today on the connection (90% for the poller, the rest for on-demand) with a conditional `UPDATE … WHERE "Used" + $n <= "Limit"`; jobs are spaced 5 seconds apart by `startAfter` and the `Dhl.TrackOne` queue runs with concurrency 1, respecting DHL's per-call spacing; the status list is a literal because PostgreSQL cannot match a partial index against bound parameters in a generic plan (checked on PG16). `CarrierValidationError` is not retried by the create job (`domains/logistics/carrier-labels.md`). `MapAramexCodes` turns notification codes into our codes; unknown codes keep the carrier's message for staff.

Other stacks: Aramex also offers SOAP endpoints; the same `HasErrors` rule applies to the SOAP response.

## Verify

- [ ] `[M]` A recorded Aramex response with `HasErrors: true` and HTTP 200 marks the shipment failed with the mapped code.
- [ ] `[M]` Reprinting a DHL label makes no carrier call.
- [ ] `[S]` With a daily limit of 250, the poller never sends more than 225 calls and on-demand tracking still works.
- [ ] `[S]` An export without HS codes is refused before any carrier call.
- [ ] `[A]` A month of carrier invoices matches the stored quotes, differences listed per AWB.

## Pitfalls

- **Checking only the HTTP status** → silent failures recorded as created shipments → the carrier's error flag.
- **Polling every open shipment every hour** → the DHL quota is gone by mid-morning → priority and a daily budget.
- **Running CI against the carrier's test environment** → the daily test cap blocks the team → recorded fixtures.

## Related

`domains/logistics/carrier-labels.md` · `domains/logistics/tracking-status.md` · `domains/commerce/shipping.md` · `backend/reliability/outbound-calls.md` · `quality/testability/mocking-providers.md` · `integrations/per-tenant-connections-credentials.md` · `backend/data/time-zones.md`
