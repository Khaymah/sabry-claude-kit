# CSV edge cases

- **Situation:** "the import breaks on some files", commas or line breaks inside a cell, files saved by Excel with `;` instead of `,`, Arabic turning into `Ø§Ù„` or `????`, the first column never matches because of an invisible character, error row numbers that don't match Excel, `(1,250.00)` negative amounts, `1.23E+15` ids, a CSV export where Excel drops leading zeros.
- **Skip when:** the import flow itself (upload → validate → preview → apply, API schemas per row, chunked upserts, formula escaping on export) is in `backend/files/import-export.md`; safe repeats and resume in `backend/files/idempotent-imports.md`. This file covers the bytes, delimiters, headers and values of CSV files.
- **Decision:** a CSV is decoded and parsed by rules, never by `split`: encoding from the BOM or strict UTF-8 with a Windows-1256 fallback shown in the preview, one delimiter detected on the header line (or chosen by the user), headers matched through an alias table folded with `NameKeyV2`, a real streaming parser (`csv-parse`) with record, column and size limits, every value parsed by its column type with the locale the user declared, and errors reported by record number as Excel shows it. Limits and aliases are defaults when the project has none; the project's template and parser win. Bounds on size, rows, columns and cell length, and rejection instead of guessing, are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any CSV import: real parser, encoding, headers, bounds |
| Standard | Files from Excel and other systems: delimiter detection, typed values per locale, Arabic headers |
| Advanced | Recurring feeds from partner systems: per-partner dialect profiles, schema drift alerts |

## Rules

### Minimum — always, never cut

- Never `Text.split("\n")` or `Line.split(",")`: quoted cells contain commas, doubled quotes (`""`) and line breaks.
- Encoding: UTF-8 BOM `EF BB BF` → UTF-8; `FF FE` → UTF-16LE (Excel "Unicode Text", usually tab-separated); otherwise strict UTF-8 (`TextDecoder("utf-8", { fatal: true })`), and only on failure Windows-1256 via `iconv-lite`, with the detected encoding shown in the preview for the user to confirm.
- Bounds checked while streaming: file size (default 20 MB), records (default 100,000), columns (default 100), record size (`max_record_size` 64 KB); over any → `400` with the limit, before anything is applied.
- Headers: BOM stripped, trimmed, folded with `NameKeyV2` and matched to an alias table (`"الاسم"`, `"الإسم"`, `"Name"` → `Name`); a duplicate mapped header → `400 CSV_DUPLICATE_HEADER`; a missing required one → `400 CSV_MISSING_COLUMN` listing all missing names; unknown columns are listed as ignored.
- A record with a different number of fields than the header is a row error (`CSV_COLUMN_COUNT`), never a crash of the whole import.
- Row numbers in errors are the record's position as Excel shows it (header = 1), not the physical line, which differs when a cell contains line breaks.

### Standard — adds

- Delimiter: the user's choice, else detected once on the header line among `,` `;` tab `|` by count outside quotes; zero found with more than one expected column → `400 CSV_DELIMITER_UNKNOWN`.
- Values by column type and the declared locale: Arabic-Indic digits mapped; thousands separator removed only for the locale's separator; `(1,250.00)` and `1,250.00-` read as negative only in money columns; `%` only in percent columns; scientific notation (`1.23E+15`) in id, phone or code columns → `CSV_NUMBER_MANGLED` (Excel destroyed the value); amounts to minor units by `ToMinor` (`backend/data/money.md`).
- Dates in the template's declared format only (`yyyy-mm-dd` default); `03/04/2026` without a declared format → error, never a guess; two-digit years rejected.
- Booleans from an allow-list (`true/false`, `1/0`, `yes/no`, `نعم/لا`); anything else is a row error.
- Empty cell means "not provided": on update imports the field is left unchanged; clearing needs the template's explicit token (default `-`), so a blank column never wipes data.
- Line endings `\r\n`, `\n` and lone `\r` all accepted; empty and whitespace-only records are skipped but still counted, because Excel shows them as rows and the error row numbers must match.
- Writing CSV for Excel: UTF-8 with BOM, every text cell quoted with `""` doubling, `\r\n` record endings, formula escaping (`SafeCell` in `backend/files/import-export.md`), no `sep=` first line (Excel then ignores the BOM and Arabic breaks); users whose Excel uses `,` as decimal get `;` as delimiter by choice.

### Advanced — adds

- Partner feeds have a stored dialect profile (encoding, delimiter, date format, header aliases); a feed that stops matching its profile alerts instead of importing garbage.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Cell `"Cairo, Nasr City"` and a cell with a line break inside quotes | One field each; the record count and Excel row numbers stay right |
| File saved by Excel as "CSV (comma delimited)" with Arabic names | No BOM, invalid UTF-8 → decoded as Windows-1256; the preview shows Arabic correctly and the detected encoding |
| UTF-8 file with BOM whose first header is `﻿Name` | BOM removed before matching; `Name` matches |
| Header row `الإسم;الهاتف;المبلغ` from a European-locale Excel | `;` detected on the header line; `الإسم` folds to the same key as `الاسم` and maps to `Name` |
| Phone column contains `1.01E+10` | Row error `CSV_NUMBER_MANGLED` pointing to the column; the template keeps that column as text |
| Amount `(1,250.50)` in a money column, and `١٢٥٠٫٥٠` | `-125050` and `125050` minor units under the declared locale |
| Two columns both mapping to `Phone` (`Phone` and `الهاتف`) | `400 CSV_DUPLICATE_HEADER` naming both; nothing staged |
| Attacker: 200 MB single line, 5,000 columns, or a 10 MB cell | Size, column and `max_record_size` limits stop the stream with `400`; memory stays bounded; nothing applied |
| Attacker: cell `=cmd|' /C calc'!A0` imported, later exported | Stored as text; on export prefixed with `'` by `SafeCell` |
| Exported phone `01012345678` opened in Excel | Excel drops the zero because CSV has no types: offer the XLSX export for people (`backend/files/excel-generation.md`); CSV stays for systems |
| Data at 100×: a 2M-record file (≈ 400 MB) | Over the default limits → `400 IMPORT_TOO_LARGE` with the limit; when the owner raises them, parsing streams from storage with the encoding sniffed from the first 64 KB, memory flat |
| Twice / parallel: the same file parsed twice (retry of the validation job) | Same bytes give the same records, errors and row numbers; staging is keyed by import id and row number (`backend/files/idempotent-imports.md`) |

