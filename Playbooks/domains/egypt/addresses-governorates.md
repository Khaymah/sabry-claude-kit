# Egyptian addresses and governorates

- **Situation:** address forms for Egypt, governorate and city/district pickers, Arabic and English names, "علامة مميزة" landmarks, building / floor / apartment, delivery addresses, importing old addresses typed as free text, "المحافظة مكتوبة بعشر طرق".
- **Skip when:** the app only stores a single free-text address that nobody filters, prices or reports on. Shipping fees per governorate are in `domains/commerce/shipping.md`.
- **Decision:** governorates and cities/districts are shared reference tables with stable codes, Arabic and English names and alternate spellings; an address stores the governorate and city ids plus structured fields (street, building, floor, apartment) and a free-text landmark, and anything that must not change later (orders, invoices, shipments) stores a snapshot of the formatted address. The server never picks a governorate by matching free text, except in a reviewed import. Field names and codes are defaults when the project has none; the owner's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Governorate picker plus free-text address lines |
| Standard | Governorate and city ids, structured fields, address book per customer, snapshots on orders, legacy import |
| Advanced | Map pin and coordinates, courier area codes, district-level zones, address validation services |

## Rules

### Minimum — always, never cut

- `Governorates (Id, Code, NameAr, NameEn, SortOrder, IsActive)` is reference data seeded by a migration with the same ids in every environment (`backend/data/seeding.md`); never a hard-coded array in the frontend, never free text in the address row.
- Never rely on a fixed count of governorates or delete a row: new administrative areas appear and names change; a row is deactivated, so old addresses still display.
- The client sends ids; the server checks they exist and are active for new addresses (`400` otherwise).
- Names are shown by the user's locale (`NameAr` / `NameEn`); sorting uses `SortOrder` or an Arabic collation, never byte order of the Arabic string.
- The landmark (`Landmark text`, length-capped, for example 200) is free text shown to couriers and staff, never parsed or validated beyond length and control characters.
- Addresses belong to a tenant's customer; every query, update and delete filters by tenant and owner (`backend/data/multi-tenancy.md`); another customer's address id → `404`.
- Every text field is length-capped at the edge (default: `Street` and `RecipientName` 200, `Building`, `Floor`, `Apartment` 20, `CityOther` 100) and at most 20 live addresses per customer; above → `400`.

### Standard — adds

- `Cities (Id, GovernorateId, NameAr, NameEn, IsActive)`; the address has `(GovernorateId, CityId)` with a composite foreign key to `Cities (GovernorateId, Id)`, so a city from another governorate is rejected by the database.
- Structured fields: `Street`, `Building`, `Floor`, `Apartment`, `Landmark`, `RecipientName`, `RecipientPhone` (E.164, `domains/egypt/phone-numbers.md`); postal code optional, never required.
- A city not in the list: `CityId` of an "Other" row plus `CityOther text`, flagged for an admin to add the city; checkout is not blocked when the governorate is known.
- Editing an address in the address book creates a new row and soft-deletes the old one (`IsDeleted`); orders keep their snapshot (`FormattedAddressAr`, ids and fields as JSON) so history never changes.
- `PlaceAliases (PlaceType, PlaceId, Alias)` holds alternate spellings in both languages ("6th of October", "6 أكتوبر", "اكتوبر"); aliases are stored in their normalised form (`domains/egypt/arabic-text-search.md`).
- Legacy import: a job normalises the free text, matches aliases, and sends anything without exactly one match to a review queue; it never defaults to Cairo.
- Reference tables are small: cached in memory with a long TTL and invalidated on edit (`backend/reliability/caching.md`).

### Advanced — adds

