# Google Sheets sync

- **Situation:** "the team keeps prices / stock / leads in a Google Sheet, read it into the system", "export orders to a sheet every hour", two-way sync with a sheet people edit, columns moved and the import broke, `429` from the Sheets API, a formula appeared in a cell we wrote, Arabic numbers in cells.
- **Skip when:** a one-time upload of an Excel or CSV file (`backend/files/idempotent-imports.md`, `backend/files/csv-edge-cases.md`); a report the client only views (`backend/reporting/scheduled-reports.md`). Google auth and quotas in general: `integrations/google-workspace-apis.md`.
- **Decision:** a sheet is an untrusted, human-edited data source: we read it by header names and a stable `Id` column (never by column letter or row number), with `UNFORMATTED_VALUE` and serial dates, validate each row at the edge into our types, quarantine bad rows with a status written back in one batch, and write only `RAW` values into ranges we own; reads and writes go through one per-spreadsheet job paced under the per-minute quotas. Quotas and options below come from Google's Sheets docs (late 2026): confirm in the current docs; names are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One-way import from one sheet, by a button or a schedule |
| Standard | Scheduled two-way flows, several tenants' sheets, status write-back, quota pacing |
| Advanced | Near-real-time via change triggers, large sheets, sheets as an ops console for staff |

## Rules

### Minimum — always, never cut

