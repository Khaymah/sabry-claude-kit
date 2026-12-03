# Saudi e-invoicing (ZATCA Fatoora)

- **Situation:** "الفوترة الالكترونية" in Saudi Arabia, ZATCA phase 2 integration, our wave's go-live date, onboarding a POS or ERP as an EGS unit with an OTP from the Fatoora portal, CSID certificates, clearance of B2B invoices, reporting simplified invoices within 24 hours, the QR code, invoice counter and previous invoice hash, "الفاتورة اترفضت من الزكاة", offline POS devices.
- **Skip when:** a certified e-invoicing provider integrates for the tenant (store its references and statuses as received). VAT amounts, categories and invoice types are `domains/mena/saudi-vat.md`; the Egyptian ETA lifecycle is `domains/accounting/e-invoice-egypt.md`.
- **Decision:** each generating device or solution instance is an EGS unit with its own key, certificate and hash chain; an invoice is built from the issued invoice's stored data as UBL 2.1 XML with a UUID, the unit's next invoice counter (ICV) and the previous invoice's hash (PIH) taken under a row lock on the unit, then hashed, stamped and stored byte-for-byte before any network call; standard (B2B) invoices go to clearance and are shared only after ZATCA clears them, simplified (B2C) invoices are handed to the customer with the QR and reported within the deadline by a job; retries resend the stored bytes, never a re-signed document. Endpoints, wave dates, validation rules and certificate details are configuration verified against ZATCA's current documentation and SDK; the owner's accountant and ZATCA's rules win over any default here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Phase 1 only (generation with QR for simplified invoices), or a provider does phase 2 |
| Standard | Own phase 2 integration: onboarding, chain per unit, clearance and reporting jobs |
| Advanced | Many tenants and POS devices, offline devices, certificate renewal at scale, monitoring of the 24-hour window |

## Rules

### Minimum — always, never cut

- `EgsUnits (Id, TenantId, Name, Status, LastIcv bigint, LastHash text, CertificateRef, CertExpiresAt)`; `ZatcaDocuments (Id, TenantId, EgsUnitId, InvoiceId, Kind, Uuid, Icv, Pih, InvoiceHash, SignedXml bytea, Status, Attempts, LastResponse jsonb, ClearedXml bytea NULL, ReportedAt)`, unique `(TenantId, EgsUnitId, Icv)`, unique `(TenantId, Uuid)`, unique `(TenantId, InvoiceId)`.
- ICV and PIH are taken in the issuing transaction with `SELECT … FOR UPDATE` on the unit row: ICV = `LastIcv + 1`, PIH = `LastHash`; the unit row is updated with the new ICV and this document's hash in the same transaction. Two invoices on one unit can never share a counter or skip one.
- The first document of a unit uses the initial PIH published by ZATCA: the Base64 of the hex SHA-256 of `"0"` (`NWZl…NTdlOQ==`, in the example); integrators cite this value, but whether ZATCA means Base64 of the hex text or of the raw digest is debated on ZATCA's developer forum, so confirm with the current SDK's sample before go-live.
- The XML is built only from the stored issued invoice (lines, amounts, categories, buyer snapshot); never recomputed. The signed bytes are stored before any call; every retry sends exactly those bytes.
- Private keys live in a KMS/HSM or encrypted per unit with a key outside the database; never in logs, responses or the web process environment. Certificate secrets come from the secrets store.
- Network calls never run inside the issuing transaction: the transaction writes the document and an Outbox row (`Topic = 'ZatcaClear'` or `'ZatcaReport'`, `DedupeKey = Uuid`, `backend/reliability/background-jobs.md`); the job calls ZATCA after commit.
- Every query filters by `TenantId`; another tenant's document or unit id → `404`.

### Standard — adds

