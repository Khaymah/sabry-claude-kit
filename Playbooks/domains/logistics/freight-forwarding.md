# Freight forwarding jobs

- **Situation:** a freight forwarder or clearing company: sea FCL and LCL, air freight, import and export jobs, quotes from shipping lines and airlines that expire, house and master bills of lading (HBL, MBL), air waybills, container numbers, W/M for LCL and chargeable weight for air, demurrage and detention, freight in USD with local charges in EGP, "the job lost money and nobody knew", "فاتورة الخط الملاحي جت بعد ما قفلنا الملف".
- **Skip when:** parcel courier work (`domains/logistics/zones-pricing.md`, `domains/logistics/volumetric-weight-pricing.md`); express shipping through Aramex or DHL accounts (`integrations/aramex-dhl.md`). The customs case on a shipment is `domains/logistics/international-customs.md`; landed cost for an importer's own books is `domains/accounting/landed-cost.md`.
- **Decision:** the unit of work is a `FreightJob` (the file) with its own cost sheet: every charge is a line on the buy side (supplier, currency, amount) or the sell side (customer, currency, amount) in its original currency with a dated exchange-rate reference, moving `Estimated → Accrued → Invoiced`; the job closes only when every buy line is matched to a supplier invoice and every sell line is invoiced, so job profit is actual, not quoted. Charge codes, statuses and codes are defaults when the project has none; integer minor units per currency, dated rates, unique supplier invoice numbers and the tenant filter stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One office, jobs with buy and sell lines, invoices out, supplier invoices in, profit per job |
| Standard | Quotes with carrier rate validity, HBL/MBL and AWB numbering, container tracking, demurrage and detention alerts, multi-currency |
| Advanced | LCL consolidation into containers, agent network settlements, credit control before cargo release, DCSA-style carrier event feeds |

## Rules

### Minimum — always, never cut

- Money per `backend/data/money.md`: `AmountMinor bigint` + `Currency`; freight usually in USD, local charges (port handling, delivery order, clearance) in EGP; never add different currencies; profit in the base currency uses the line's stored rate (`domains/accounting/multi-currency.md`).
- `JobCharges(JobId, ChargeCode, Side, PartyId, Currency, AmountMinor, FxRateId, Status, InvoiceId, SupplierInvoiceId)`; sell lines invoiced become read-only; corrections are credit notes and new lines (`domains/accounting/credit-notes.md`).
- Supplier invoices are unique per `(TenantId, SupplierId, SupplierInvoiceNo)` → a second entry is `409 DUPLICATE_SUPPLIER_INVOICE`, the classic double payment of a shipping line.
- Container numbers pass ISO 6346 (4 letters ending in U, J or Z, 6 digits, check digit); air waybills pass the 3-digit prefix + 8-digit rule (last digit = first 7 serial digits mod 7); bad numbers → `400 VALIDATION_FAILED` with the field.
- Every query and UPDATE carries `TenantId`; branch staff see their branch's jobs (`backend/auth/scoped-access.md`); a customer portal user sees only his own jobs; anything else → `404`.

### Standard — adds

