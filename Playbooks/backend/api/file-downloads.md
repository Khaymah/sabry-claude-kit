# File downloads through the API

- **Situation:** a download endpoint that sends bytes itself: a CSV or PDF generated on the fly, an attachment proxied from storage, "download crashes the server", Arabic file names arriving as `_____` or a 500, a 200 MB download eating memory, a half-downloaded file that looks complete.
- **Skip when:** the file is already in object storage: redirect to a short signed URL (`backend/files/signed-urls-storage.md`). Exports too large to build inside a request: `backend/reporting/large-exports.md`.
- **Decision:** bytes that pass through the API are streamed, never buffered whole; the server sets `Content-Type` from its own record, `Content-Disposition: attachment` with an ASCII `filename` plus a UTF-8 `filename*`, `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`; permission and tenant are checked before the first byte; generated files above a row or size cap go to a job instead. Caps and names are defaults when the project has none; the permission check before streaming and the `attachment` rule for user content are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Small generated files (receipts, one PDF): headers right, permission first |
| Standard | Generated CSVs or proxied files of any size: streaming, caps, disconnect handling |
| Advanced | Media or large proxied files: `Range` and `206`, zip of many files, per-tenant download quotas |

## Rules

### Minimum — always, never cut

- Load the file's row (or the export's filter) through the tenant and permission check; not found or not allowed → `404`, before any header is sent.
- `Content-Type` comes from our stored, validated type, never from the request or the file extension the user chose.
- User-uploaded content is always `attachment`. `inline` only for an allow-list (`application/pdf`, `image/png`, `image/jpeg`, `image/webp`); never for HTML, SVG or XML, which run script on our origin.
- File names in headers are sanitised (`"`, `\`, `/` and control characters removed, lone surrogates repaired, 150 characters) and sent as `filename="<ascii>"; filename*=UTF-8''<percent-encoded>`; a raw Arabic name in a header throws and becomes a `500`.
- No tokens or signatures in the download URL's query string of an API route: browsers send the session cookie, apps send `Authorization`.

### Standard — adds

- Generated files stream from a `ReadableStream` that reads keyset batches (1,000 rows) in `pull`, so memory stays flat whatever the size; no transaction stays open across batches.
- A sync cap (default 50,000 rows or 31 days of data): above it → `400 EXPORT_TOO_LARGE` with `Details.Max`, and the client starts an export job.
- A failure after the first byte aborts the stream (`Controller.error`), so the client sees a network error instead of a short file that looks complete; set `Content-Length` whenever the size is known.
- Client disconnects cancel the stream; no further batch is queried.
- `X-Accel-Buffering: no` so Nginx does not hold the whole response; already-compressed types (PDF, ZIP, images) are not gzipped again.
- CSV for Excel: UTF-8 BOM and formula-injection escaping (`backend/files/import-export.md`).
- Concurrent streaming downloads per user are capped (default 2); over it → `429` with `Retry-After`.

### Advanced — adds

- Proxied large files honour `Range`: forward it to storage and relay `206` with `Content-Range`; an unsatisfiable range is `416`.
- Zip of many files streams entries one by one, capped by file count (500) and total size (2 GB).
- Download events are audit-logged for sensitive files (`backend/data/audit-log.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| File name `فاتورة رقم 15.pdf` | `filename="______ ___ 15.pdf"; filename*=UTF-8''%D9%81...` and the browser saves the Arabic name |
| File name `a".pdf\r\nSet-Cookie: x=1` | Quote and CRLF removed; no header injection |
| Attacker: `GET /files/<another tenant's FileId>/download` | `404 FILE_NOT_FOUND`, no headers about the file, nothing streamed |
| A user uploads `invoice.html` with script inside | Served `attachment` with `nosniff`; never rendered on our origin |
| CSV of 30 days, 42,000 rows | Streamed in 42 batches; memory flat; download starts within a second |
| CSV request of 400,000 rows | `400 EXPORT_TOO_LARGE` with `Max: 50000`; the UI offers the background export |
| Database error at batch 20 | Stream aborted; the browser reports a failed download, not a truncated file |
| User closes the tab mid-download | Stream cancelled; no further queries |
| `Range: bytes=1000-` on a proxied 80 MB video | `206` with `Content-Range`; `Range: bytes=900000000-` → `416` |
| Data at 100×: 200 parallel downloads of 50k-row CSVs | Each holds one batch in memory and borrows a pooled connection per query; index `("TenantId", "CreatedAt", "Id")` serves the date range and the keyset; the per-user cap stops one user taking the pool |
| Twice / parallel: user clicks "Download" twice | Two independent streams of the same data (reads have no side effects); the third parallel one → `429` |

## Example — Standard, Bun + Hono + Drizzle

```ts
const Rfc5987 = (V: string) => encodeURIComponent(V).replace(/['()*]/g, (C) => `%${C.charCodeAt(0).toString(16).toUpperCase()}`)

export function ContentDisposition(Name: string, Kind: "attachment" | "inline" = "attachment") {
  const Clean = Array.from(Name.toWellFormed().replace(/[\u0000-\u001F\u007F"\\/]/g, "")).slice(0, 150).join("") || "download"
  const Ascii = Clean.replace(/[^\x20-\x7E]/g, "_")
  return `${Kind}; filename="${Ascii}"; filename*=UTF-8''${Rfc5987(Clean)}`
}

const SyncCap = 50_000

ReportsRoutes.get("/orders.csv", Auth, Require("Orders.Export"), zValidator("query", OrdersCsvQuery, ValidationHook), async (c) => {
  const Q = c.req.valid("query")
  const TenantId = CurrentTenantId()
  const Where = and(eq(Orders.TenantId, TenantId), gte(Orders.CreatedAt, Q.From), lt(Orders.CreatedAt, Q.To), NotDeleted(Orders))
  const Over = await db.select({ Id: Orders.Id }).from(Orders).where(Where).limit(1).offset(SyncCap)
  if (Over.length) throw new AppError("EXPORT_TOO_LARGE", 400, { Max: SyncCap })
  const Encoder = new TextEncoder()
  let After: { At: string; Id: string } | null = null
  const Body = new ReadableStream<Uint8Array>({
    start(Ctl) {
      Ctl.enqueue(Encoder.encode("\uFEFFNumber,Date,Customer,Total\n"))
    },
    async pull(Ctl) {
      const Rows = await db.select({ Id: Orders.Id, At: sql<string>`${Orders.CreatedAt}::text`, Number: Orders.Number, CreatedAt: Orders.CreatedAt, CustomerName: Orders.CustomerName, TotalMinor: Orders.TotalMinor, Currency: Orders.Currency })
        .from(Orders)
        .where(and(Where, After ? sql`(${Orders.CreatedAt}, ${Orders.Id}) > (${After.At}::timestamptz, ${After.Id}::uuid)` : undefined))
        .orderBy(asc(Orders.CreatedAt), asc(Orders.Id)).limit(1000)
      if (!Rows.length) return Ctl.close()
      const Last = Rows[Rows.length - 1]
      After = { At: Last.At, Id: Last.Id }
      Ctl.enqueue(Encoder.encode(Rows.map((R) => CsvLine([R.Number, FormatCairo(R.CreatedAt), R.CustomerName, MinorToDecimalString(R.TotalMinor, R.Currency)])).join("")))
    },
  })
  return c.body(Body, 200, {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": ContentDisposition(`طلبات-${Q.FromDay}.csv`),
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Accel-Buffering": "no",
  })
})
```

`MinorToDecimalString` is the amount formatter of `backend/data/money.md`. The tenant id is captured before the stream starts, because `pull` runs outside the request's context (with RLS, each batch runs in the project's `InTenant(TenantId, …)` (`backend/data/multi-tenancy.md`) transaction). The keyset is `(CreatedAt, Id)` on index `("TenantId", "CreatedAt", "Id")`, so each batch starts at `From` instead of scanning older rows; the cursor keeps `CreatedAt` as text so microseconds survive. A thrown query error in `pull` errors the stream and aborts the connection. `CsvLine` escapes formula-leading cells.

