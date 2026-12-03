# Excel generation (formatted workbooks)

- **Situation:** "download the customer statement as Excel", a formatted report with totals, several sheets, Arabic right-to-left sheets, amounts that Excel can sum, dates that show the wrong hour, phone numbers losing the leading zero, "Excel says the file is corrupt", sheet names with `/` or longer than 31 characters, a client's own template.
- **Skip when:** plain data dumps where CSV is enough (`backend/files/import-export.md`); hundreds of thousands of rows, snapshots, export permissions and the streaming writer: `backend/reporting/large-exports.md`. This file covers how a workbook's cells, formats and sheets are built.
- **Decision:** workbooks are built with `exceljs` from typed column definitions: every column has one cell type and number format, money becomes numeric cells from minor units with the currency's exponent (text above 15 significant digits), ids and phones are text, instants are real Excel dates holding the tenant's local wall time, user text is always a string cell (never a formula or a non-https link), and totals are `SUM` formulas whose cached result is the integer total we computed. Library, formats and layout are defaults when the project has none; the owner's template and the project's existing exports win. Tenant-scoped data, the string-cell rule and exact money totals are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One sheet of typed columns with a header row |
| Standard | Statements and reports for clients: number formats, totals, RTL, several sheets, generated in a job above the sync cap |
| Advanced | Client templates, conditional formatting, protected sheets, very large formatted workbooks |

## Rules

### Minimum — always, never cut