## Example — Standard, Bun + csv-parse

```ts
import { parse } from "csv-parse"
import iconv from "iconv-lite"

export function DecodeCsv(Bytes: Buffer) {
  if (Bytes[0] === 0xef && Bytes[1] === 0xbb && Bytes[2] === 0xbf) return { Text: Bytes.subarray(3).toString("utf8"), Encoding: "utf-8" }
  if (Bytes[0] === 0xff && Bytes[1] === 0xfe) return { Text: new TextDecoder("utf-16le").decode(Bytes.subarray(2)), Encoding: "utf-16le" }
  try {
    return { Text: new TextDecoder("utf-8", { fatal: true }).decode(Bytes), Encoding: "utf-8" }
  } catch {
    return { Text: iconv.decode(Bytes, "win1256"), Encoding: "windows-1256" }
  }
}

export function DetectDelimiter(Text: string, ExpectedColumns: number) {
  const End = Text.search(/\r\n|\n|\r/)
  const Header = End === -1 ? Text : Text.slice(0, End)
  const Count = (D: string) => Header.replace(/"[^"]*"/g, "").split(D).length - 1
  const [Best] = [",", ";", "\t", "|"].map((D) => [D, Count(D)] as const).sort((A, B) => B[1] - A[1])
  if (Best[1] === 0 && ExpectedColumns > 1) throw new AppError("CSV_DELIMITER_UNKNOWN", 400)
  return Best[0]
}

export function CsvRecords(Text: string, Aliases: Record<string, string>, Required: string[]) {
  return parse(Text, {
    delimiter: DetectDelimiter(Text, Required.length),
    bom: true,
    relax_column_count: true,
    max_record_size: 64_000,
    info: true,
    columns: (Headers: string[]) => {
      if (Headers.length > 100) throw new AppError("CSV_TOO_MANY_COLUMNS", 400)
      const Keys = Headers.map((H) => Aliases[NameKeyV2(H.replace(/^﻿/, "").trim())] ?? false)
      const Seen = Keys.filter(Boolean)
      if (new Set(Seen).size !== Seen.length) throw new AppError("CSV_DUPLICATE_HEADER", 400)
      const Missing = Required.filter((R) => !Seen.includes(R))
      if (Missing.length) throw new AppError("CSV_MISSING_COLUMN", 400, { Missing })
      return Keys
    },
  })
}
```

Each yielded item is `{ record, info }`; the Excel row is `info.records + 1` (header = row 1). The loop first skips a record whose values are all blank (an empty line arrives as one empty field), then turns `info.error` (`CSV_RECORD_INCONSISTENT_COLUMNS`, set under `relax_column_count`) into the row error `CSV_COLUMN_COUNT`. No `skip_empty_lines`: skipped lines are not counted in `info.records`, so row numbers would drift from Excel. Checked with csv-parse 7.0.3: `false` in the returned header array drops that column, an error thrown in `columns` reaches the caller unchanged, and a quoted line break stays one record. Files above the in-memory cap (default 20 MB) stream instead: sniff the encoding on the first 64 KB, then pipe `iconv.decodeStream(Encoding)` into `parse` (`backend/files/import-export.md`). Aliases map `NameKeyV2(alias)` to the field name.

Other stacks: Python `csv` module with `newline=""` and an explicit dialect; .NET `CsvHelper` with `BadDataFound` and `MissingFieldFound` handlers.

## Verify

- [ ] `[M]` A fixture set (quoted commas, line breaks in cells, BOM, CRLF, lone CR, empty lines) parses to the expected records and row numbers.
- [ ] `[M]` A Windows-1256 Arabic file imports with correct names and shows the detected encoding.
- [ ] `[M]` A 5,000-column or 10 MB-cell file is rejected with `400` and memory stays under the worker's limit.
- [ ] `[S]` A `;`-delimited file with `الإسم` headers maps every column.
- [ ] `[S]` `1.01E+10` in a phone column produces `CSV_NUMBER_MANGLED`; a blank cell on an update import leaves the field unchanged.

## Pitfalls

- **`split(",")`** → names with commas shift every column → a real parser.
- **Guessing `03/04/2026`** → March and April swapped for half the rows → declared format.
- **`sep=;` first line in exports** → Excel ignores the BOM and Arabic breaks → offer the delimiter choice instead.

## Related

`backend/files/import-export.md` · `backend/files/idempotent-imports.md` · `backend/files/excel-generation.md` · `backend/data/money.md` · `domains/egypt/arabic-text-search.md` · `domains/egypt/phone-numbers.md`