- Standard tax invoices (and their credit and debit notes): clearance before sharing; the buyer gets the cleared XML (or a PDF/A-3 carrying it) returned by ZATCA. A rejection means no valid invoice exists: errors are stored and shown; the fix produces a new document with the next ICV, while the rejected one stays in the chain as generated (confirm this chain rule with the SDK).
- Simplified invoices: the customer gets the invoice with the QR at once; the job reports it within 24 hours of generation (ZATCA E-Invoicing Implementation Resolution and FAQ, checked 2026-12); a document nearing the window alerts.
- QR: TLV, one byte tag, one byte length in bytes of the UTF-8 value, then the value, all Base64. Tags 1–5 (seller name, VAT number, timestamp, total with VAT, VAT total) since phase 1; phase 2 adds the hash, the stamp signature and public key, and for simplified invoices the certificate signature (tags 6–9). Lengths over 255 bytes are refused before signing. Tags 8 and 9 carry raw bytes (public key, signature), so phase 2 passes `Uint8Array` values, not strings.
- Onboarding per unit: CSR → OTP from the Fatoora portal entered by the tenant admin → compliance certificate → compliance checks with sample documents → production certificate. Expiry is tracked (`CertExpiresAt`) and renewal starts 30 days before (configurable).
- Timeouts leave the document `Unknown`; the next attempt resends the same bytes (same UUID and hash); duplicate responses are recorded as success when ZATCA reports the document as already processed (confirm the response with the SDK).
- The tenant's wave and integration date are tenant settings set by the accountant from ZATCA's notification; before that date, phase 1 behaviour applies.

### Advanced — adds

- Offline POS: each device is its own EGS unit with its own chain; documents are generated offline with the stored key and queued; reporting drains in ICV order when online, inside the 24-hour window.
- Per-tenant rate limiting and a circuit breaker when ZATCA is unavailable; standard invoices wait (not shared) while simplified ones keep issuing and queue for reporting.

## Facts to confirm (dated, 2026-12)

| Fact | Value used | Status |
|---|---|---|
| Phase 1 (generation) | From 2021-12-04 | ZATCA |
| Phase 2 (integration) | In waves from 2023-01-01 by revenue; later waves' dates and thresholds differ between sources | Read the tenant's ZATCA notification; never hard-code |
| Simplified invoice reporting window | 24 hours from generation | ZATCA E-Invoicing Implementation Resolution (2023-05-19) |
| Format and stamp | UBL 2.1 XML, SHA-256 hash, ECDSA stamp | ZATCA technical guideline and SDK |

## Edge cases

| Case | Expected behaviour |
|---|---|
| First invoice of a new unit | ICV 1, PIH = the SDK's initial value (confirmed against the SDK sample); unit row stores this document's hash |
| Two cashiers on one unit issue at the same millisecond | Row lock serialises: ICV 41 and 42, the second's PIH is the first's hash; a duplicate ICV would hit `23505` on `(TenantId, EgsUnitId, Icv)`, read with `PgCode` (`backend/data/advisory-locks.md`) |
| Clearance call times out | `Unknown`; retry resends the same bytes; the invoice is not shared until cleared |
| Clearance rejected for a wrong buyer VAT number | Errors stored; buyer fixed; a new document with the next ICV is cleared; the old one stays `Rejected` |
| Simplified invoice issued 23:50 Riyadh, network down until 21:00 next day | Reported from the queue before the 24-hour mark; an alert fires at the configured margin |
| Seller name `شركة الأمل` in the QR | Length byte counts UTF-8 bytes (each Arabic letter 2 bytes), not characters |
| Certificate expires tomorrow and renewal failed | Alert; issuing on that unit is blocked after expiry with `409 EGS_CERTIFICATE_EXPIRED`; other units continue |
| A tenant user posts another tenant's `EgsUnitId` when issuing | `404`; the lock query has `TenantId` in its `WHERE` |
| Data at 100×: 500 units, 400,000 simplified invoices a day | One lock per unit (no global lock); reporting jobs batch per unit; partial index on `("TenantId", "Status") WHERE "Status" IN ('Pending', 'Unknown')` for the job |
| Twice / parallel: the reporting job runs twice for the same document | Outbox `DedupeKey = Uuid` plus a conditional status update; one call, the second finds it `Reported` |

