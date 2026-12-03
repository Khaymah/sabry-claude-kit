# Traveller manifests and rooming lists

- **Situation:** sending passenger lists (مانيفست / كشف اسماء) for a trip: the airline or charter name list, the bus company's list, hotel rooming lists for each city, the guide's list, the Saudi platform group list for Umrah; names exactly as in passports, last-minute changes after the list was sent, "the hotel has an old list", which fields each supplier may see, Excel files with passport numbers sent by email.
- **Skip when:** each traveller is booked individually with the supplier and no list is ever sent (`domains/travel/supplier-bookings.md`).
- **Decision:** a manifest is an immutable, versioned snapshot for one service and one recipient, generated from current non-cancelled bookings with only the fields that recipient's profile allows, names in Latin as in the passport, and a count that must match the service's sold counters; any change after a version was sent produces a new version with a diff (added, removed, changed) and, after the recipient's cutoff, needs the supplier's acknowledgment; lists containing passport data travel only through expiring access-checked links or the supplier's API. Field profiles, cutoffs and formats are per supplier and win when stated; snapshot immutability, field minimisation and secure delivery are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One bus and one hotel per trip, lists printed or sent once |
| Standard | Several suppliers per departure, versions and diffs, cutoffs, airline name lists with passport data |
| Advanced | Charters and Hajj flights of hundreds, airline or platform APIs, many departures a day |

## Rules

### Minimum — always, never cut

- `Manifests (TenantId, Kind, ServiceRef, RecipientSupplierId, Version, Status Draft|Sent|Acknowledged, ContentHash, FileId, GeneratedBy, GeneratedAt)` unique on `(TenantId, Kind, ServiceRef, RecipientSupplierId, Version)`, with its rows `[{ TravellerId, Fields }]` in a `Rows jsonb` column. A sent version is never edited (`backend/data/snapshots-point-in-time.md`).
- Field profiles per kind, reviewed in code: bus = name, seat, group leader phone; hotel rooming = names per room, room type, sharing, arrival, departure, meal plan, special requests; guide = names, language, count; flight = surname, given names, gender, birth date, nationality, passport number and expiry. Never "all columns".
- Names come from the traveller's document in Latin (surname / given names, uppercase, as in the MRZ); Arabic names only on domestic lists that need them.
- Generation reads all travellers of the service in one query with the tenant filter, excludes cancelled ones, and compares the count with the service's sold counter (`domains/travel/tour-packages-departures.md`); a difference → `409 MANIFEST_COUNT_MISMATCH { Expected, Found }` and nothing is sent.
- Lists containing passport numbers or birth dates go out only through an expiring link that re-checks the supplier user's access, or the supplier's API; never as an email or WhatsApp attachment (`backend/files/signed-urls-storage.md`, `security/personal-data.md`). Rooming lists without ID data may be emailed as PDF.
- Supplier users see only manifests addressed to their supplier; another supplier's or tenant's manifest → `404 MANIFEST_NOT_FOUND`.

### Standard — adds

- A new version is generated with the service row locked and `Version = previous + 1`; its diff against the last sent version (added, removed, changed fields per traveller) is stored and shown first to the supplier.
- Cutoffs per recipient and kind (e.g. hotel rooming 7 days, airline names 72 hours before departure) are supplier settings; a version after the cutoff is `LateChange`, needs the supplier's acknowledgment, and any fee the supplier charges (airline name change) is recorded as a cost on the booking.
- Rooming lists list each traveller exactly once, grouped by room; rooms per type must equal the rooms used from the allotment (`domains/travel/allotments-pricing.md`) → else `409 MANIFEST_COUNT_MISMATCH`.
- Exports: PDF with Arabic and Latin text (`backend/files/pdf-generation.md`), Excel or CSV for airlines; every text cell is escaped against formula injection (`security/csv-formula-injection.md`).
- Acknowledgment (portal click, API receipt) is stored with time and user; unacknowledged late changes alert staff 24 hours before the service.
- Files with passport data are deleted N days after the trip (dated retention rule); the manifest rows keep names and statuses only.

### Advanced — adds

