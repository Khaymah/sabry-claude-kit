# Multi-country localisation (Egypt and the Gulf)

- **Situation:** an Egyptian product opening in Saudi Arabia, the UAE, Kuwait, Qatar, Bahrain or Oman: currency and decimals (KWD has 3), VAT or no VAT per country, tax ids, phone codes, IDs, weekends, time zones, Arabic-Indic vs Latin digits ("ar-AE shows English numbers, ar-SA doesn't"), Hijri on Saudi documents, address formats, country words ("محافظة" vs "منطقة"), one tenant with branches in two countries.
- **Skip when:** the app serves one country. The details per topic live in their own files: `domains/mena/gulf-phone-id-formats.md`, `domains/mena/saudi-vat.md`, `domains/mena/uae-vat.md`, `domains/egypt/weekend-business-days.md`, `domains/egypt/hijri-dates.md`, `frontend/arabic-latin-numerals.md`, `frontend/rtl-i18n.md`. Hosting data in a country is `architecture/data-residency-multi-region.md`.
- **Decision:** five settings are kept apart and never derived from each other: the legal country of the selling entity (decides tax, invoice rules, ids and e-invoicing), the document currency (decides minor-unit exponent), the branch zone and calendar (decide days and hours), the formatting locale (country tag plus the tenant's explicit digit choice, plus the calendar when Hijri is shown), and the viewer's UI language; each comes from a `Countries` reference row and the tenant's or entity's settings, and every `Intl` tag is built explicitly with `-u-nu-` (and `-u-ca-` for Hijri), because ICU defaults differ per country. Values in the country table are defaults to confirm per country; the owner's and accountant's choices win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One extra country: a country row, currency exponent, explicit `Intl` tags, phone country |
| Standard | Several countries: per-entity tax engine, per-country ids and calendars, address forms, country message overrides |
| Advanced | One tenant with legal entities in several countries, inter-company invoices, data residency |

## Rules

### Minimum — always, never cut

- `Countries (Code, Currency, DialCode, Zone, IntlRegion, WeekendCalendarId, TaxEngine, EInvoicing, IdTypes, ShowHijri, IsActive)` is reference data seeded by a migration and reviewed by the owner; no `if (Country === "SA")` spread across the code.
- Money is integer minor units with the exponent from `CURRENCY_EXPONENT` (`backend/data/money.md`): EGP, SAR, AED, QAR 2; KWD, BHD, OMR 3. A currency missing from the table (QAR today) is added in a reviewed change with tests; `Intl`'s `maximumFractionDigits` agrees with these (checked under Bun 1.4 and Node 22).
- Format money with `FormatMoney` of `frontend/rtl-i18n.md` (decimal string into `Intl`, never a float) and a tag from `LocaleTag`; never bare `ar` or a country tag without `-u-nu-`: `ar-AE` defaults to Latin digits while `ar-EG`, `ar-SA`, `ar-KW`, `ar-QA`, `ar-BH` and `ar-OM` default to Arabic-Indic (ICU in Bun 1.4 and Node 22).
- Phones via `NormalizePhone` and the picked country (`domains/mena/gulf-phone-id-formats.md`); names via `NameKeyV2` for every country.
- Tax is computed by the engine of the selling entity's country with dated `TaxRates` rows; a country with no VAT stores zero tax with a reason, never a missing value.
- Every per-country setting read is tenant-scoped; a tenant cannot read or edit another tenant's entity settings (`404`).

### Standard — adds

- Legal entities: `Entities (Id, TenantId, Country, Currency, TaxId, …)`; every invoice, payout and price list belongs to one entity; branches belong to an entity and carry their zone and calendar.
- Time zones: `Africa/Cairo` (DST since 2023), `Asia/Riyadh`, `Asia/Dubai`, `Asia/Kuwait`, `Asia/Qatar`, `Asia/Bahrain`, `Asia/Muscat`; always IANA names (`backend/data/time-zones.md`).
- Weekends and banking days per country come from calendars (`domains/egypt/weekend-business-days.md`): Egypt and the other Gulf states Friday–Saturday, the UAE Saturday–Sunday since 2022.
- Hijri shown beside Gregorian where `ShowHijri` is on (Saudi documents usually), with `islamic-umalqura` named (`domains/egypt/hijri-dates.md`).
- Messages: one `ar` catalogue plus small country overrides (`ar-SA`, `ar-AE`) for words that differ (governorate vs region or emirate, currency names); fallback `ar-XX` → `ar` → `en`.
- Address forms per country from the country row (`frontend/address-forms.md`): Egypt governorate and city; Saudi region, city, district and the national address fields; UAE emirate and area with no postal code. Postal codes are optional unless the country's carrier requires them.

### Advanced — adds

- Inter-company invoices between entities in different countries follow both countries' rules and currencies (`domains/accounting/multi-currency.md`).
- Data residency per entity when a client or law requires it (`architecture/data-residency-multi-region.md`).

## Country table (seed values to confirm, 2026-12)

| Code | Currency (exponent) | Zone | Dial | VAT (dated row to confirm) | E-invoicing |
|---|---|---|---|---|---|
| EG | EGP (2) | Africa/Cairo | +20 | 14% (`domains/billing/vat-egypt.md`) | ETA (`domains/accounting/e-invoice-egypt.md`) |
| SA | SAR (2) | Asia/Riyadh | +966 | 15% from 2020-07-01 | ZATCA (`domains/mena/saudi-zatca-e-invoicing.md`) |
| AE | AED (2) | Asia/Dubai | +971 | 5% from 2018-01-01 | Through an ASP from the tenant's phase (`domains/mena/uae-vat.md`) |
| BH | BHD (3) | Asia/Bahrain | +973 | 10% from 2022-01-01 | Confirm |
| OM | OMR (3) | Asia/Muscat | +968 | 5% from 2021-04-16 | Confirm |
| KW | KWD (3) | Asia/Kuwait | +965 | None at the time of writing | Confirm |
| QA | QAR (2) | Asia/Qatar | +974 | None at the time of writing | Confirm |

## Edge cases

| Case | Expected behaviour |
|---|---|
| `150050` minor units in KWD | `150.050 د.ك.` (3 decimals), never `1,500.50` |
| Arabic UI for a UAE tenant with no digit choice stored | Tag built with the tenant's explicit choice (default Latin for AE, Arabic-Indic for SA and EG as the owner sets); never left to ICU |
| Saudi invoice with Hijri | Tag `ar-SA-u-ca-islamic-umalqura-nu-arab` gives `١ رمضان ١٤٤٧ هـ` for 2026-02-18 |
| Egyptian tenant opens a Riyadh branch | Branch zone `Asia/Riyadh`, Saudi calendar; invoices from the Saudi entity use the Saudi engine; Egyptian branches unchanged |
| Kuwaiti sale | Tax engine "none": zero tax with reason `NoVatInCountry`; the row changes if Kuwait introduces VAT, from its effective date |
| Viewer reads in English while the entity is Saudi | UI in English, amounts in SAR with an `en-SA` tag, Arabic still required on the invoice document per the accountant |
| A tenant changes its country after issuing invoices | Refused for entities with issued documents (`409 ENTITY_HAS_DOCUMENTS`); a new entity is created instead |
| A request carries another tenant's `EntityId` | `404`; entity loaded with `TenantId` |
| Data at 100×: a report over 7 countries and 2 million invoices | Grouped by `(EntityId, Currency)` in SQL; totals never added across currencies without a stated conversion |
| Twice / parallel: two admins activate the same country for an entity | Unique `(TenantId, Country, TaxId)` on entities; the second gets `409` |

## Example — Standard, Bun

```ts
import { FormatMoney } from "@app/i18n/Format"

type TCountryRow = { Code: string; IntlRegion: string; ShowHijri: boolean }

export function LocaleTag(Country: TCountryRow, Lang: "ar" | "en", LatinDigits: boolean, WithHijri = false) {
  const Extensions = [WithHijri && Country.ShowHijri ? "ca-islamic-umalqura" : "", `nu-${LatinDigits || Lang === "en" ? "latn" : "arab"}`].filter(Boolean)
  return `${Lang}-${Country.IntlRegion}-u-${Extensions.join("-")}`
}

export const EntityMoney = (AmountMinor: bigint, Currency: string, Country: TCountryRow, Lang: "ar" | "en", LatinDigits: boolean) =>
  FormatMoney(AmountMinor, Currency, LocaleTag(Country, Lang, LatinDigits))
```

Checked under Bun 1.4 with `FormatMoney` from `rtl-i18n.md`: `LocaleTag(SA, "ar", false, true)` is `ar-SA-u-ca-islamic-umalqura-nu-arab` and formats 2026-02-18 as `١ رمضان ١٤٤٧ هـ`; `EntityMoney(150050n, "KWD", KW, "ar", true)` gives `150.050 د.ك.` with direction marks; `ar-AE-u-nu-arab` gives Arabic-Indic digits although bare `ar-AE` gives Latin.

## Verify

- [ ] `[M]` `grep -rn 'NumberFormat("ar\|DateTimeFormat("ar' src/` finds only calls built by `LocaleTag`.
- [ ] `[M]` A KWD amount round-trips through the API and the PDF with 3 decimals.
- [ ] `[S]` At 21:30 UTC in January (23:30 Cairo, 00:30 Riyadh) the Riyadh branch is already on the next local date and the Cairo branch is not; in July (both +3) they agree.
- [ ] `[A]` A report never sums SAR and EGP into one total.

## Pitfalls

- **Country from the UI language** → an Egyptian user reading Arabic gets Saudi tax → legal country from the entity.
- **Two decimals assumed everywhere** → KWD amounts off by a factor of ten → exponent table.
- **Bare country tags** → digits change between `ar-AE` and `ar-SA` screens of one tenant → explicit `-u-nu-`.

## Related

`frontend/rtl-i18n.md` · `frontend/arabic-latin-numerals.md` · `backend/data/money.md` · `domains/mena/gulf-phone-id-formats.md` · `domains/mena/saudi-vat.md` · `domains/mena/uae-vat.md` · `architecture/data-residency-multi-region.md`
