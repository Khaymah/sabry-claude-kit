# Guest registration and ID documents

- **Situation:** registering hotel guests at check-in: passport or national ID for every adult (تسجيل النزلا), scanning the passport MRZ, nationality, expired passports, the daily guest report the authorities require, who at the hotel may see passport numbers and scans, returning guests, "صور الباسبورات متخزنة فين", how long to keep them.
- **Skip when:** the property never records guest identity (a booking site that hands everything to the hotel). National ID format rules: `domains/egypt/national-id.md`; general personal-data handling: `security/personal-data.md`; travel visa files: `domains/travel/visa-documents.md`.
- **Decision:** each adult guest has `GuestDocuments` rows (type, issuing country, number encrypted plus a keyed hash, expiry, birth date, optional scan) validated at the edge (MRZ check digits, Egyptian national ID rules, expiry on or after the arrival business date); full numbers and scans are visible only to front-office and compliance roles for in-house guests of their property, each reveal audited with a reason, and are never written to logs, URLs, emails, OTA messages or other departments' screens; the authority guest report and the retention period follow dated rules the owner's lawyer confirms. Field lists, report format, deadlines and retention are the lawyer's; encryption, access control and keeping IDs out of logs and URLs are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any hotel storing guest IDs (this data sits at Standard in `security/personal-data.md` at once) |
| Standard | Passport scanners, returning-guest matching, authority reports, retention purge |
| Advanced | Chains with central guest profiles, per-tenant keys, government integrations |

## Rules

### Minimum — always, never cut

- Collect only the fields the authority form and the hotel's policy require, listed in a dated `RegistrationFields` table per guest category (Egyptian, foreign, resident) confirmed by the owner's lawyer; nothing "for later".
- `GuestDocuments (TenantId, GuestId, DocType Passport|NationalId|ResidencePermit, IssuingCountry, Nationality, NumberEncrypted, NumberHash, ExpiryDate, BirthDate, ScanFileId)`; `NumberEncrypted` with AES-256-GCM bound to tenant and column, `NumberHash` an HMAC with its own key (`security/personal-data.md`). Unique `(TenantId, DocType, IssuingCountry, NumberHash)`.
- Validate at the edge: trim, uppercase, map Arabic-Indic digits; passport number 1–20 of `A-Z0-9`; ISO 3166 alpha-3 countries from a table; `ExpiryDate >= Property.BusinessDate` else `409 GUEST_ID_EXPIRED`; Egyptian national IDs per `domains/egypt/national-id.md`. Errors name the field, never echo the value.
- A scanned MRZ is checked with the ICAO 9303 check digits (number, birth date, expiry, composite); a mismatch → `400 VALIDATION_FAILED { Field: "Mrz", Code: "check_digit" }`; manual entry is allowed and marked `Manual`.
- No document number in logs, URLs, query strings, analytics, error bodies, notifications or exports to channels. Lookup by number is a `POST` with the value in the body, hashed on arrival (`security/log-scrubbing-pii.md`).
- Scans live in a private bucket under `tenants/<TenantId>/guest-docs/<FileId>`, served by signed URLs of a few minutes after the permission check (`backend/files/signed-urls-storage.md`); never attached to emails or WhatsApp.
- Access: `FrontDesk` sees full values only for guests in-house or arriving today at their own properties; `Compliance` for reports and lawful requests; housekeeping, F&B, sales, channel and agent users never. Lists show masked values (`P******567`). Another tenant's guest → `404 GUEST_NOT_FOUND`.
- Check-in requires a valid document for every adult (`409 GUEST_REGISTRATION_INCOMPLETE`, `domains/hospitality/check-in-check-out.md`).

### Standard — adds

