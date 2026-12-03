# Hubs, line haul and manifests

- **Situation:** sorting hubs, moving parcels between cities (Cairo to Alexandria, Upper Egypt line haul), bags or cages with seals, trip manifests, scanning in and out at every hub, "the parcel is lost between hubs", "the truck arrived with 498 of 500", parcels sorted to the wrong city, "مين معاه الشحنة دلوقتي", hub dwell time.
- **Skip when:** one hub and our drivers deliver straight from it (custody is the driver assignment of `domains/logistics/delivery-assignment.md`); a third-party courier moves the parcels (`domains/commerce/shipping.md`). Picking inside a warehouse is `domains/logistics/warehouse-picking.md`.
- **Decision:** every parcel is always in exactly one custody (a hub, a bag, a trip, a driver, a locker), held in one `ParcelCustody` row per parcel that moves only by a guarded update on a receiver's scan newer than the current one, with every scan kept append-only in `ParcelScans`; a manifest is the closed list of bags and parcels fixed at dispatch with its seal numbers, and arrival is a set-based reconciliation that writes explicit `Missing`, `Extra` and `Missort` exception rows. Scans never change the delivery status except where `domains/logistics/tracking-status.md` already says so. Names and codes are defaults when the project has none; one custody per parcel, the tenant filter and server-side scan validation stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two hubs, parcels scanned in and out, a printed manifest per trip |
| Standard | Several hubs, bags with seals, manifests reconciled on arrival, exceptions with owners |
| Advanced | Sort plans by route code, cut-off times per line, COD and declared-value caps per vehicle, dwell-time SLAs |

## Rules

### Minimum — always, never cut

- Custody changes on the receiver's scan, never on the giver's: until the next holder scans it, the parcel stays with the last holder, so every gap has a name. An unscanned hand-off is a discipline breach shown on the hub report.
- `ParcelCustody(DeliveryId PK, TenantId, HolderType, HolderId, Since, Version)`; a scan moves it with `UPDATE … WHERE "DeliveryId" = $d AND "TenantId" = $t AND "Since" < $ScannedAt`, so a late offline scan is stored in history and never rewinds custody; moves that depend on where the parcel is now (into a bag, onto a trip) also guard the expected `HolderType` and `HolderId`.
- `ParcelScans(TenantId, DeliveryId, ScanType, HubId, HolderType, HolderId, ManifestId, DeviceId, ClientScanId, ScannedAt, ReceivedAt, UserId, Result)` is insert-only with unique `(TenantId, DeviceId, ClientScanId)`: a re-sent offline batch is a no-op.
- The server validates every scan: barcode format and check digit, parcel of the caller's tenant (`404 PARCEL_NOT_FOUND` otherwise, the same as unknown), scanner device registered to the hub, user scoped to that hub (`backend/auth/scoped-access.md`), `ScannedAt` not more than 5 min in the future (clamped as in tracking-status).
- Hub scans of a parcel in a final state are stored with `Result = 'AfterFinal'` and open a `ScanAfterFinal` exception; they never reopen the delivery.
- The tracking page shows hub milestones ("arrived at Alexandria hub") from scans; the delivery `Status` stays `PickedUp` through line haul.

### Standard — adds

