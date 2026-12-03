# Service reports and customer signature

- **Situation:** the job sheet a technician completes at the end of a visit (تقرير الزيارة / استمارة الصيانة): work done, findings, checklist readings, parts used, time on site, photos before and after, the customer signing on the tablet, the customer refusing to sign or not being there, signing later by a link, the PDF sent on WhatsApp, "the report was changed after I signed", invoicing from the signed report.
- **Skip when:** proof of delivery for parcels (`domains/logistics/proof-of-delivery.md`); the drawing pad component itself (`frontend/signature-pad.md`); handover of a new property (`domains/real-estate/handover-snagging.md`).
- **Decision:** a report is versioned: "submit for signature" freezes one version as canonical JSON text with its SHA-256 hash, built on the server from stored facts (visit times, `WorkOrderParts`, checklist answers, coverage, chargeable lines); the customer's signature (or a recorded refusal, or a remote OTP-confirmed signature) is accepted only by a guarded update that matches that version and hash, and the same transaction ends the visit, moves the work order and enqueues the PDF and the invoice. A signed version is immutable; corrections are a new linked version. Outcome names, remote-signing rules and codes are defaults when the project has none; the hash binding, server-built content and the tenant filter stay absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A paper-like form in the app, a signature image, a PDF |
| Standard | Versioned content with hash, refusal and absent-customer paths, invoice from the report, offline signing |
| Advanced | Checklists per job type with required readings, remote signing by link and OTP, corporate sign-off rules |

## Rules

### Minimum — always, never cut

- Report content is built on the server from stored rows; prices, parts, times and coverage typed in the app are ignored. The technician adds only findings, work done, checklist answers and photos.
- Content is stored as canonical JSON text (sorted keys, amounts as strings in piasters) with `ContentHash = SHA-256(text)`; never `jsonb` for the signed copy, because `jsonb` reorders keys and changes the bytes.
- Signing is `UPDATE "ServiceReports" SET "Status" = 'Signed' … WHERE "Status" = 'Submitted' AND "Version" = $v AND "ContentHash" = $h RETURNING`; a different version or hash → `409 DOCUMENT_CHANGED` (the screen reloads and the customer sees the new version).
- The signature image follows `frontend/signature-pad.md` (PNG only, size and ink checks, private file of this tenant, uploaded through `backend/files/uploads.md`); a file id of another tenant or of another kind → `404 FILE_NOT_FOUND`.
- Only the technician assigned to the visit submits and collects the signature; another technician's or tenant's report → `404 REPORT_NOT_FOUND`.
- A signed report is never edited: a correction is a new version with `ReplacesId`, re-signed by the customer when any amount or coverage changes.

### Standard — adds

- Outcome on the report decides the end state in the signing transaction: `Fixed` → visit `Completed`, work order `Completed`; `NeedsParts` → visit `Incomplete`, work order `OnHoldParts`; `CustomerAbsent`, `NoAccess`, `NeedsQuote` → `Incomplete`, `OnHoldCustomer` (`domains/field-service/work-orders-dispatch.md`).
- Refusal: `SignStatus = 'Refused'` with a reason (at most 500 characters) and at least one photo; the visit still ends, the work order is flagged for the supervisor, and chargeable invoicing waits for the supervisor's decision.
- Absent customer: a site representative may sign with name and role when the customer's profile allows it; otherwise a remote link (unguessable token, 72-hour expiry) plus an OTP to the customer's registered phone (`backend/auth/otp.md`) signs the same version and hash.
- Offline: the app builds the canonical text from the same server-sent data, signs locally and syncs; the server rebuilds and compares the hash; a mismatch → `409 DOCUMENT_CHANGED` and the customer is asked again (remote link if the technician has left).
- After signing, the Outbox renders the Arabic PDF (`backend/files/pdf-generation.md`), sends it by WhatsApp (`domains/messaging/whatsapp.md`) and creates the invoice from the chargeable lines, each keyed by `(ReportId, Version)` so retries do nothing twice.
- Parts logged for a visit after its report was signed are refused with `409 REPORT_SIGNED`; they belong in a correction version.

### Advanced — adds