- Access: either the tenant shares the sheet with our service account's email (read-only unless we write), or the user grants `drive.file` through the Google picker; never ask for full Drive access to read one sheet.
- Read with `values.batchGet`, `valueRenderOption=UNFORMATTED_VALUE`, `dateTimeRenderOption=SERIAL_NUMBER`: numbers come as numbers, dates as day serials (a whole serial is a calendar date with no zone; a fractional date-time serial is read in the spreadsheet's time zone from its properties), never parsed from display text.
- Find columns by the header row's names (trimmed, matched through a declared alias list); a missing required header stops the run with `SHEET_HEADER_MISSING`; extra columns are ignored.
- Rows are keyed by an `Id` column we own (or a natural key the owner names, such as SKU); row numbers change when people sort, insert or delete.
- Every cell is input from a person: validate with Zod at the edge (string lengths, numeric ranges, Arabic-Indic digits and `٫` normalised as in `backend/data/money.md`, phones through `NormalizePhone`, name match keys through `NameKeyV2` while the original text is stored); an invalid row goes to `IntegrationIssues` with its sheet row number, the rest continue (the owner may choose all-or-nothing per sheet type).
- Write with `valueInputOption=RAW` for anything that came from users or our database: `USER_ENTERED` parses text as if typed, so `=IMPORTXML(...)` or `+1-2` become formulas (`security/csv-formula-injection.md`). `USER_ENTERED` only for formulas we author.
- The tenant is the connection's; a spreadsheet id is stored on the connection and never taken from a request body without checking it belongs to that tenant.

### Standard — adds

- Quotas (per minute): 300 reads and 300 writes per project, 60 per user per project; no daily cap. One job per spreadsheet at a time, batch requests (`batchGet`, `batchUpdate`) instead of one call per row, and exponential backoff with jitter on `429` up to 32–64 s.
- Requests that run over 180 s fail; keep payloads under about 2 MB: read in row windows (`A1:Z5000`, then the next) for big sheets.
- Write-back of statuses (`Imported`, error message) goes to a dedicated column we own, all rows in one `values.batchUpdate` per run.
- Exports into a sheet go to a tab we own, protected for staff edits where possible; we replace the data range in one batch, never row-by-row appends that race with people.
- Two-way sync: field ownership per column (`architecture/single-source-of-truth.md`); inbound edits to our columns are ignored and the cell is rewritten on the next export.
- Change detection for imports: a schedule (every 5–15 minutes) comparing a hash per row with the last imported hash; only changed rows are upserted.
- The connection stores the spreadsheet id, tab name (or sheet id, which survives renames) and the header map version; a renamed tab is found by its sheet id.

### Advanced — adds

- Faster imports through Drive's file `watch` on the spreadsheet (a "something changed" ping with no detail, then our diff) or an installable Apps Script `onEdit` trigger the client installs that calls our signed endpoint with the sheet id only.
- Sheets near the cell limit (10 million cells historically; check Google's current limit) are moved to a database-backed screen; Sheets is not a database.
- A staff-facing sheet as a lightweight console (approvals in a column) is read with the same validation and an audit row per applied change (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Staff move the "Price" column from C to F and insert a column | Headers mapped by name; import unaffected |
| Header renamed from "Price" to "السعر" | Matched through the alias list; an unknown header stops with `SHEET_HEADER_MISSING` and a message naming it |
| Two rows with the same `Id` or SKU | Both quarantined as `DUPLICATE_KEY`; neither applied until fixed |
| Cell `"١٬٢٥٠٫٥٠"` or `1250.5` in a price column | Both become `125050` piasters; `"12.505"` is quarantined, never rounded |
| Date cell `45930` (serial) | Converted to the calendar date 45,930 days after 1899-12-30, no time zone involved; a text date "3/4/2026" is ambiguous and quarantined |
| Customer name `=HYPERLINK("http://evil","Click")` exported | Written with `RAW`: appears as text, not a link or formula |
| Sheet unshared from our service account | `403` → connection `NeedsAttention`, one notification; no retry loop |
| Request names another tenant's spreadsheet id | Connection lookup with the caller's tenant → `404 CONNECTION_NOT_FOUND` |
| Data at 100×: a 50,000-row sheet, 20 columns | Read in 10 windows of 5,000 rows (well under 2 MB each), row hashes compared in memory, changed rows upserted in batches of 500 with one `inArray` lookup per batch; about 11 API calls per run (10 reads, 1 status write-back) |
| `429` at 60 requests per minute for one user during exports | Backoff with jitter; exports of many tenants share a project quota bucket so no single tenant takes it all |
| Twice / parallel: the schedule fires while a manual "sync now" runs | `singletonKey = ConnectionId` on a `stately`-policy queue: one running and at most one queued run, never two at once; upserts keyed by `Id` make the follow-up run harmless |

## Example — Standard, Bun + Drizzle

```ts
const PriceRow = z.object({
  Sku: z.string().trim().min(1).max(64),
  Price: z.union([z.number().nonnegative().max(1e9), z.string().max(24)]),
})

export async function ReadPriceSheet(Conn: TConnection) {
  const Range = encodeURIComponent(`'${String(Conn.Config.TabName).replaceAll("'", "''")}'!A1:Z5001`)
  const Url = `https://sheets.googleapis.com/v4/spreadsheets/${Conn.Config.SpreadsheetId}/values/${Range}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`
  const Res = await OutboundFetch(Url, { Provider: "GoogleSheets", method: "GET", Idempotent: true, headers: { Authorization: `Bearer ${await SheetsToken(Conn)}` } })
  if (Res.status === 403) throw new ConnectionAuthError(Conn.Id)
  if (!Res.ok) throw new AppError("PROVIDER_REJECTED", 502, { Provider: "GoogleSheets", Status: Res.status })
  const Values = z.object({ values: z.array(z.array(z.unknown()).max(200)).max(5001).optional() }).parse(await Res.json()).values ?? []
  const [Header = [], ...Rows] = Values
  const Columns = MapHeaders(Header.map((H) => String(H).trim()), { Sku: ["SKU", "كود الصنف"], Price: ["Price", "السعر"] })
  return Rows.map((Cells, Index) => {
    const Parsed = PriceRow.safeParse({ Sku: Cells[Columns.Sku], Price: Cells[Columns.Price] })
    if (!Parsed.success) return { Ok: false as const, RowNumber: Index + 2, Code: "INVALID_ROW" }
    const PriceMinor = ParseSheetMoney(Parsed.data.Price, "EGP")
    return PriceMinor === null ? { Ok: false as const, RowNumber: Index + 2, Code: "INVALID_PRICE" } : { Ok: true as const, Sku: Parsed.data.Sku, PriceMinor }
  })
}
```

`MapHeaders` throws `SHEET_HEADER_MISSING` (`400` in a manual run, an `IntegrationIssues` row in a scheduled one) when a required alias is absent. `ParseSheetMoney` turns a JS number into a decimal string with at most the currency's decimals (rejecting more) and passes strings to `ToMinor`; it returns `null` instead of throwing. The caller upserts valid rows and writes statuses back in one `values.batchUpdate` with `valueInputOption=RAW`. Windows after the first 5,000 rows repeat the read with the next range.

## Verify

- [ ] `[M]` Moving and renaming (via alias) columns does not change the import result.
- [ ] `[M]` A cell exported with `=1+1` reads back from the sheet as the text `=1+1`.
- [ ] `[S]` A sheet of 1,000 rows with 3 invalid rows imports 997 and writes 3 error statuses in one API call.
- [ ] `[S]` 30 tenants exporting at once stay under 300 writes per minute with no failed run.
- [ ] `[A]` A Drive change ping triggers one diff run, not one per edit.

## Pitfalls

- **Reading formatted values and parsing "1,250.50 ج.م"** → locale-dependent breakage → `UNFORMATTED_VALUE`.
- **`USER_ENTERED` for exported user data** → formula injection into the client's sheet → `RAW`.
- **Keying rows by row number** → a sort reassigns prices to the wrong products → an `Id` or SKU column.

## Related

`integrations/google-workspace-apis.md` · `backend/files/idempotent-imports.md` · `security/csv-formula-injection.md` · `architecture/single-source-of-truth.md` · `backend/data/money.md` · `integrations/per-tenant-connections-credentials.md`
