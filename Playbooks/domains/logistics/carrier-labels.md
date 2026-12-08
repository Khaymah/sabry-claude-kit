# Carrier labels

- **Situation:** creating shipments and printing labels (AWB) with third-party carriers (Bosta, Aramex, Mylerz, J&T, DHL), label creation failed or timed out, retrying without creating two shipments, cancelling a label, several carriers behind one interface, tracking webhooks or polling per carrier.
- **Skip when:** only fees and status webhooks matter and labels are made by hand on the carrier's portal: `domains/commerce/shipping.md` covers fees, status mapping and COD; this file adds the label lifecycle and the carrier adapter.
- **Decision:** a `Shipments` row is committed as `Requested` before calling the carrier, the call carries our shipment id as the carrier reference, and a job drives it to `LabelCreated` with retries; an ambiguous failure (timeout, 5xx) is resolved by looking the reference up at the carrier before any new create, so one parcel never gets two paid labels.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One carrier, label created on demand, stored PDF |
| Standard | Job-based creation with retries, cancellation, label reprint, webhook plus polling fallback |
| Advanced | Several carriers behind one adapter, automatic carrier choice, bulk label runs, carrier outage failover |

## Rules

### Minimum — always, never cut

- Commit `Shipments(Id, OrderId, PackageId, Carrier, Status = 'Requested')` before the outbound call; never call the carrier inside the database transaction (`backend/reliability/outbound-calls.md`).
- One active shipment per order package: partial unique index `(TenantId, PackageId) WHERE "Status" NOT IN ('Cancelled', 'Failed')`.
- Send our `Shipments.Id` as the carrier's reference or idempotency field (an order with several packages has several shipments, so it replaces the `OrderId` reference of `domains/commerce/shipping.md`; a project that already sends `OrderId` with one shipment per order keeps it); store the carrier's tracking number in a unique `(Carrier, TrackingNumber)` column.
- Label files are fetched once and stored in private storage (`backend/files/uploads.md`); reprints serve the stored file, they never create a new label.
- Carrier API keys live in secrets per tenant (`security/secrets.md`), never in the shipment row, logs or error bodies; carrier error messages are stored after stripping auth headers and the address payload.
- Every query and UPDATE on `Shipments` carries `TenantId`; create, cancel and reprint check the staff permission on the server, and a shipment or package id of another tenant → 404. Labels download through a short-lived signed URL minted after that check.

### Standard — adds

- Creation runs in a job (`backend/reliability/background-jobs.md`) with `singletonKey = ShipmentId` on a queue created with `policy: "exclusive"` (on the default `standard` policy pg-boss ignores the key); retry policy 5 attempts with backoff for timeouts, 5xx and 429.
- Before retrying after an ambiguous failure, call the carrier's lookup-by-reference; if found, adopt that tracking number instead of creating again. If the carrier has no lookup, stop after the first ambiguous failure and send it to a review queue.
- Carrier 4xx validation errors (bad phone, unserved area, weight over limit) are not retried: status `Failed` with the carrier's message mapped to our error code, shown to staff to fix the address and request again.
- Cancelling: allowed until the carrier reports pickup; call the carrier's void, then mark `Cancelled`; a void that fails leaves the shipment `CancelRequested` for a retry job, never `Cancelled` with a live label.
- Each carrier is an adapter with the same interface (`CreateShipment`, `GetByReference`, `Void`, `GetLabel`, `ParseWebhook`, `MapStatus`); core code never branches on the carrier name.
- Tracking: webhooks as in `domains/commerce/shipping.md`; carriers without webhooks, and shipments silent for 24 h, are polled by a job in pages.
- Address data sent to the carrier is the order's snapshot, with phone in the carrier's required format converted from E.164 in the adapter.

### Advanced — adds