- Chargeable quantity is computed on the server: air = `max(actual kg, cm³ / 6000)` rounded up to 0.5 kg (IATA convention; confirm the airline's); LCL = `max(CBM, tonnes)` with a minimum of 1 W/M; FCL per container type (`20GP`, `40HC`, `40RF`); quantities in integer grams and cm³.
- Quotes take rates with their validity (ocean rates often move every two weeks); the quote's `ValidUntil` is the earliest validity of its buy rates; booking on an expired quote → `409 QUOTE_EXPIRED`.
- HBL and job numbers from `NextNumber(Tx, TenantId, "Hbl", Year)` (`backend/data/ids-and-numbers.md`); the MBL and carrier booking numbers are stored as received, unique per carrier; B/L amendments are new versions, never edits of an issued one.
- Demurrage (container at the port after discharge) and detention (container outside after gate-out) count calendar days from the port's local date with the free days of the carrier contract; the daily estimate is a line `Estimated`, alerts fire 2 days before free time ends, and the carrier's invoice replaces the estimate.
- Closing: guarded `Delivered → Closed` only when no buy line is unmatched and no sell line uninvoiced; otherwise `409 JOB_NOT_CLOSABLE` listing the lines. A supplier invoice arriving after close reopens the job through an approval (`backend/workflows/approvals.md`) and posts in the open accounting period (`domains/accounting/period-close.md`).
- Cargo release (delivery order, telex release) to a customer with unpaid invoices or over the credit line is blocked: `409 RELEASE_BLOCKED` with the amounts (`domains/fintech/credit-limits.md`); an override needs a manager and is audited.

### Advanced — adds

- LCL consolidation: a master job (the container) with house jobs; shared costs allocated by W/M with integer allocation that sums exactly (`backend/data/money.md` `Allocate`).
- Agent network: overseas agents are both suppliers and customers; a periodic agent statement nets both sides by currency.
- Carrier and terminal events (DCSA-style `Gate out`, `Loaded`, `Discharged`) are stored raw, deduped and mapped to job milestones by time, like `domains/commerce/shipping.md` webhooks.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Container `CSQU3054383` | Check digit 3 is valid; `CSQU3054384` → `400 VALIDATION_FAILED` on `ContainerNo` |
| AWB `176-12345675` | Valid (1234567 mod 7 = 5); `176-12345670` → `400` |
| LCL 0.4 CBM, 300 kg | 1 W/M (minimum); priced at 1 × the W/M rate |
| LCL 2.5 CBM, 1,800 kg | 2.5 W/M (volume governs) |
| Air piece 120 × 80 × 100 cm, 150 kg | 960,000 cm³ / 6000 = 160 kg → chargeable 160 kg |
| Shipping line invoice 2,000.00 USD at invoice-date rate differs from the accrual rate | Buy line takes the invoice amount and its dated rate; the difference shows as job variance, never edits the sell side |
| Discharge 2026-03-01, 7 free days, discharge day counted as day 1 (the carrier contract decides) | Demurrage from 2026-03-08 (port local date); estimate line grows daily until gate-out |
| The same supplier invoice number entered by two accountants | Unique key → the second gets `409 DUPLICATE_SUPPLIER_INVOICE` |
| Customer portal user requests another customer's job or another tenant's | `404`; job numbers are not secrets, the lookup filters customer and tenant |
| Data at 100×: 20k jobs a year with 30 lines each | Job profit kept as cached sums per currency updated in the line's transaction; lists read `(TenantId, BranchId, Status, CreatedAt)` keyset pages; no profit computed by summing all lines per list row |
| Twice / parallel: two users close the same job | Guarded `Delivered → Closed`; the second gets `409 JOB_NOT_CLOSABLE` with the current status |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Iso6346 = "0123456789A?BCDEFGHIJK?LMNOPQRSTU?VWXYZ"

export function IsValidContainerNo(Input: string) {
  const C = Input.trim().toUpperCase()
  if (!/^[A-Z]{3}[UJZ]\d{7}$/.test(C)) return false
  let Sum = 0
  for (let I = 0; I < 10; I++) Sum += Iso6346.indexOf(C[I]) * 2 ** I
  return (Sum % 11) % 10 === Number(C[10])
}

export function IsValidAwb(Input: string) {
  const M = /^(\d{3})-?(\d{7})(\d)$/.exec(Input.trim())
  return !!M && Number(M[2]) % 7 === Number(M[3])
}

export function AirChargeableGrams(Pieces: { Grams: number; L: number; W: number; H: number }[], DivisorCm3PerKg = 6000) {
  const Actual = Pieces.reduce((S, P) => S + P.Grams, 0)
  const Volume = Pieces.reduce((S, P) => S + P.L * P.W * P.H, 0)
  const VolumetricG = Math.ceil((Volume * 1000) / DivisorCm3PerKg)
  return Math.ceil(Math.max(Actual, VolumetricG) / 500) * 500
}

export function LclRevenueTonsMilli(Cm3: number, Grams: number) {
  const Cbm = Math.ceil(Cm3 / 1000)
  const Tonnes = Math.ceil(Grams / 1000)
  return Math.max(Cbm, Tonnes, 1000)
}
```

`LclRevenueTonsMilli` returns thousandths of a W/M (`1000` = 1 W/M) so the rate multiplication stays in integers: `RateMinor * WM / 1000n` rounded once by the stated rule. Dimensions are whole centimetres here. Typechecked with TypeScript 5.9; the container, AWB, air and LCL rows above were run through these functions with Bun.

Other stacks: the same check-digit tables; never validate container numbers by regex alone.

## Verify

- [ ] `[M]` `CSQU3054383` passes and `CSQU3054384` fails; `176-12345675` passes.
- [ ] `[M]` A second supplier invoice with the same number for the same supplier is rejected.
- [ ] `[S]` A job with one unmatched buy line cannot close (409 listing the line).
- [ ] `[S]` Releasing cargo for a customer over the credit line returns `409 RELEASE_BLOCKED`.
- [ ] `[A]` Consolidated LCL costs allocated by W/M sum exactly to the container cost.

## Pitfalls

- **Profit from the quote** → jobs look profitable until the line's late invoice → close only on matched actuals.
- **One currency column for everything** → USD freight added to EGP port charges → amount plus currency per line, dated rates.
- **Container numbers as free text** → tracking and demurrage lost on a typo → ISO 6346 check digit.
- **Demurrage counted from the server's UTC date** → a day off at the free-time boundary → port local date.

## Related

`domains/logistics/international-customs.md` · `domains/accounting/multi-currency.md` · `domains/accounting/fx-revaluation.md` · `domains/accounting/landed-cost.md` · `domains/fintech/credit-limits.md` · `backend/data/ids-and-numbers.md` · `backend/workflows/approvals.md` · `integrations/aramex-dhl.md`
