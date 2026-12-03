# Streaming responses

- **Situation:** an API that returns 200,000 rows as one JSON array and runs out of memory, "the response starts only after 40 seconds", streaming NDJSON or CSV from the database, a stream that keeps querying after the user closed the tab, a stream that dies at 10 or 60 seconds behind Bun or Nginx, an error halfway through a stream that the client takes as success, slow mobile clients holding connections.
- **Skip when:** a file download with headers and file names (`backend/api/file-downloads.md`); exports too big for one request (`backend/reporting/large-exports.md`); server-to-client live events (`backend/api/realtime-sse.md`); LLM answers token by token (`ai/streaming-ui.md`). Under ~1 MB and ~2 s: return a normal paginated response.
- **Decision:** a response that is large or slow to produce is streamed as NDJSON (one object per line) built from keyset batches: each batch is one short query with no transaction, cursor or connection held while the client reads; every write is awaited so a slow client slows the loop; the loop stops on client abort; permission, validation and headers are settled before the first byte; the stream ends with an `End` line carrying the count, and a failure after the first byte ends it with an `Error` line, so a missing `End` means incomplete; each stream is capped in time and per user. Format, caps and names are defaults when the project has its own; the permission check before the first byte and the tenant filter on every batch are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any response that can pass ~1 MB: keyset batches, awaited writes, abort handling, `End` line |
| Standard | Production: per-user stream cap, time cap with a fallback to an export job, proxy and idle-timeout settings, error line |
| Advanced | Many concurrent streams: global stream limit with `503 OVERLOADED`, metrics for open streams and bytes, resumable streams by cursor |

## Rules

### Minimum — always, never cut

- Authenticate, authorise, validate the query and resolve the tenant before calling `stream()`; after the first byte the status is `200` and cannot change.
- Read with keyset batches of 500–1,000 rows (`quality/performance/long-transactions.md`), never one `SELECT` of everything and never a server-side cursor or transaction kept open while the client downloads.
- `await` every write; stop the loop when the client disconnects (`stream.aborted` / `onAbort`) and abort any upstream call with an `AbortSignal`.
- Memory per stream is one batch; never collect rows into an array to `JSON.stringify` at the end (`quality/performance/memory.md`).
- Last line `{"Type":"End","Count":N}`; on failure after the first byte, log the error and write `{"Type":"Error","Code":"STREAM_FAILED"}` with no internal detail. Clients treat a stream without `End` as failed.
- Headers: `Content-Type: application/x-ndjson; charset=utf-8`, `Cache-Control: private, no-store`, `X-Accel-Buffering: no`.

### Standard — adds

- At most 2 open streams per user; the third gets `429 OPERATIONS_LIMIT` with `Retry-After: 30` before any byte.
- Time cap of 10 minutes: past it the stream ends with `{"Type":"End","Complete":false,"Reason":"USE_EXPORT"}` and the UI offers the export job (`backend/reporting/large-exports.md`).
- Gaps between writes stay under Bun's `idleTimeout` (default 10 s) and Nginx's `proxy_read_timeout` (default 60 s): a batch that can take longer writes a `{"Type":"Ping"}` line first, or the server timeouts are raised for that route only.
- Live, low-latency streams are not compressed by Nginx (`gzip off` on that location); bulk NDJSON downloads may be.

### Advanced — adds

- Global cap of open streams per instance (default 200); above it `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`).
- Each row line carries its keyset cursor so a dropped stream resumes with `?After=<cursor>`.
- Metrics: open streams, bytes per second, aborted streams.

## Edge cases

| Case | Expected behaviour |
|---|---|
| User closes the tab at row 40,000 of 200,000 | `aborted` is checked after each write, so no further batch is queried; the stream slot is released |
| A phone on a slow network takes 6 minutes to read 50 MB | Each write waits for the client; between batches no transaction, cursor or pool connection is held, so the pool is unaffected |
| The database fails at batch 30 | Status was already `200`; the stream ends with `{"Type":"Error","Code":"STREAM_FAILED"}` and no `End`; the client shows a failure, never a short list as complete |
| Behind Nginx the client receives nothing for a minute, then everything | Fixed by `X-Accel-Buffering: no`; test measures time to first line through the proxy |
| A slow batch query takes 15 s on Bun with the default `idleTimeout` | A `Ping` line is written before the slow query, or the route's timeout raised; never a silent cut at 10 s |
| Attacker: one user opens 100 streams | The third gets `429 OPERATIONS_LIMIT` before any byte; the global cap protects the instance |
| Attacker: tenant B requests the stream with tenant A's `CustomerId` filter | Filter ids are checked through the tenant filter before streaming: `404 CUSTOMER_NOT_FOUND`; every batch also filters by B's tenant |
| A huge tenant's stream reaches the 10-minute cap | Ends with `Complete: false, Reason: "USE_EXPORT"`; the screen offers the export job |
| Data at 100×: 2M rows, about 400 MB of NDJSON | Memory flat at one batch; 2,000 short indexed queries; time bounded by the cap, beyond which the export job takes over |
| Twice / parallel: the client retries a broken stream while the first is still open | Both count against the per-user cap of 2; the first ends on its abort; a third retry is `429` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { stream } from "hono/streaming"