- Carrier choice by rules (zone, weight, COD support, price, current health); a carrier with an error rate over a threshold in the last 15 minutes is skipped by a circuit breaker.
- Bulk runs: one job per shipment, a run row with counts; the run's PDF merges stored labels and is built only after all are `LabelCreated` or `Failed`.
- Carrier invoices are matched per tracking number to our expected fee; differences go to `domains/fintech/reconciliation.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Carrier times out after 30 s; the label was actually created | Retry calls lookup-by-reference, finds the tracking number, stores it; no second label |
| Carrier returns 500 on create, lookup finds nothing | Create again with the same reference; carriers that dedupe on reference return the same shipment |
| Carrier returns 422 "invalid phone" | No retry; `Failed` with mapped code `CARRIER_INVALID_PHONE` (default; keep the project's); staff edit and request a new shipment |
| Staff click "create label" twice | Partial unique index rejects the second active shipment; the API returns the existing one |
| Cancel requested after the courier picked up the parcel | `409 SHIPMENT_PICKED_UP`; return flow instead (`domains/logistics/reverse-logistics.md`) |
| Void call fails | `CancelRequested`, retried by a job; order not released for another label until void succeeds or staff override with a reason |
| Label PDF URL from the carrier expires after 24 h | Already stored at creation; reprint reads our copy |
| Webhook arrives before our job stored the tracking number | Event stored as orphan by tracking number; matched when the job writes it (`domains/commerce/shipping.md`) |
| Carrier down for an hour during a sale | Jobs back off; with Advanced failover, unpicked shipments switch carrier only if no label exists at the first |
| Staff of tenant A requests `/shipments/:id/label` with tenant B's id | `404`; no carrier call, no signed URL |
| Data at 100×: 50k labels in a morning run (≈14/s for an hour) | One job per shipment, queue concurrency set below the carrier's rate limit (e.g. 10 in flight); run progress from one `COUNT … GROUP BY "Status"` on index `(TenantId, RunId, Status)`, never one request creating all labels; polling reads silent shipments by partial index `(Carrier, LastEventAt) WHERE "Status" NOT IN ('Delivered', 'Cancelled', 'Failed')` |
| Twice / parallel: the create job runs again after a worker crash, or is enqueued twice | `singletonKey = ShipmentId` keeps one job active; the rerun finds `Creating`, looks the reference up at the carrier first, and adopts the label if it exists |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CreateLabelJob(TenantId: string, ShipmentId: string) {
  const [S] = await db.update(Shipments).set({ Status: "Creating", Attempts: sql`${Shipments.Attempts} + 1` })
    .where(and(eq(Shipments.Id, ShipmentId), eq(Shipments.TenantId, TenantId), inArray(Shipments.Status, ["Requested", "Creating"]))).returning()
  if (!S) return
  const Carrier = Carriers[S.Carrier]
  if (S.Attempts > 1) {
    const Found = await Carrier.GetByReference(S.TenantId, S.Id)
    if (Found) return StoreLabel(S, Found)
  }
  try {
    const Created = await Carrier.CreateShipment(S.TenantId, { Reference: S.Id, Address: S.AddressSnapshot, Parcel: S.Parcel, CodMinor: S.CodAmountMinor })
    await StoreLabel(S, Created)
  } catch (Err) {
    if (Err instanceof CarrierValidationError) {
      await db.update(Shipments).set({ Status: "Failed", FailureCode: Err.Code }).where(and(eq(Shipments.Id, S.Id), eq(Shipments.TenantId, S.TenantId)))
      return
    }
    throw Err
  }
}

async function StoreLabel(S: TShipment, Created: TCarrierShipment) {
  const FileId = await SaveLabelFile(S.TenantId, S.Id, await Carriers[S.Carrier].GetLabel(S.TenantId, Created.TrackingNumber))
  await db.update(Shipments).set({ Status: "LabelCreated", TrackingNumber: Created.TrackingNumber, LabelFileId: FileId })
    .where(and(eq(Shipments.Id, S.Id), eq(Shipments.TenantId, S.TenantId), eq(Shipments.Status, "Creating")))
}
```

Rethrowing lets the queue retry with backoff; the next attempt looks the reference up first. `Creating` is included in the guard so a crashed attempt can resume; `singletonKey` keeps two workers apart.

Other stacks: the same three moves in any queue: commit first, look up before re-creating, do not retry 4xx.

## Verify

- [ ] `[M]` A simulated timeout after the carrier created the label ends with one tracking number and one label.
- [ ] `[M]` Reprinting a label makes no carrier call.
- [ ] `[S]` A carrier 4xx is not retried and shows the mapped error.
- [ ] `[S]` Cancelling after pickup is refused; a failed void leaves `CancelRequested`.
- [ ] `[A]` With one carrier's breaker open, new shipments go to the next carrier by rule.

## Pitfalls

- **Calling the carrier, then inserting the shipment** → a crash between them leaves a paid label we don't know about → commit `Requested` first.
- **Blind retry of create** → duplicate labels and double carrier fees → look up by reference.
- **Hotlinking the carrier's label URL** → reprints break after it expires → store the file.

## Related

`domains/commerce/shipping.md` · `backend/reliability/outbound-calls.md` · `backend/reliability/background-jobs.md` · `backend/reliability/idempotency.md` · `backend/files/uploads.md` · `domains/fintech/reconciliation.md` · `domains/logistics/warehouse-picking.md`