- Bags: `Bags(Id, Code, OriginHubId, DestHubId, SealNo, Status)` moving `Open → Sealed → InTransit → Received → Opened` by guarded updates; adding to a bag that is not `Open` → `409 BAG_SEALED`; a parcel whose next hub differs from the bag's destination → `409 WRONG_ROUTE` before it goes in (the scanner beeps).
- Dispatch closes a manifest in one transaction: guarded `Open → Dispatched`, snapshot of `ManifestItems(ManifestId, DeliveryId, BagId)`, `ParcelCount`, `CodTotalMinor`, `DeclaredValueMinor`, seal numbers, vehicle and line-haul driver, custody of every item moved to the trip, `Number` from `NextNumber(Tx, TenantId, "Manifest", Year)` taken last.
- Arrival: the receiving hub enters the seal numbers first; a mismatch or broken seal opens `SealMismatch`, alerts security and forces a parcel-level count of the whole trip.
- Reconciliation is one set-based statement per kind after unloading: manifested but not scanned → `Missing`; scanned on this unload but not manifested → `Extra` (accepted into the hub's custody, routed back); scanned at a hub that is not its next hub → `Missort`. Exceptions are rows `ParcelExceptions(DeliveryId, Kind, ManifestId, OpenedAt, ResolvedAt, OwnerId)` with one open row per `(TenantId, DeliveryId, Kind)` (partial unique index `WHERE "ResolvedAt" IS NULL`).
- `Missing` waits a grace window (default 24 h: it may come on the next trip or sit in another bag); then it becomes a `Lost` investigation that feeds `domains/logistics/shipment-insurance-claims.md`. Nobody marks a delivery delivered or returned to make a count match.
- A hub inbound scan of a `Failed` parcel ends the driver's assignment (`domains/logistics/delivery-attempts-rescheduling.md`); with `ReturnDue` it sets `ReturnedToHub` through the tracking-status transaction.
- End of shift: any parcel still in a driver's custody that is not out for delivery alerts the hub supervisor; parcels with collected cash follow `domains/logistics/cod-settlement.md`.

### Advanced — adds

- Route codes are computed at induction from the destination zone (`domains/logistics/zones-pricing.md`) and printed on the label (`domains/logistics/carrier-labels.md`), so sorting is a lookup, not a decision on the floor.
- Cut-off per line haul in Cairo time (stored `timestamptz` per trip, `backend/data/time-zones.md`); a parcel scanned after it rolls to the next trip and its `PromisedBy` is re-evaluated, not silently missed.
- A trip may not dispatch over the vehicle's `CodTotalMinor` or declared-value cap (insurance terms): `409 TRIP_VALUE_CAP`, split the load.
- Dwell time per hub (inbound scan to outbound scan) feeds `domains/logistics/courier-performance-kpis.md`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Trip manifested with 500 parcels, 498 scanned at unload | Two `Missing` rows; the trip shows 498/500; after 24 h unresolved they become `Lost` investigations; delivery status unchanged |
| A parcel not on the manifest comes off the truck | Accepted into the hub's custody, `Extra` row, routed to its real next hub; the origin hub's loading scan record is reviewed |
| Seal number on arrival differs from the one at dispatch | `SealMismatch`, full parcel-level count, security alerted; the trip cannot reach `Reconciled` without a supervisor note |
| Offline scanner syncs a 10:00 scan at 14:00, after the parcel moved on at 12:00 | Scan stored; `Since < ScannedAt` fails, custody stays where the 12:00 scan put it |
| Parcel already `Delivered` scanned at a hub | Stored as `AfterFinal`, `ScanAfterFinal` exception for review (wrong label or a second parcel with the same barcode) |
| Barcode of another tenant, or a random string | `404 PARCEL_NOT_FOUND`, nothing about the parcel returned; repeated misses from one device are rate limited and logged |
| Parcel to Tanta scanned into a bag for Assiut | `409 WRONG_ROUTE`; not added; the scanner shows the right bag |
| Parcel arrives after the 22:00 Cairo cut-off | Joins the next trip; `PromisedBy` check runs; the customer is told before the promise breaks |
| Data at 100×: 20k scans an hour per hub at peak (about 6/s), 200M scans a year | Each scan is one insert plus one primary-key guarded update; `ParcelScans` stays one table with the plain unique `(TenantId, DeviceId, ClientScanId)` (a monthly partition would force `ScannedAt` into that key, and a clamped time differs on each resend), a BRIN index on `ScannedAt`, and rows older than the retention moved out in batches; reconciliation is two anti-join statements per trip, never a loop over parcels |
| Twice / parallel: two scanners put the same parcel into two bags in the same second | A bag-in scan is guarded on the expected holder (`"HolderType" = 'Hub' AND "HolderId" = $Hub`); the first moves it into its bag, the second matches no row and answers `409 CUSTODY_CHANGED`; the parcel sits in one bag |
| Twice / parallel: "dispatch trip" clicked twice | Guarded `Open → Dispatched`; the second gets `409 MANIFEST_NOT_OPEN`; one snapshot, one number |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function ReconcileManifest(Ctx: TCtx, ManifestId: string, Now: Date) {
  RequirePermission(Ctx, "Hub.Reconcile")
  return db.transaction(async (Tx) => {
    const [M] = await Tx.update(Manifests).set({ Status: "Reconciled", ReconciledAt: Now, ReconciledBy: Ctx.UserId })
      .where(and(eq(Manifests.Id, ManifestId), eq(Manifests.TenantId, Ctx.TenantId), inArray(Manifests.ToHubId, Ctx.HubIds), eq(Manifests.Status, "Arrived")))
      .returning({ Id: Manifests.Id, ToHubId: Manifests.ToHubId })
    if (!M) throw new AppError("MANIFEST_NOT_ARRIVED", 409)
    const Missing = await Tx.execute(sql`
      INSERT INTO "ParcelExceptions" ("TenantId", "DeliveryId", "Kind", "ManifestId", "OpenedAt")
      SELECT ${Ctx.TenantId}::uuid, MI."DeliveryId", 'Missing', ${M.Id}::uuid, ${Now.toISOString()}::timestamptz FROM "ManifestItems" MI
      WHERE MI."TenantId" = ${Ctx.TenantId} AND MI."ManifestId" = ${M.Id}
        AND NOT EXISTS (SELECT 1 FROM "ParcelScans" S WHERE S."TenantId" = ${Ctx.TenantId} AND S."ManifestId" = ${M.Id}
          AND S."DeliveryId" = MI."DeliveryId" AND S."ScanType" = 'Unload')
      ON CONFLICT ("TenantId", "DeliveryId", "Kind") WHERE "ResolvedAt" IS NULL DO NOTHING`)
    const Extra = await Tx.execute(sql`
      INSERT INTO "ParcelExceptions" ("TenantId", "DeliveryId", "Kind", "ManifestId", "OpenedAt")
      SELECT DISTINCT ${Ctx.TenantId}::uuid, S."DeliveryId", 'Extra', ${M.Id}::uuid, ${Now.toISOString()}::timestamptz FROM "ParcelScans" S
      WHERE S."TenantId" = ${Ctx.TenantId} AND S."ManifestId" = ${M.Id} AND S."ScanType" = 'Unload'
        AND NOT EXISTS (SELECT 1 FROM "ManifestItems" MI WHERE MI."TenantId" = ${Ctx.TenantId} AND MI."ManifestId" = ${M.Id} AND MI."DeliveryId" = S."DeliveryId")
      ON CONFLICT ("TenantId", "DeliveryId", "Kind") WHERE "ResolvedAt" IS NULL DO NOTHING`)
    await EnqueueMany(Tx, Ctx.TenantId, [{ Name: "EscalateMissingParcels", Data: { ManifestId: M.Id }, StartAfterSeconds: 86_400, DedupeKey: `Escalate:${M.Id}` }])
    return { MissingCount: Missing.count, ExtraCount: Extra.count }
  })
}
```

The partial unique index `ParcelExceptions ("TenantId", "DeliveryId", "Kind") WHERE "ResolvedAt" IS NULL` makes a re-run harmless; `ParcelScans (TenantId, ManifestId, DeliveryId)` and the primary key of `ManifestItems (ManifestId, DeliveryId)` keep both anti-joins index-only at 5,000 parcels per trip. `EscalateMissingParcels` runs after the 24 h grace window and opens `Lost` cases. The casts matter: under `SELECT DISTINCT` an untyped parameter resolves to `text` and the insert fails, and the postgres driver throws on a JS `Date` inside a raw `sql` template, hence `toISOString()` with `::timestamptz`. Both statements were run twice through drizzle-orm 0.45 on postgres-js against PostgreSQL 16 (2 `Missing`, 1 `Extra`, then nothing; `execute` returns the row `count`).

Other stacks: the reconciliation is plain SQL; keep it set-based and idempotent.

## Verify

- [ ] `[M]` A scan with a `ScannedAt` older than the current custody `Since` leaves custody unchanged and adds a history row.
- [ ] `[M]` Re-sending a batch of 200 scans creates no new rows.
- [ ] `[S]` A trip with 2 parcels not unloaded and 1 extra gives exactly 2 `Missing` and 1 `Extra`; running reconcile again adds none.
- [ ] `[S]` Adding a parcel to a sealed bag returns `409 BAG_SEALED`.
- [ ] `[A]` A parcel scanned after the line cut-off is on the next trip's manifest, with its promise re-checked.

## Pitfalls

- **Custody moved on the sender's "loaded" tap** → parcels vanish between hubs with nobody accountable → receiver scan moves custody.
- **Adding `InTransit` or `AtHub` delivery statuses** → rank guard and courier mappings break → custody is its own table, milestones from scans.
- **Reconciling by looping over manifest items in JS** → thousands of queries per trip → two anti-join statements.
- **Marking missing parcels delivered to close the count** → COD and claims become unprovable → `Missing` exceptions with owners.

## Related

`domains/logistics/tracking-status.md` · `domains/logistics/delivery-attempts-rescheduling.md` · `domains/logistics/carrier-labels.md` · `domains/logistics/shipment-insurance-claims.md` · `backend/data/ids-and-numbers.md` · `backend/auth/scoped-access.md` · `mobile/camera-barcode-scan.md` · `backend/data/partitioning-time-series.md`