- One column definition per field: `Header`, `Key`, `Width`, cell kind (`Text`, `Integer`, `Money`, `Date`, `DateTime`) and `NumFmt`; rows are added by key, never by position in an array that can drift.
- Ids, order numbers, phones, national ids and anything with leading zeros or over 15 digits are text cells with `numFmt: "@"`.
- Money: `Number(Minor) / 10 ** Exp` only at the cell, only when `|Minor| < 10^15`; otherwise the formatted string. Format from the exponent (`#,##0.00` for EGP, `#,##0.000` for KWD); never round amounts in JavaScript (`backend/data/money.md`).
- Every user-supplied value is a string cell; never `{ formula: … }` built from data; hyperlinks only for `https:` URLs we generate, other URLs as plain text.
- Text over 32,767 characters (Excel's cell limit) is cut with `…`; more than 1,048,576 rows never reaches this code (`backend/reporting/large-exports.md`).
- Data is loaded through the same tenant-scoped query and permission as the screen.

### Standard — adds

- Instants are written as Excel dates of the local wall time in the tenant's zone (`exceljs` stores a JS `Date` as its UTC moment): convert with `ExcelLocal(At, Zone)`; the header says the zone (`التاريخ (القاهرة)` / `Date (Africa/Cairo)`).
- Totals: `{ formula: "SUM(D2:D41)", result: <integer total converted once> }`, so the file shows the right total before recalculation and stays live if the user edits a line.
- Sheet names pass `SafeSheetName`: `: \ / ? * [ ]` replaced, no leading or trailing `'`, at most 31 characters, unique ignoring case, never `History`.
- Arabic users get `views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }]`, Arabic headers and `autoFilter` on the header row.
- Styles are set on columns or whole rows, not cell by cell: thousands of distinct style objects bloat the file and memory.
- Above the sync cap (default 5,000 rows), the workbook is built in a job and downloaded later (`backend/api/long-running-operations.md`); the in-memory `Workbook` is used up to ~50,000 rows, the streaming `WorkbookWriter` above.

### Advanced — adds

- Client templates are loaded and filled only after testing that `exceljs` round-trips them: charts, pivot tables and some drawings may be dropped on save.
- Protected sheets (`sheet.protect(Password, Options)`) only to prevent accidental edits; never as security for hidden data, which is simply not written.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Phone `01012345678` and order number `1234567890123456789` | Text cells; Excel shows every digit and the leading zero |
| Payment at `2026-10-29T21:30:00Z` for a Cairo tenant | Cell shows `2026-10-29 23:30` (tzdata: DST ends at local midnight that night, so `20:30Z` also shows 23:30 and the sheet keeps UTC order); a July `21:30Z` shows `00:30` next day; never the UTC hour |
| Amount `125050` minor EGP and `1250500` minor KWD | Numeric `1250.50` with `#,##0.00`, and `1250.500` with `#,##0.000`; both summable |
| Amount of `10^16` minor units | Written as the formatted text with the currency; Excel cannot hold it exactly as a number |
| Description `=HYPERLINK("http://evil.example","Click")` | String cell: displayed as typed, never evaluated |
| Customer website `javascript:alert(1)` | Plain text; only generated `https:` links become hyperlinks |
| Sheet per branch named `فرع: المعادي / الجديدة` and another `فرع المعادي` | Sanitised to `فرع  المعادي   الجديدة` (cut to 31), the second kept; a case-insensitive clash gets ` (2)` |
| Attacker: `GET /customers/<another tenant's Id>/statement.xlsx` | Customer loaded with the tenant filter → `404 CUSTOMER_NOT_FOUND`; no workbook built |
| Statement with 0 lines | Header and a plain `0` total cell (no `SUM` over an empty range, which would be circular); the file opens without a repair prompt |
| Data at 100×: a 200,000-row statement | Above the sync cap → job; streaming writer with column styles; memory flat; file built once and downloaded through a signed link |
| Twice / parallel: user clicks "Download Excel" twice | Below the cap: two identical files built from the same query; above it the operation dedupe returns the first `OperationId` |

## Example — Standard, Bun + exceljs

```ts
import ExcelJS from "exceljs"

export function ExcelLocal(At: Date, Zone: string) {
  const P = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: Zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
    .formatToParts(At).map((X) => [X.type, X.value]))
  return new Date(Date.UTC(+P.year, +P.month - 1, +P.day, +P.hour, +P.minute, +P.second))
}

export function MinorToCell(Minor: bigint, Currency: string): number | string {
  if (Minor >= 10n ** 15n || Minor <= -(10n ** 15n)) return MinorToDecimalString(Minor, Currency)
  return Number(Minor) / 10 ** CURRENCY_EXPONENT[Currency]
}

export const MoneyFormat = (Currency: string) => (CURRENCY_EXPONENT[Currency] === 0 ? "#,##0" : `#,##0.${"0".repeat(CURRENCY_EXPONENT[Currency])}`)

export function SafeSheetName(Name: string, Used: Set<string>) {
  let Base = Name.replace(/[:\\/?*[\]]/g, " ").trim().slice(0, 31).replace(/^'+|'+$/g, "").trim() || "Sheet"
  if (Base.toLowerCase() === "history") Base = "History 1"
  let Candidate = Base
  for (let N = 2; Used.has(Candidate.toLowerCase()); N++) Candidate = `${Base.slice(0, 31 - ` (${N})`.length)} (${N})`
  Used.add(Candidate.toLowerCase())
  return Candidate
}

export async function BuildStatement(S: TStatement, Zone: string, Arabic: boolean) {
  const Book = new ExcelJS.Workbook()
  const Sheet = Book.addWorksheet(SafeSheetName(S.CustomerName, new Set()), { views: [{ state: "frozen", ySplit: 1, rightToLeft: Arabic }] })
  Sheet.columns = [
    { header: Arabic ? "التاريخ (القاهرة)" : `Date (${Zone})`, key: "At", width: 20, style: { numFmt: "yyyy-mm-dd hh:mm" } },
    { header: Arabic ? "رقم المستند" : "Document", key: "Number", width: 20, style: { numFmt: "@" } },
    { header: Arabic ? "البيان" : "Description", key: "Description", width: 45 },
    { header: Arabic ? "المبلغ" : "Amount", key: "Amount", width: 16, style: { numFmt: MoneyFormat(S.Currency) } },
  ]
  for (const L of S.Lines) Sheet.addRow({ At: ExcelLocal(L.At, Zone), Number: L.Number, Description: L.Description.slice(0, 32_000), Amount: MinorToCell(L.AmountMinor, S.Currency) })
  const LastLine = Sheet.rowCount
  const Total = S.Lines.reduce((Sum, L) => Sum + L.AmountMinor, 0n)
  const TotalCell = MinorToCell(Total, S.Currency)
  const AllNumeric = typeof TotalCell === "number" && S.Lines.every((L) => typeof MinorToCell(L.AmountMinor, S.Currency) === "number")
  const TotalRow = Sheet.addRow({ Description: Arabic ? "الإجمالي" : "Total" })
  TotalRow.getCell("Amount").value = S.Lines.length && AllNumeric ? { formula: `SUM(D2:D${LastLine})`, result: TotalCell } : TotalCell
  TotalRow.font = { bold: true }
  Sheet.autoFilter = { from: "A1", to: { row: 1, column: 4 } }
  return Buffer.from(await Book.xlsx.writeBuffer())
}
```

The header text uses the tenant's zone name; the Arabic label here assumes Cairo. `CURRENCY_EXPONENT` and `MinorToDecimalString` are the money helpers (`backend/data/money.md`). The total is a plain value, not a formula, when there are no lines (`SUM(D2:D2)` would point at the total cell itself, a circular reference) or when any amount had to be written as text (`SUM` skips text, so a recalculation would be wrong). Run with exceljs 4.4.0: a value starting with `=` is stored as a shared string, and a re-read file returns the formula with its cached result. The route sends it with `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` and the file name rules of `backend/api/file-downloads.md`.

Other stacks: Python `openpyxl` (`write_only=True` for size), .NET `ClosedXML`; same rules on types, dates and sheet names.

## Verify

- [ ] `[M]` Leading-zero phones and 19-digit ids open unchanged in Excel and LibreOffice.
- [ ] `[M]` A cell value starting with `=` is shown as text, not evaluated.
- [ ] `[S]` A payment at 21:30 UTC in summer shows 00:30 the next day for a Cairo tenant.
- [ ] `[S]` The total cell equals the system total exactly; editing a line recalculates it.
- [ ] `[S]` A sheet name of 40 characters with `/` and `:` opens without a repair prompt.
- [ ] `[A]` The client template round-trips through `exceljs` with its charts intact (or the gap is documented).

## Pitfalls

- **Passing a UTC `Date` to `exceljs`** → every time is shifted by the zone offset → `ExcelLocal`.
- **`toFixed(2)` strings for amounts** → Excel cannot sum them → numeric cells with a format.
- **Sheet names straight from user data** → "We found a problem with some content" on open → `SafeSheetName`.

## Related

`backend/reporting/large-exports.md` · `backend/files/import-export.md` · `backend/data/money.md` · `backend/data/time-zones.md` · `backend/api/file-downloads.md` · `backend/files/csv-edge-cases.md`
