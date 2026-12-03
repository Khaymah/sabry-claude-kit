# Payload size and compression

- **Situation:** API responses of hundreds of KB or MB, slow screens on mobile data, "the list endpoint returns everything", gzip or brotli in Nginx, `Content-Encoding`, base64 images inside JSON, response size budgets.
- **Skip when:** request body limits and overload: `quality/reliability/backpressure.md`. Unchanged responses polled again: `quality/performance/http-caching-etag.md`. Exports and files: `backend/reporting/large-exports.md`.
- **Decision:** every response has a size budget: list items carry list fields only (≈ 1 KB per item, page ≤ 100) and detail fields come from the detail endpoint; text responses over 1 KB are compressed once, at Nginx (gzip, brotli where the module exists), never twice; routes that echo user input next to a secret token are not compressed. Budgets, caps and codes are defaults when the project has its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every API: list DTOs, page cap, gzip at Nginx |
| Standard | Production with mobile users: size budgets tested, brotli, no blobs in JSON |
| Advanced | High traffic or metered egress: per-endpoint budgets in CI, precompressed static files |

## Rules

### Minimum — always, never cut

- A list endpoint maps rows to a list DTO (`OrderListItem`) with only the shown fields; no nested audit logs, full descriptions, payloads or child arrays without a cap.
- Page size has a server cap (default 50, max 100); `Limit` above it → `400 VALIDATION_FAILED` (default code when the project has none).
- Images and files are URLs, never base64 inside JSON.
- Nginx: `gzip on`, `gzip_min_length 1024`, `gzip_types application/json text/css application/javascript image/svg+xml text/plain`, `gzip_vary on`, `gzip_comp_level 5`. JPEG, PNG, WebP, PDF, ZIP, `woff2` are not recompressed.
- Compression happens in one layer: if Nginx compresses, the app doesn't (no Hono `compress()` behind it).
- Free-text fields have a length cap at the edge (description ≤ 20,000 chars, name ≤ 200) → 400.

### Standard — adds

- Each list endpoint has a budget test: page of 50 under 50 KB uncompressed (default when the project has none).
- Brotli at level 4–6 for dynamic responses where Nginx has the module; level 11 only for precompressed static files.
- Money stays as strings in minor units (`backend/data/money.md`), ids as strings; numbers are never reformatted to save bytes.
- BREACH: a response that contains a secret (CSRF token, API key) and reflects request input is either not compressed or the secret moves to a cookie or header.
- Large text payloads (rich descriptions, HTML templates) are loaded on demand from their own endpoint.

### Advanced — adds

- Per-endpoint p95 response size tracked in metrics; alert on a 2× jump after a deploy.
- Precompressed `.br` / `.gz` build files served with `brotli_static` / `gzip_static`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Order list of 50 rows embedding customer, lines and audit log (~1.8 MB) | List DTO: 50 × ~400 B ≈ 20 KB, ~5 KB gzipped; lines and audit only on the detail endpoint |
| `?Limit=10000` | `400 VALIDATION_FAILED`; no query runs |
| JSON response of 900 bytes | Sent uncompressed (`gzip_min_length 1024`); compressing would cost CPU for no gain |
| PDF, JPEG or ZIP download | Sent as is; `Content-Encoding` absent |
| Client without `Accept-Encoding` | Identity body; `Vary: Accept-Encoding` lets a CDN keep both variants |
| Product description of 2 MB pasted HTML | `400 VALIDATION_FAILED` at the edge (cap 20,000 chars); lists never include the description |
| Response holds a CSRF token and echoes `?q=` (BREACH) | Token moved to a cookie/header, or `gzip off` for that route; secret bytes never share a compressed body with attacker input |
| Cross-tenant: detail endpoint asked for tenant B's order id | `404` with a small error body; no partial data of another tenant |
| Data at 100×: 300 req/s on a 50 KB list | 15 MB/s egress becomes ~3 MB/s after gzip; gzip level 5 costs a few % of one core |
| App `compress()` and Nginx gzip both enabled | Nginx skips bodies that already carry `Content-Encoding`, but CPU is spent in Node; the app middleware is removed and a test asserts a single `Content-Encoding` header |
| Twice / parallel: the same page requested twice with one cursor while orders are inserted | Keyset cursor: both responses hold the same items after the cursor, no row skipped or repeated, both under the 50 KB budget |
| Mobile user on a 1 Mbps connection | 1 MB payload ≈ 8 s; 20 KB ≈ 0.2 s; the budget is what makes the screen usable |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const ListQuery = z.object({ Limit: z.coerce.number().int().min(1).max(100).default(50), Cursor: z.string().max(200).optional() })

