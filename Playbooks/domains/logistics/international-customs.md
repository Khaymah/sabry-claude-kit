# International shipments and customs

- **Situation:** cross-border shipments into or out of Egypt, commercial invoice and packing list, HS codes, the Advance Cargo Information (ACI) and ACID number on Nafeza, the customs broker (مخلص جمركي), "the shipment is held at customs", duties and taxes paid by the receiver (DAP) or the shipper (DDP), restricted items needing a permit (wireless devices, medicines, food), storage days at the port or airport, "الشحنة واقفة في الجمارك".
- **Skip when:** domestic delivery only; the carrier clears and bills duties itself and we only show its status (`integrations/aramex-dhl.md` covers sending export customs data to the carrier). Job costing of the forwarder is `domains/logistics/freight-forwarding.md`; the importer's landed cost is `domains/accounting/landed-cost.md`.
- **Decision:** customs is its own case per shipment (`CustomsEntries`) with its own guarded status (`DocsPending → ReadyToSubmit → Submitted → Held | Assessed → Released`, or `Seized`, `Abandoned`, `Returned`), lines with HS codes and values taken from the order, and a document checklist generated from dated requirement rows; the delivery cannot be assigned for last mile until the entry is `Released`, and duties come only from the broker's assessment document, never computed as fact. Every regulatory value (requirements, thresholds, rates, deadlines) is a dated row confirmed with the licensed customs broker; the delivery state machine, the tenant filter and values derived from the order stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few export or import shipments; documents uploaded and tracked by hand with the broker |
| Standard | Customs entries with lines, document checklists, holds with storage deadlines, duty collection before delivery |
| Advanced | E-commerce imports at volume (consolidated manifests), restricted-item screening at checkout, broker integrations, duty estimates shown at checkout |

## Rules

### Minimum — always, never cut

- Lines `CustomsLines(EntryId, HsCode, DescriptionEn, Quantity, UnitValueMinor, Currency, OriginCountry, NetGrams)` are built from the order lines (`backend/data/money.md`); the declared value is never typed lower than the order: under-declaring is the shipper's legal risk and ours.
- HS code: digits only, at least 6 (the international part), national digits per the broker's tariff; descriptions in English, specific ("cotton men's T-shirts"), 10–200 chars; vague words from a blocklist row ("gift", "samples", "parts", "goods") → `400 VALIDATION_FAILED` with `Details` per line.
- Country of origin is ISO 3166 alpha-2; quantities in integer units and grams; values in minor units with currency; conversion uses a dated rate row whose source the broker names (customs applies its own announced rate: the assessment governs).
- Documents (`CommercialInvoice`, `PackingList`, `CertificateOfOrigin`, permits) are private uploads (`backend/files/uploads.md`); consignee national ID or tax number is personal data, encrypted and masked (`security/personal-data.md`, `domains/egypt/national-id.md`).
- Every query and UPDATE carries `TenantId`; a merchant sees only his entries; another merchant's or tenant's entry → `404`.

### Standard — adds