## Example — Standard, Bun + Drizzle

```ts
export const InitialPih = "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ=="

export function ZatcaQrTlv(Fields: string[]) {
  const Encoder = new TextEncoder()
  const Bytes: number[] = []
  Fields.forEach((Value, Index) => {
    const Encoded = Encoder.encode(Value)
    if (Encoded.length === 0 || Encoded.length > 255) throw new AppError("ZATCA_QR_FIELD_LENGTH", 400, { Tag: Index + 1 })
    Bytes.push(Index + 1, Encoded.length, ...Encoded)
  })
  return Buffer.from(Bytes).toString("base64")
}

export async function ClaimChainSlot(Tx: TTx, TenantId: string, EgsUnitId: string) {
  const [Unit] = await Tx.execute<{ LastIcv: string; LastHash: string | null; CertExpiresAt: Date }>(sql`
    SELECT "LastIcv", "LastHash", "CertExpiresAt" FROM "EgsUnits"
    WHERE "TenantId" = ${TenantId} AND "Id" = ${EgsUnitId} AND "Status" = 'Active' FOR UPDATE`)
  if (!Unit) throw new AppError("EGS_UNIT_NOT_FOUND", 404)
  if (Unit.CertExpiresAt <= new Date()) throw new AppError("EGS_CERTIFICATE_EXPIRED", 409)
  return { Icv: BigInt(Unit.LastIcv) + 1n, Pih: Unit.LastHash ?? InitialPih }
}
```

After `ClaimChainSlot`, the same transaction builds and signs the XML, inserts the `ZatcaDocuments` row, sets `EgsUnits.LastIcv` and `LastHash` (tenant-filtered), and enqueues the outbox row; the call to ZATCA happens in the job. Checked under Bun 1.4: `ZatcaQrTlv(["Bobs Records", "310122393500003", "2022-04-25T15:30:00Z", "1000.00", "150.00"])` returns `AQxCb2JzIFJlY29yZHMCDzMxMDEyMjM5MzUwMDAwMwMUMjAyMi0wNC0yNVQxNTozMDowMFoEBzEwMDAuMDAFBjE1MC4wMA==`, the widely cited phase-1 sample for those values (compare with the current ZATCA QR guide before relying on it); an Arabic name of 4 letters gets length byte 8; `InitialPih` equals Base64 of the hex SHA-256 of `"0"`. On PostgreSQL 16 with drizzle-orm 0.45 (postgres-js), 50 parallel transactions on one unit gave ICVs 1–50 with each PIH equal to the previous hash, and another tenant's unit id gave `404`. Amounts in the QR are decimal strings formatted from minor units, never floats.

## Verify

- [ ] `[M]` 50 parallel issues on one unit produce ICVs 1–50 with each PIH equal to the previous hash (database test).
- [ ] `[M]` No HTTP client call happens inside a transaction (grep and review); the job resends stored bytes.
- [ ] `[S]` A standard invoice cannot be downloaded or sent to the buyer before `Cleared`.
- [ ] `[S]` A simplified invoice not reported 20 hours after issue raises an alert.
- [ ] `[A]` An offline device's queue reports in ICV order after reconnecting.

## Pitfalls

- **One global counter for all devices** → lock contention and broken chains when a device is offline → chain per EGS unit.
- **Re-signing on retry** → different hash for the same UUID → store and resend bytes.
- **QR length as `string.length`** → broken QR for Arabic names → UTF-8 byte length.

## Related

`domains/mena/saudi-vat.md` · `domains/accounting/e-invoice-egypt.md` · `backend/reliability/background-jobs.md` · `architecture/events-side-effects.md` · `backend/data/ids-and-numbers.md` · `domains/restaurants/offline-pos.md`