export const OrderListItem = (R: { Id: string; Number: string; Status: string; TotalMinor: bigint; CreatedAt: Date; CustomerName: string }) => ({
  Id: R.Id,
  Number: R.Number,
  Status: R.Status,
  TotalMinor: R.TotalMinor.toString(),
  CreatedAt: R.CreatedAt.toISOString(),
  CustomerName: R.CustomerName,
})

app.get("/v1/orders", RequireAuth, zValidator("query", ListQuery), async (c) => {
  const { TenantId } = c.get("Auth")
  const { Limit, Cursor } = c.req.valid("query")
  const Rows = await db.select({ Id: Orders.Id, Number: Orders.Number, Status: Orders.Status, TotalMinor: Orders.TotalMinor, CreatedAt: Orders.CreatedAt, CustomerName: Customers.Name })
    .from(Orders)
    .innerJoin(Customers, and(eq(Customers.Id, Orders.CustomerId), eq(Customers.TenantId, Orders.TenantId)))
    .where(and(eq(Orders.TenantId, TenantId), CursorCondition(Cursor)))
    .orderBy(desc(Orders.CreatedAt), desc(Orders.Id))
    .limit(Limit + 1)
  const HasMore = Rows.length > Limit
  const Page = HasMore ? Rows.slice(0, Limit) : Rows
  return c.json({ Items: Page.map(OrderListItem), Meta: { Limit, HasMore, NextCursor: HasMore ? EncodeCursor(Page[Page.length - 1]) : null } })
})
```

```nginx
gzip on;
gzip_min_length 1024;
gzip_comp_level 5;
gzip_vary on;
gzip_proxied any;
gzip_types application/json text/plain text/css application/javascript image/svg+xml;
```

`CursorCondition` and `EncodeCursor` are the opaque `(CreatedAt, Id)` cursor of `backend/api/pagination.md` (`Limit + 1` tells `HasMore` without a count); a malformed cursor is `400 VALIDATION_FAILED`.

Other stacks: NestJS/Express `compression()` only when no proxy compresses; ASP.NET `ResponseCompression` off behind Nginx; Laravel API Resources for list DTOs.

## Verify

- [ ] `[M]` `curl -s -H "Accept-Encoding: gzip" -o /dev/null -w "%{size_download}\n" /v1/orders?Limit=50` and the same without the header: compressed size recorded, ratio ≥ 3×.
- [ ] `[M]` `curl -sI` on a JSON response shows exactly one `Content-Encoding: gzip`; a JPEG shows none.
- [ ] `[M]` `?Limit=101` returns 400.
- [ ] `[S]` Budget test: 50-row page under 50 KB uncompressed (`JSON.stringify(Body).length`).
- [ ] `[S]` No base64 `data:` strings in API responses (`grep` the e2e fixtures).
- [ ] `[A]` Metrics show p95 response bytes per route; a deploy that doubles it alerts.

## Pitfalls

- **Returning the ORM row as is** → internal columns and huge text in every list item → explicit DTO.
- **Compressing in Node and Nginx** → double CPU, occasional broken bodies → Nginx only.
- **`gzip_types` with `image/jpeg`** → CPU for zero savings → text types only.

## Related

`backend/api/pagination.md` · `quality/reliability/backpressure.md` · `quality/performance/http-caching-etag.md` · `devops/nginx-tls.md` · `backend/data/money.md`