Other stacks: Node `res.attachment()` is not enough for Arabic names on old browsers, set `filename*` yourself; Laravel `response()->streamDownload()` with `chunkById`.

## Verify

- [ ] `[M]` An Arabic file name downloads with its name in Chrome and Safari; no 500.
- [ ] `[M]` Another tenant's file id returns 404; an uploaded `.html` downloads, never renders.
- [ ] `[S]` Memory stays flat (under 50 MB growth) while streaming 50,000 rows.
- [ ] `[S]` Killing the database mid-stream yields a failed download, not a short file.
- [ ] `[A]` `Range` requests return 206 with a correct `Content-Range`.

## Pitfalls

- **`await Rows.toArray()` then one big string** → memory spike and slow first byte → stream in batches.
- **`Content-Disposition: attachment; filename="فاتورة.pdf"`** → invalid header, 500 or mojibake → ASCII fallback plus `filename*`.
- **`inline` for whatever was uploaded** → stored XSS on our domain → `attachment` except an image/PDF allow-list.
- **Download token in `?token=`** → logged by Nginx and analytics → cookie, header, or a signed storage URL.

## Related

`backend/files/signed-urls-storage.md` · `backend/files/uploads.md` · `backend/reporting/large-exports.md` · `backend/files/import-export.md` · `quality/performance/memory.md`