- Airline APIs or the Saudi platform receive the list by job after commit, one submission per version, keyed by `(ManifestId)`.
- Large charters generate files in a background job with progress, streaming rows to the file.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Traveller cancels after version 1 was sent to the hotel | Version 2 with a diff "removed: 1"; hotel gets the new link; version 1 stays as sent |
| Name typo fixed 48 hours before a flight whose cutoff is 72 hours | Version marked `LateChange`; airline acknowledgment required; any name-change fee recorded on the booking |
| 49 seats sold, 48 travellers found (one booking without names) | `409 MANIFEST_COUNT_MISMATCH { Expected: 49, Found: 48 }`; staff complete the booking first |
| Traveller name stored as `=HYPERLINK("http://x")` | CSV cells get a leading `'`; XLSX writes typed text cells (`security/csv-formula-injection.md`); the supplier's spreadsheet shows text, runs nothing |
| Bus company user opens the flight manifest of the same trip, or another tenant's manifest | `404 MANIFEST_NOT_FOUND`; the bus profile never contains passport fields |
| Link opened after expiry | `410`; the supplier asks for a new link, which is issued after the access check |
| Two staff press "generate" at once | The service row lock serialises them; versions 3 and 4, or the second finds no change and reuses version 3 (`ContentHash` equal) |
| Data at 100×: Hajj season, 40 flights × 450 pilgrims | One query per manifest, file built in a job streaming rows, about 450 rows each; no per-traveller query |
| Twice / parallel: the send job retried after a timeout | Same version and `ContentHash`; status `Sent` once; the supplier receives the same file again, harmless |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Manifests = pgTable("Manifests", {
  Id: uuid("Id").primaryKey().defaultRandom(), TenantId: uuid("TenantId").notNull(), Kind: text("Kind").notNull(), ServiceRef: uuid("ServiceRef").notNull(),
  RecipientSupplierId: uuid("RecipientSupplierId").notNull(), Version: integer("Version").notNull(), ContentHash: text("ContentHash").notNull(), Rows: jsonb("Rows").$type<TRow[]>().notNull(),
}, (T) => [uniqueIndex("ManifestsVersion").on(T.TenantId, T.Kind, T.ServiceRef, T.RecipientSupplierId, T.Version)])

type TRow = { TravellerId: string; Fields: Record<string, string> }

const Profiles: Record<string, string[]> = {
  Bus: ["Surname", "GivenNames", "Seat"],
  Rooming: ["Surname", "GivenNames", "RoomNo", "RoomType", "Arrival", "Departure", "MealPlan"],
  Flight: ["Surname", "GivenNames", "Gender", "BirthDate", "Nationality", "PassportNumber", "PassportExpiry"],
}

export function BuildRows(Kind: string, Travellers: { TravellerId: string; Data: Record<string, string> }[]): TRow[] {
  const Allowed = Profiles[Kind]
  if (!Allowed) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Kind", Code: "invalid_enum" }])
  return Travellers.map((T) => ({ TravellerId: T.TravellerId, Fields: Object.fromEntries(Allowed.map((F) => [F, T.Data[F] ?? ""])) }))
    .sort((A, B) => A.TravellerId.localeCompare(B.TravellerId))
}

export function Diff(Previous: TRow[], Next: TRow[]) {
  const Old = new Map(Previous.map((R) => [R.TravellerId, R.Fields]))
  const New = new Map(Next.map((R) => [R.TravellerId, R.Fields]))
  return {
    Added: [...New.keys()].filter((Id) => !Old.has(Id)),
    Removed: [...Old.keys()].filter((Id) => !New.has(Id)),
    Changed: [...New].filter(([Id, F]) => Old.has(Id) && JSON.stringify(F) !== JSON.stringify(Old.get(Id))).map(([Id]) => Id),
  }
}

export const ContentHash = (Rows: TRow[]) => new Bun.CryptoHasher("sha256").update(JSON.stringify(Rows)).digest("hex")
```

`BuildRows` fixes the key order from the profile and sorts by traveller, so `ContentHash` is stable and an unchanged regeneration is detected. The flight profile's passport fields are decrypted only inside the generation job and written to the file, never returned by a list endpoint; the stored `Rows` of a flight manifest hold the passport number as its keyed hash, so a corrected number still shows in the diff without being stored in clear.

## Verify

- [ ] `[M]` The bus and rooming profiles never contain passport or birth-date fields (snapshot test).
- [ ] `[M]` A manifest whose count differs from sold seats cannot be sent.
- [ ] `[M]` No email or WhatsApp payload contains a manifest file with passport data.
- [ ] `[S]` Cancelling one traveller and regenerating yields a new version whose diff lists exactly that traveller.
- [ ] `[S]` A CSV export of a name starting with `=`, `+`, `-` or `@` opens as text.
- [ ] `[A]` A retried API submission for one version is received once by the fake airline.

## Pitfalls

- **One Excel with every column sent to every supplier** → bus drivers holding passport numbers → per-recipient field profiles.
- **Overwriting the sent list** → no record of what the hotel was told → immutable versions with diffs.
- **Names typed in Arabic or nicknames on flight lists** → boarding refused → Latin names from the passport.

## Related

`domains/travel/tour-packages-departures.md` · `domains/travel/hajj-umrah-groups.md` · `domains/travel/allotments-pricing.md` · `security/csv-formula-injection.md` · `backend/files/signed-urls-storage.md` · `security/personal-data.md` · `backend/data/snapshots-point-in-time.md`