const MaxStreamsPerUser = 2
const MaxStreamMs = 10 * 60_000
const OpenStreams = new Map<string, number>()
const Line = (V: unknown) => `${JSON.stringify(V)}\n`

OrdersRoutes.get("/orders/stream", Auth, Require("Orders.Export"), zValidator("query", OrdersStreamQuery, ValidationHook), async (c) => {
  const { TenantId, Id: UserId } = c.get("User")
  const Q = c.req.valid("query")
  // shortcut: per-instance stream cap, move to Redis past one server
  if ((OpenStreams.get(UserId) ?? 0) >= MaxStreamsPerUser) throw new AppError("OPERATIONS_LIMIT", 429, { RetryAfter: 30 })
  OpenStreams.set(UserId, (OpenStreams.get(UserId) ?? 0) + 1)
  c.header("Content-Type", "application/x-ndjson; charset=utf-8")
  c.header("Cache-Control", "private, no-store")
  c.header("X-Accel-Buffering", "no")
  return stream(c, async (S) => {
    const Started = Date.now()
    let Count = 0
    let Complete = true
    try {
      for await (const Rows of OrderBatches(TenantId, Q.From, Q.To)) {
        await S.write(Rows.map((R) => Line(OrderStreamRow(R))).join(""))
        Count += Rows.length
        if (S.aborted) return
        if (Date.now() - Started > MaxStreamMs) { Complete = false; break }
      }
      await S.write(Line(Complete ? { Type: "End", Count } : { Type: "End", Count, Complete, Reason: "USE_EXPORT" }))
    } finally {
      OpenStreams.set(UserId, (OpenStreams.get(UserId) ?? 1) - 1)
    }
  }, async (Err, S) => {
    Logger.error({ ...ErrFields(Err), TenantId }, "orders stream failed")
    await S.write(Line({ Type: "Error", Code: "STREAM_FAILED" }))
  })
})
```

`OrderBatches` is the keyset generator of `quality/performance/long-transactions.md` (1,000 rows per short query, bounded by `To` ≤ request time); breaking out of `for await` closes it, so no further query runs. `OrdersStreamQuery` caps the range at 366 days and checks any filter ids through the tenant. `OrderStreamRow` maps a row to the list DTO with amounts as strings. The abort check follows each write, so a closed tab stops the generator before it runs another query. The `finally` releases the slot whether the stream ends, aborts or fails. Ran on Bun 1.4.4 + Hono 4.13: a client that stopped reading held the loop at about 7 MB written; cancelling set `S.aborted` and the loop ended at its next check; a 13 s gap between writes was cut at 10 s by the default `idleTimeout`. `ErrFields` is the logger helper of `quality/observability/logging.md` (a Drizzle error is logged as SQLSTATE, table and constraint, never with its SQL and parameters).

Other stacks: Node `res.write` returning `false` means wait for `drain`; Fastify `reply.send(Readable)`; Laravel `response()->stream()` with `lazyById()`; ASP.NET `IAsyncEnumerable` with `CancellationToken` from `HttpContext.RequestAborted`.

## Verify

- [ ] `[M]` Test: closing the client after the first batch stops the database queries (spy on `OrderBatches` iterations).
- [ ] `[M]` Test: a failure injected at batch 3 produces an `Error` line and no `End` line.
- [ ] `[M]` Memory stays flat (±20 MB) while streaming 500k rows to a client reading at 100 KB/s.
- [ ] `[S]` Through Nginx, the first line arrives within 1 s of the request; a third parallel stream gets 429.
- [ ] `[A]` Open-stream metric returns to 0 after a load test with random client aborts.

## Pitfalls

- **`c.json(await db.select()…)` for big lists** → whole result in memory, first byte after the last row → stream or paginate.
- **A cursor or `REPEATABLE READ` transaction held for the whole download** → a slow client holds a connection and the vacuum horizon → keyset batches.
- **Writes not awaited** → the server buffers everything for a slow client → `await` each write.
- **Throwing after the first byte and expecting a 500** → the client sees a truncated `200` → `Error` line and an `End` marker.

## Related

`backend/api/file-downloads.md` · `backend/reporting/large-exports.md` · `backend/api/realtime-sse.md` · `ai/streaming-ui.md` · `quality/performance/memory.md` · `quality/performance/long-transactions.md` · `quality/reliability/backpressure.md` · `quality/performance/file-io-streaming.md`