- Every full reveal or scan view writes an audit row (who, guest, field, reason, when) (`backend/data/audit-log.md`); reveals are limited per staff user (default 50 an hour) with an alert on bursts.
- Returning guests are matched by `NumberHash` within the tenant; a renewed passport is a new document row linked to the same guest.
- The daily authority guest report is built by a job per property and business date in the format the lawyer confirms, stored encrypted, downloaded or uploaded only by `Compliance`, with a submission log; a missed deadline alerts the manager.
- Minors are registered under the accompanying adult with birth date; the hotel's own document checks (e.g. a guardian's consent letter) are checklist items from settings, not hard-coded.
- Retention per dated rule (`backend/data/data-retention.md`): after the period from check-out, a job deletes scans and `NumberEncrypted`, keeps the stay with the hash removed, and logs counts. Data subject requests follow `security/data-subject-requests.md`.
- Passport reader images are discarded after parsing unless the confirmed policy requires keeping a copy.

### Advanced — adds

- Per-tenant data keys so a departing hotel group's documents can be crypto-erased (`security/encryption-at-rest-key-rotation.md`).
- Government or police submission by API only through a reviewed integration with the credentials in the secret store, never from staff browsers.

## Edge cases

| Case | Expected behaviour |
|---|---|
| MRZ line with a wrong check digit (damaged scan) | `400 VALIDATION_FAILED { Field: "Mrz", Code: "check_digit" }`; the receptionist types the fields, row marked `Manual` |
| Passport expired yesterday | `409 GUEST_ID_EXPIRED`; check-in blocked until another valid document is registered |
| Passport valid on arrival, expires during the stay | Accepted; the stay is flagged for the desk |
| National ID typed with Arabic-Indic digits `٢٩٨...` | Normalised before validation, hashing and encryption, so the returning guest is matched |
| Two receptionists register the same passport at once | Unique `(TenantId, DocType, IssuingCountry, NumberHash)`: one insert; the other links to the existing row |
| Housekeeping or F&B user calls the documents endpoint; a receptionist asks for a guest who left last year | `403`; the past guest shows masked values only, full view needs `Compliance` with a reason |
| Staff searches `GET /guests?passport=A1234567` | No such route; search is `POST` with a body; access logs hold no number |
| A compromised front-desk account scripted to reveal 5,000 passports | Rate limit after 50 an hour → `429`, alert to the owner; every reveal already audited |
| Request for another tenant's `GuestId` or scan file id | `404 GUEST_NOT_FOUND`; no signed URL issued |
| Data at 100×: 1,000-room resort, 2,000 registrations a day | Report job streams rows by `(TenantId, PropertyId, BusinessDate)` index and decrypts inside the job only; no list endpoint decrypts in bulk |
| Twice / parallel: the report job runs twice for one business date | Unique `(TenantId, PropertyId, BusinessDate, Kind)` on report rows: one file, one submission log entry |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const GuestDocuments = pgTable("GuestDocuments", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), GuestId: uuid("GuestId").notNull(),
  DocType: text("DocType").notNull(), IssuingCountry: text("IssuingCountry").notNull(), NumberEncrypted: text("NumberEncrypted"),
  NumberHash: text("NumberHash"), ExpiryDate: date("ExpiryDate", { mode: "string" }).notNull(), Source: text("Source").notNull(),
}, (T) => [uniqueIndex("GuestDocumentsNumber").on(T.TenantId, T.DocType, T.IssuingCountry, T.NumberHash)])

const MrzValue = (C: string) => (C === "<" ? 0 : C <= "9" ? C.charCodeAt(0) - 48 : C.charCodeAt(0) - 55)
export const MrzCheckDigit = (Field: string) => String([...Field].reduce((S, C, I) => S + MrzValue(C) * [7, 3, 1][I % 3], 0) % 10)