- `DocumentRequirements(Direction, Mode, HsPrefix, Kind, EffectiveFrom, EffectiveTo, ConfirmedBy)` produce the checklist per entry; `DocsPending → ReadyToSubmit` is a guarded update that runs only when no required document is missing and every line validates; otherwise `409 CUSTOMS_DOCS_MISSING` listing the kinds.
- Sea imports into Egypt need the ACID number from the importer's ACI filing on Nafeza before shipping (in force for sea freight since 2021; whether and how it applies to air or a given shipment: confirm with the broker); booking an import without it → `409 CUSTOMS_ACID_REQUIRED`.
- Restricted items are rows (HS prefix or category → required permit kind, e.g. NTRA approval for wireless devices, EDA for medicines, NFSA for food; confirm with the broker); a match adds the permit to the checklist and flags the order at checkout.
- `Held` stores the reason and `StorageFreeUntil`; a timer (`backend/workflows/sla-timers.md`) alerts 2 days before storage charges start and before the abandonment deadline (a dated row from the broker).
- The broker's assessment is a document plus `DutyAssessedMinor`, `VatAssessedMinor` and fees; estimates shown earlier are labelled "estimate" and never posted to accounts.
- Who pays: `DDP` bills the shipper or merchant; `DAP` makes the consignee pay before last-mile dispatch, by payment link or as a separate `Duties` line collected at the door (`domains/logistics/cod-settlement.md`), never merged into the goods' COD amount. Duties we pay on someone's behalf are disbursements, not our revenue (confirm treatment with the owner's accountant).
- Last-mile assignment for an import is blocked until `Released`: the assignment guard of `domains/logistics/delivery-assignment.md` adds `NOT EXISTS` an entry not `Released`, answering `409 CUSTOMS_NOT_RELEASED`. The delivery status meanwhile stays `Unassigned`; customs milestones show on tracking from the entry.

### Advanced — adds

- Consolidated e-commerce imports arrive as a manifest file of thousands of parcels: imported with `backend/files/idempotent-imports.md` keyed by the master air waybill, one entry per parcel or per consolidation as the broker files it.
- Checkout screening: restricted categories and destination rules block or warn before payment; duty estimates use dated rate rows and say "estimate".
- Broker integrations (email or portal exports) are adapters; nothing from a broker's message changes an entry without a person or a verified document.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Line description "gift" or HS code `6109` (4 digits) | `400 VALIDATION_FAILED` with `Details` for `Lines.0.DescriptionEn` and `Lines.0.HsCode` |
| Order total 1,250.00 USD, merchant tries to declare 300.00 | Refused; declared value is derived from the order lines; a lower value needs a documented reason (discount, sample) approved by a manager |
| Phone chargers with Bluetooth in an import | Restricted-item row adds the NTRA permit to the checklist; `ReadyToSubmit` blocked until it is uploaded |
| Sea import booked without an ACID number | `409 CUSTOMS_ACID_REQUIRED`; nothing is sent to the carrier |
| Shipment held for a missing certificate of origin, free storage until 2026-04-10 | `Held` with reason; alerts on 2026-04-08; storage charges estimated daily after the 10th as `Estimated` lines |
| Assessed duties 4,300.00 on a DAP shipment | Consignee gets a payment link; last-mile assignment stays blocked (`409 CUSTOMS_NOT_RELEASED`) until paid and `Released` |
| Consignee refuses to pay duties | Entry follows the broker's path (return or abandon) by its deadline; the merchant is told; the delivery never goes out |
| Customs rate differs from our rate on the declaration date | The assessment amounts govern; the difference is recorded on the entry, never re-computed backwards |
| Merchant B opens merchant A's customs entry | `404` from the tenant- and merchant-filtered lookup |
| Data at 100×: 10k import parcels a day in consolidated manifests | Manifest import chunked (500 rows per transaction), requirement rows cached per effective date, the readiness check one set-based `NOT EXISTS` per entry, not a query per document kind |
| Twice / parallel: the broker's assessment uploaded twice, or two staff mark the entry submitted | Assessment unique per `(TenantId, EntryId, AssessmentRef)`; status changes are guarded, the second gets `409 CUSTOMS_STATUS_CONFLICT` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const HsCode = /^\d{6,12}$/

export async function MarkReadyToSubmit(Ctx: TCtx, EntryId: string, Today: string) {
  RequirePermission(Ctx, "Customs.Prepare")
  return db.transaction(async (Tx) => {
    const [E] = await Tx.select({ Id: CustomsEntries.Id, Direction: CustomsEntries.Direction, Mode: CustomsEntries.Mode, Status: CustomsEntries.Status }).from(CustomsEntries)
      .where(and(eq(CustomsEntries.Id, EntryId), eq(CustomsEntries.TenantId, Ctx.TenantId))).for("update")
    if (!E) throw new AppError("CUSTOMS_ENTRY_NOT_FOUND", 404)
    if (E.Status !== "DocsPending") throw new AppError("CUSTOMS_STATUS_CONFLICT", 409)
    const Lines = await Tx.select({ HsCode: CustomsLines.HsCode, DescriptionEn: CustomsLines.DescriptionEn }).from(CustomsLines)
      .where(and(eq(CustomsLines.TenantId, Ctx.TenantId), eq(CustomsLines.EntryId, E.Id)))
    const Vague = new Set(["gift", "gifts", "samples", "parts", "goods", "items"])
    const Details = Lines.flatMap((L, I) => [
      ...(HsCode.test(L.HsCode) ? [] : [{ Field: `Lines.${I}.HsCode`, Code: "invalid" }]),
      ...(L.DescriptionEn.length >= 10 && !Vague.has(L.DescriptionEn.trim().toLowerCase()) ? [] : [{ Field: `Lines.${I}.DescriptionEn`, Code: "too_vague" }]),
    ])
    if (Lines.length === 0 || Details.length) throw new AppError("VALIDATION_FAILED", 400, Details.length ? Details : [{ Field: "Lines", Code: "required" }])
    const Missing = await Tx.execute<{ Kind: string }>(sql`
      SELECT DISTINCT R."Kind" FROM "DocumentRequirements" R
      WHERE R."TenantId" = ${Ctx.TenantId} AND R."Direction" = ${E.Direction} AND R."Mode" = ${E.Mode}
        AND R."EffectiveFrom" <= ${Today}::date AND (R."EffectiveTo" IS NULL OR R."EffectiveTo" > ${Today}::date)
        AND (R."HsPrefix" IS NULL OR EXISTS (SELECT 1 FROM "CustomsLines" L WHERE L."TenantId" = ${Ctx.TenantId} AND L."EntryId" = ${E.Id} AND L."HsCode" LIKE R."HsPrefix" || '%'))
        AND NOT EXISTS (SELECT 1 FROM "CustomsDocuments" D WHERE D."TenantId" = ${Ctx.TenantId} AND D."EntryId" = ${E.Id} AND D."Kind" = R."Kind" AND D."Status" = 'Accepted')`)
    if (Missing.length) throw new AppError("CUSTOMS_DOCS_MISSING", 409, { Kinds: Missing.map((M) => M.Kind) })
    const [Ready] = await Tx.update(CustomsEntries).set({ Status: "ReadyToSubmit" })
      .where(and(eq(CustomsEntries.Id, E.Id), eq(CustomsEntries.TenantId, Ctx.TenantId), eq(CustomsEntries.Status, "DocsPending"))).returning()
    await Enqueue(Tx, Ctx.TenantId, "NotifyBroker", { EntryId: E.Id })
    return Ready
  })
}
```

The entry row lock serialises two preparers; `Today` is the Cairo date (`backend/data/time-zones.md`) so requirement rows switch on the right day. The requirement and document checks are one statement whatever the number of kinds. An unknown or other tenant's entry is `404`; a known one in another status is `409`. Typechecked with drizzle-orm 0.45 and TypeScript 5.9 against stub tables; the requirement query was run through drizzle on postgres-js against PostgreSQL 16 (dated rows, HS-prefix rows and a rejected document all behave as described).

Other stacks: the same checklist query and guarded transition in any SQL client.

## Verify

- [ ] `[M]` A line with description "gift" or a 4-digit HS code cannot reach `ReadyToSubmit`.
- [ ] `[M]` The declared value equals the order's goods value unless an approved reason exists.
- [ ] `[S]` A Bluetooth item adds the permit requirement; without the document the entry stays `DocsPending` (409).
- [ ] `[S]` An import delivery cannot be assigned before `Released` (`409 CUSTOMS_NOT_RELEASED`).
- [ ] `[A]` Re-importing the same consolidated manifest creates no new entries.

## Pitfalls

- **Duties computed in code from a tariff table as final** → wrong bills and refunds → broker's assessment governs; estimates labelled.
- **Customs as delivery statuses (`InCustoms`)** → rank guard and courier mappings break → a separate entry with its own status.
- **Requirements hard-coded** → stale rules after a decree → dated rows confirmed by the broker.
- **Duties folded into the COD amount** → goods and taxes mixed in the driver's cash and the merchant's settlement → a separate `Duties` line.

## Related

`integrations/aramex-dhl.md` · `domains/logistics/freight-forwarding.md` · `domains/accounting/landed-cost.md` · `domains/logistics/delivery-assignment.md` · `domains/logistics/cod-settlement.md` · `backend/workflows/sla-timers.md` · `backend/files/idempotent-imports.md` · `security/personal-data.md`