- Checklists per job type (`ChecklistTemplates`, versioned, snapshotted on the visit) with required readings and ranges (refrigerant pressure, earth resistance); submission fails with `400 VALIDATION_FAILED` naming missing answers.
- Corporate customers name the people allowed to sign per site; a signer outside the list is recorded but flagged for the account manager.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Technician adds a part after the customer opened the signing screen | Content and hash change; the signature for the old hash → `409 DOCUMENT_CHANGED`; customer signs the new version |
| Customer taps "sign" twice | First signs; the retry finds `Signed` with the same hash and file and returns the same report |
| App offline, report signed at 16:10, synced at 19:40 | Server rebuilds the canonical text; hash matches → signed with `SignedAt` from the device (clamped) and `ReceivedAt` stored |
| Customer refuses: "the AC still makes noise" | `Refused` with reason and photo; visit ends; invoice held for the supervisor |
| Remote link opened after 72 hours, or OTP wrong 5 times | `410 LINK_EXPIRED` / `429` with `Retry-After`; the version stays `Submitted` |
| Empty signature (3 ink points) | `400 VALIDATION_FAILED` per `frontend/signature-pad.md` |
| Technician posts `TotalMinor: 0` or a different coverage in the body | Ignored; content built from stored rows |
| Report id of another tenant, or a colleague's report | `404 REPORT_NOT_FOUND` |
| PDF job runs twice after a worker restart | One PDF per `(ReportId, Version)` (Outbox `DedupeKey`); one WhatsApp message |
| Data at 100×: 4,000 reports a day with 10 photos each | Photos uploaded directly to storage before submission; the report holds file ids; PDFs rendered in the background, never in the request |
| Twice / parallel: signing and a technician edit race | The edit bumps `Version` and hash under the row lock; the signature for the old version gets `409 DOCUMENT_CHANGED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function Canonical(V: unknown): string {
  if (Array.isArray(V)) return `[${V.map(Canonical).join(",")}]`
  if (V && typeof V === "object") return `{${Object.keys(V).filter((K) => (V as Record<string, unknown>)[K] !== undefined).sort().map((K) => `${JSON.stringify(K)}:${Canonical((V as Record<string, unknown>)[K])}`).join(",")}}`
  return JSON.stringify(V)
}

export const HashContent = (Text: string) => new Bun.CryptoHasher("sha256").update(Text).digest("hex")

const Holds: Record<string, string> = { NeedsParts: "OnHoldParts", CustomerAbsent: "OnHoldCustomer", NoAccess: "OnHoldCustomer", NeedsQuote: "OnHoldCustomer" }

export async function SignReport(TenantId: string, TechnicianId: string, ReportId: string, Input: { Version: number; ContentHash: string; SignatureFileId: string; SignerName: string }) {
  return db.transaction(async (Tx) => {
    const [R] = await Tx.update(ServiceReports).set({ Status: "Signed", SignStatus: "Signed", SignerName: Input.SignerName, SignatureFileId: Input.SignatureFileId, SignedAt: sql`now()` })
      .where(and(eq(ServiceReports.TenantId, TenantId), eq(ServiceReports.Id, ReportId), eq(ServiceReports.TechnicianId, TechnicianId), eq(ServiceReports.Status, "Submitted"),
        eq(ServiceReports.Version, Input.Version), eq(ServiceReports.ContentHash, Input.ContentHash)))
      .returning()
    if (!R) {
      const [Now] = await Tx.select().from(ServiceReports).where(and(eq(ServiceReports.TenantId, TenantId), eq(ServiceReports.Id, ReportId), eq(ServiceReports.TechnicianId, TechnicianId)))
      if (!Now) throw new AppError("REPORT_NOT_FOUND", 404)
      if (Now.Status === "Signed" && Now.ContentHash === Input.ContentHash && Now.SignatureFileId === Input.SignatureFileId) return Now
      if (Now.Version !== Input.Version || Now.ContentHash !== Input.ContentHash) throw new AppError("DOCUMENT_CHANGED", 409)
      throw new AppError("INVALID_TRANSITION", 409)
    }
    const Ended = await Tx.update(WorkOrderVisits).set({ Status: R.Outcome === "Fixed" ? "Completed" : "Incomplete", StatusRank: 5, DepartedAt: sql`now()` })
      .where(and(eq(WorkOrderVisits.TenantId, TenantId), eq(WorkOrderVisits.Id, R.VisitId), eq(WorkOrderVisits.TechnicianId, TechnicianId), eq(WorkOrderVisits.Status, "OnSite")))
      .returning({ Id: WorkOrderVisits.Id })
    if (!Ended.length) throw new AppError("VISIT_NOT_ON_SITE", 409)
    await Tx.update(WorkOrders).set({ Status: R.Outcome === "Fixed" ? "Completed" : Holds[R.Outcome], CompletedAt: R.Outcome === "Fixed" ? sql`now()` : null, Version: sql`${WorkOrders.Version} + 1` })
      .where(and(eq(WorkOrders.TenantId, TenantId), eq(WorkOrders.Id, R.WorkOrderId), eq(WorkOrders.Status, "InProgress")))
    await EnqueueMany(Tx, TenantId, [
      { Name: "Reports.RenderPdf", Data: { ReportId }, DedupeKey: `report-pdf:${ReportId}:${R.Version}` },
      { Name: "Billing.InvoiceFromReport", Data: { ReportId }, DedupeKey: `report-invoice:${ReportId}:${R.Version}` },
    ])
    return R
  })
}
```

The report row carries the technician id and both the signing update and the re-read filter by it, so a colleague with a leaked report id gets `404 REPORT_NOT_FOUND`; the visit update re-checks it too. Keys with `undefined` values are dropped by `Canonical`, as `JSON.stringify` does, so the text stays valid JSON. The signature file was validated when uploaded. Typechecked against drizzle-orm 0.45 (`tsc --strict`) and run against PostgreSQL 16 and Bun: a signature for a stale hash got `DOCUMENT_CHANGED`, a repeated signature returned the same report, and the visit and work order moved once.

Other stacks: the same canonical text and hash (Node `crypto.createHash("sha256")`), and a conditional update on version and hash.

## Verify

- [ ] `[M]` Changing a part after submission makes the old signature fail with `409 DOCUMENT_CHANGED`.
- [ ] `[M]` The stored content's hash equals `SHA-256` of the stored text for every signed report.
- [ ] `[S]` Signing twice ends the visit once and enqueues one PDF and one invoice.
- [ ] `[S]` A refused report holds invoicing until the supervisor acts.
- [ ] `[A]` Missing required checklist readings block submission with field-level `Details`.

## Pitfalls

- **Signature stored without the content it approved** → "I never agreed to that price" disputes → hash-bound version.
- **Signed copy kept in `jsonb`** → hash no longer matches after a round trip → canonical text column.
- **Totals sent by the app** → technicians give discounts on the tablet → server-built content.
- **Editing a signed report to fix a typo** → evidence destroyed → correction version.

## Related

`frontend/signature-pad.md` · `domains/field-service/work-orders-dispatch.md` · `domains/field-service/van-stock-parts.md` · `backend/files/pdf-generation.md` · `domains/messaging/whatsapp.md` · `backend/auth/otp.md`