export function ParsePassportLine2(Line: string) {
  if (!/^[A-Z0-9<]{44}$/.test(Line)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Mrz", Code: "format" }])
  const Ok = MrzCheckDigit(Line.slice(0, 9)) === Line[9] && MrzCheckDigit(Line.slice(13, 19)) === Line[19]
    && MrzCheckDigit(Line.slice(21, 27)) === Line[27] && MrzCheckDigit(Line.slice(0, 10) + Line.slice(13, 20) + Line.slice(21, 43)) === Line[43]
  if (!Ok) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Mrz", Code: "check_digit" }])
  return { Number: Line.slice(0, 9).replace(/<+$/, ""), Nationality: Line.slice(10, 13), BirthYyMmDd: Line.slice(13, 19), ExpiryYyMmDd: Line.slice(21, 27) }
}

export async function RegisterDocument(Tx: TTx, TenantId: string, GuestId: string, D: { DocType: string; IssuingCountry: string; Number: string; ExpiryDate: string; Source: string }, BusinessDate: string) {
  if (D.ExpiryDate < BusinessDate) throw new AppError("GUEST_ID_EXPIRED", 409)
  const Id = crypto.randomUUID()
  const NumberHash = LookupHash(`${D.DocType}:${D.IssuingCountry}:${D.Number}`)
  const [Row] = await Tx.insert(GuestDocuments).values({ Id, TenantId, GuestId, DocType: D.DocType, IssuingCountry: D.IssuingCountry, NumberEncrypted: await EncryptField(TenantId, "GuestDocuments.NumberEncrypted", Id, D.Number), NumberHash, ExpiryDate: D.ExpiryDate, Source: D.Source })
    .onConflictDoNothing().returning({ Id: GuestDocuments.Id })
  if (Row) return { Id: Row.Id, Existing: false }
  const [Found] = await Tx.select({ Id: GuestDocuments.Id, GuestId: GuestDocuments.GuestId }).from(GuestDocuments)
    .where(and(eq(GuestDocuments.TenantId, TenantId), eq(GuestDocuments.DocType, D.DocType), eq(GuestDocuments.IssuingCountry, D.IssuingCountry), eq(GuestDocuments.NumberHash, NumberHash)))
  return { Id: Found.Id, Existing: true, GuestId: Found.GuestId }
}
```

The check digits were verified with Bun against the ICAO 9303 specimen line `L898902C36UTO7408122F1204159ZE184226B<<<<<10` (all four digits match). Two-digit years in the MRZ need a pivot (birth dates in the past, expiry dates in the future) before comparing with `BusinessDate`. The `Number` value never leaves this function except encrypted or hashed; `EncryptField(TenantId, Field, RowId, Plain)` is the one of `security/encryption-at-rest-key-rotation.md` (the row id binds the ciphertext to its row, so the id is generated before the insert); `LookupHash` (HMAC with its own key) is the helper of `security/personal-data.md`.

## Verify

- [ ] `[M]` A canary passport number sent through registration appears in no log line, URL or error body (`security/log-scrubbing-pii.md`).
- [ ] `[M]` Housekeeping and F&B tokens get `403` on every document route; another tenant's guest id gets `404`.
- [ ] `[M]` An expired passport blocks check-in; the ICAO specimen line parses; a changed digit fails.
- [ ] `[S]` Each reveal writes one audit row; the 51st reveal in an hour returns `429`.
- [ ] `[S]` The retention job removes scans and ciphertexts of stays past the period and nothing newer.
- [ ] `[A]` Destroying a tenant key makes that tenant's documents undecryptable while others still decrypt.

## Pitfalls

- **Passport number as a search query string** → numbers in Nginx logs and browser history → `POST` body and keyed hash.
- **Scans in a public bucket or emailed to the police contact** → leaked passports → private storage, signed URLs, confirmed channel.
- **Everyone at the hotel sees guest IDs** → staff misuse with no trace → role and stay scope, audited reveals.
- **Plain SHA-256 of the passport number** → brute-forced quickly → HMAC with a secret key.

## Related

`security/personal-data.md` · `security/encryption-at-rest-key-rotation.md` · `domains/egypt/national-id.md` · `security/log-scrubbing-pii.md` · `backend/files/signed-urls-storage.md` · `backend/data/data-retention.md` · `security/privacy-law-egypt.md` · `domains/hospitality/check-in-check-out.md`