- Optional map pin: `Latitude numeric(9,6)`, `Longitude numeric(9,6)` with a range check; the pin never overrides the chosen governorate silently, a mismatch is flagged.
- Courier area codes in a mapping table `(CourierId, CityId, CourierAreaCode)`, not columns on `Cities`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| City id belonging to another governorate | Rejected by the composite foreign key → `400` |
| Governorate deactivated after addresses used it | Existing addresses and orders display normally; new addresses cannot select it |
| Import row "القاهره" / "القاهرة" / "Cairo" / "cairo " | All resolve through normalised aliases to the same governorate |
| Import row "October" (could be the city or a street name) | Exactly one alias match → used; several or none → review queue, never guessed |
| A new compound or village not in the cities list | Saved with "Other" plus `CityOther`, flagged for the admin |
| Building number typed in Arabic-Indic digits `١٢` | Stored as typed for display; normalised only in the search key |
| Landmark containing a phone number or emoji | Stored as text (length cap applies); never parsed into fields |
| Customer edits an address used by a shipped order | Order shows the snapshot taken at checkout |
| Data at 100×: 10M addresses | The address book is one read by `(TenantId, CustomerId)` returning at most 20 rows; reports group by `(TenantId, GovernorateId)`; reference tables stay in memory, so a checkout does no lookup query for names |
| Customer edits or reads an address id that belongs to another customer or tenant, or posts a 50 KB `Street` | `404` for the foreign id (owner and tenant in the `WHERE`); oversized fields → `400` before any write |
| Twice / parallel: double click saves the same new address twice | Partial unique index `(TenantId, CustomerId, AddressHash) WHERE IsDeleted = false` over the normalised fields: one row, the second request returns the existing address |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const Cities = pgTable("Cities", {
  Id: integer("Id").primaryKey(),
  GovernorateId: integer("GovernorateId").notNull().references(() => Governorates.Id),
  NameAr: text("NameAr").notNull(),
  NameEn: text("NameEn").notNull(),
  IsActive: boolean("IsActive").notNull().default(true),
}, (T) => [unique("CitiesGovernorateId").on(T.GovernorateId, T.Id)])

export const CustomerAddresses = pgTable("CustomerAddresses", {
  ...BaseColumns,
  CustomerId: uuid("CustomerId").notNull(),
  GovernorateId: integer("GovernorateId").notNull(),
  CityId: integer("CityId").notNull(),
  CityOther: text("CityOther"),
  Street: text("Street").notNull(),
  Building: text("Building"),
  Floor: text("Floor"),
  Apartment: text("Apartment"),
  Landmark: varchar("Landmark", { length: 200 }),
  RecipientPhone: text("RecipientPhone").notNull(),
  AddressHash: text("AddressHash").notNull(),
}, (T) => [
  foreignKey({ columns: [T.GovernorateId, T.CityId], foreignColumns: [Cities.GovernorateId, Cities.Id] }),
  uniqueIndex("CustomerAddressesHash").on(T.TenantId, T.CustomerId, T.AddressHash).where(sql`${T.IsDeleted} = false`),
])
```

`AddressHash` is a hash of the normalised structured fields; the `Floor` and `Building` columns are text because Egyptian values include "أرضي", "1 مكرر" and letters.

## Verify

- [ ] `[M]` Governorate names appear in no frontend constant; the picker loads from the API.
- [ ] `[M]` Inserting a city from another governorate fails at the database.
- [ ] `[S]` An order's displayed address is unchanged after the customer edits the address.
- [ ] `[S]` The import sends ambiguous and unmatched rows to review with row numbers.

## Pitfalls

- **Governorate as free text** → reports split across spellings → ids from a reference table.
- **Hard-coded list in the app** → a new area needs an app release → API-loaded reference data.
- **Orders pointing at the live address row** → history changes when the customer edits → snapshot.
- **Numeric `Floor` or `Building`** → "أرضي" and "12أ" rejected → text.

## Related

`domains/commerce/shipping.md` · `domains/egypt/arabic-text-search.md` · `domains/egypt/phone-numbers.md` · `backend/data/seeding.md` · `frontend/forms.md` · `frontend/rtl-i18n.md`
