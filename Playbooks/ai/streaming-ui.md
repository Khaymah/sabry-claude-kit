# Streaming AI answers to the UI

- **Situation:** "show the answer while it is typing", a chat screen, "the stream stops behind Nginx", "reload loses the answer", a stop button, "the page jumps while text arrives", long pause before the first word.
- **Skip when:** answers are short (under ~2 s) or produced by a background job the user does not watch. Server-side retries, timeouts and the upstream abort: `ai/llm-calls.md`; this file covers the event protocol, persistence and the client.
- **Decision:** the server creates the assistant message row first (`Status = 'Streaming'`), streams Server-Sent Events over a `POST` read with `fetch` (`start` with the message id, `delta`, `done` with usage, `error`), writes the final text once at the end, and a reload reads the message by id instead of resuming the model stream. Event names, codes and limits are defaults when the project has none; the project's existing streaming protocol wins.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any streamed answer: SSE through `fetch` with the auth header, abort on disconnect, partial text never saved as final |
| Standard | Chat product: message row lifecycle, stop button, one active stream per conversation, heartbeats, safe incremental markdown |
| Advanced | Many concurrent users or flaky mobile networks: replay buffer with `Last-Event-ID`, per-user stream caps, stream metrics |

## Rules

### Minimum — always, never cut

- Authenticate with the normal session (cookie or `Authorization` header) on a `fetch` streaming `POST`; never put a token in the URL so `EventSource` can work (URLs land in logs and history).
- The route checks the conversation through the tenant and user filter before calling the model; another tenant's conversation id → `404`.
- The tenant budget is reserved before the model call and settled when the row is finished (`ai/cost-limits.md`); over budget → `429 AI_BUDGET_EXCEEDED` before any row is created.
- Client disconnect aborts the upstream model call (`AbortSignal`); tokens already used are still metered (`ai/cost-limits.md`).
- A stream that ends without `done` is never shown or stored as a complete answer: the row becomes `Interrupted` with the partial text, and the UI says so with a retry button.
- Streamed text is rendered as text or through the safe markdown renderer of `ai/prompt-injection.md`; never `innerHTML` of raw deltas.
- Send `Cache-Control: no-cache`, `X-Accel-Buffering: no`, and in Nginx `proxy_buffering off` plus `proxy_read_timeout` ≥ 120 s for the stream location; send a comment heartbeat every 20 s, as `backend/api/realtime-sse.md` does, and raise Bun's `idleTimeout` (default 10 s, max 255; 60 is fine) above it, or Bun closes the stream while the model is still thinking (`backend/api/realtime-sse.md`).

### Standard — adds

- Message lifecycle: `Streaming` → `Done` | `Interrupted` | `Failed`; the final text and usage are written in one `UPDATE … WHERE "Status" = 'Streaming'`. No per-delta database writes.
- One active stream per conversation: a partial unique index on `Status = 'Streaming'`; a second send while one is streaming → `409 STREAM_ACTIVE` and the UI keeps the send button disabled until `done` or `error`.
- Stop button aborts the `fetch`; the server's abort handler marks the row `Interrupted` and keeps the partial text.
- Reload or reconnect: `GET /messages/:id` (tenant-filtered) returns the status and text; while `Streaming`, the client polls every 2 s until it ends.
- Current Claude models think before answering and hide the thinking by default, so the first text can take seconds: show a "thinking" state from `start` until the first `delta`, or request `display: "summarized"` thinking when the product shows reasoning.
- Client rendering: buffer deltas and paint at most once per animation frame; auto-scroll only when the user is already at the bottom; announce to screen readers once per sentence or at `done` (`aria-live="polite"`), not per token; `dir="auto"` on the message (`ai/arabic-text.md`).
- Unclosed code fences or tables in partial markdown render as plain text until closed.

### Advanced — adds

- Event ids on every `delta` and a short in-memory or Redis replay buffer (60 s) so a reconnect with `Last-Event-ID` continues without a gap.
- Per-user cap on concurrent streams (default 2) → `429 TOO_MANY_STREAMS`; per-instance cap → `503 OVERLOADED` with `Retry-After` (`quality/reliability/backpressure.md`); both slots are taken synchronously before the stream opens, so parallel requests cannot pass the count together.
- Metrics: time to first token, stream duration, interrupted rate per model (`quality/observability/metrics.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| User closes the tab mid-answer | Upstream aborted within a second; row `Interrupted` with partial text and usage metered |
| User reloads mid-answer | `GET /messages/:id` returns `Streaming` and the client polls; after the server finishes, it shows the final text |
| Twice / parallel: user hits Enter twice, or sends from two tabs | Second request hits the partial unique index → `409 STREAM_ACTIVE`; one model call |
| Attacker requests the stream or `GET /messages/:id` with another tenant's id | Tenant and user filter in the query → `404`, same as a missing id |
| Behind Nginx or a CDN the answer arrives all at once at the end | Fixed by `X-Accel-Buffering: no` and `proxy_buffering off`; checked by a test that times the first byte |
| Corporate proxy drops idle connections after 30 s while the model thinks | Heartbeat comment every 20 s keeps it open |
| Model stops with `refusal` | `error` event `LLM_REFUSED`; row `Failed`; partial text not presented as an answer |
| Provider errors or the connection drops mid-stream | `error` event `STREAM_INTERRUPTED`; row `Interrupted` with the partial text and a retry button |
| Partial markdown `` ```ts `` without a closing fence | Rendered as plain text until the fence closes; no broken layout |
| Data at 100×: 2,000 concurrent streams on one instance | Each stream holds only its buffer (no DB connection while streaming; one write at the end); per-user cap 2 (`429 TOO_MANY_STREAMS`); beyond the instance cap new streams get `503 OVERLOADED` with `Retry-After` |
| Message text grows to 30,000 characters | Client appends to a text node per frame instead of re-parsing the whole markdown each delta; full parse at `done` |
| Network drops for 5 s on mobile | Standard: the client reads the row by id; Advanced: reconnect with `Last-Event-ID` and continue |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { streamSSE } from "hono/streaming"

App.post("/conversations/:Id/reply", RequireAuth, async (C) => {
  const { TenantId, UserId } = C.get("Session")
  const ConversationId = z.string().uuid().parse(C.req.param("Id"))
  const Body = z.object({ Text: z.string().min(1).max(4_000) }).parse(await C.req.json())
  const Convo = await db.query.Conversations.findFirst({
    columns: { Id: true },
    where: and(eq(Conversations.TenantId, TenantId), eq(Conversations.UserId, UserId), eq(Conversations.Id, ConversationId)),
  })
  if (!Convo) throw new AppError("NOT_FOUND", 404)
  await ReserveBudget(TenantId, CurrentPeriod(), 4_000, await PlanLimit(TenantId))
  const [Msg] = await db.insert(Messages).values({ TenantId, ConversationId, Role: "assistant", Status: "Streaming", Text: "" })
    .onConflictDoNothing().returning({ Id: Messages.Id })
  if (!Msg) {
    await SettleBudget(TenantId, CurrentPeriod(), 4_000, 0)
    throw new AppError("STREAM_ACTIVE", 409)
  }
  const History = await LoadHistory(TenantId, ConversationId, Body.Text)

  C.header("X-Accel-Buffering", "no")
  return streamSSE(C, async (Stream) => {
    let Text = ""
    const Upstream = Sdk.messages.stream({ model: Env.LlmModelChat, max_tokens: 4_000, system: ChatSystemPrompt, messages: History })
    Stream.onAbort(() => Upstream.abort())
    const Beat = setInterval(() => void Stream.write(": ping\n\n").catch(() => {}), 20_000)
    await Stream.writeSSE({ event: "start", data: JSON.stringify({ MessageId: Msg.Id }) })
    try {
      Upstream.on("text", (Delta) => { Text += Delta; void Stream.writeSSE({ event: "delta", data: JSON.stringify({ T: Delta }) }) })
      const Final = await Upstream.finalMessage()
      const Status = Final.stop_reason === "refusal" ? "Failed" : "Done"
      await FinishMessage(TenantId, Msg.Id, Status, Text, Final.usage)
      await Stream.writeSSE({ event: Status === "Done" ? "done" : "error", data: JSON.stringify({ Code: Status === "Done" ? null : "LLM_REFUSED" }) })
    } catch {
      await FinishMessage(TenantId, Msg.Id, "Interrupted", Text, null)
      await Stream.writeSSE({ event: "error", data: JSON.stringify({ Code: "STREAM_INTERRUPTED" }) }).catch(() => {})
    } finally {
      clearInterval(Beat)
    }
  })
})
```

`FinishMessage` runs `UPDATE "Messages" SET … WHERE "TenantId" = $1 AND "Id" = $2 AND "Status" = 'Streaming'`, so a late writer cannot overwrite a finished row, and settles the budget reservation with the actual usage. Index: `CREATE UNIQUE INDEX "MessagesOneStreaming" ON "Messages" ("TenantId", "ConversationId") WHERE "Status" = 'Streaming'`. A sweeper job marks rows still `Streaming` after 10 minutes as `Interrupted` (server crash). Usage metering of an aborted stream uses the estimate rule of `ai/cost-limits.md`.

Other stacks: Next.js route handlers return a `ReadableStream` with the same events; Fastify uses `reply.raw` with the same headers. On the client, `fetch` + `response.body.getReader()` + an SSE line parser, never `EventSource` with a token in the query.

## Verify

- [ ] `[M]` Closing the client connection stops the upstream call (mock counts an abort) and the row is `Interrupted`.
- [ ] `[M]` No auth token appears in any stream URL or access log.
- [ ] `[M]` Another tenant's conversation id returns 404 before any model call.
- [ ] `[S]` Two parallel sends: one stream, one `409 STREAM_ACTIVE`.
- [ ] `[S]` Through the production proxy, the first `delta` arrives before the model finishes.
- [ ] `[A]` Reconnect with `Last-Event-ID` produces the full text with no duplicate or gap.

## Pitfalls

- **Writing every delta to the database** → thousands of writes per answer → one write at the end.
- **`EventSource` with `?token=`** → tokens in logs → `fetch` with the header.
- **Re-parsing markdown on every token** → frozen UI on long answers → paint per frame, parse at `done`.
- **Saving the partial text as the answer** → half answers in history and evals → `Interrupted` status.
- **Nginx defaults** → stream buffered until the end → `proxy_buffering off`.

## Related

`backend/api/realtime-sse.md` · `ai/llm-calls.md` · `ai/chatbots.md` · `ai/agent-loops.md` · `ai/cost-limits.md` · `ai/prompt-injection.md` · `ai/arabic-text.md` · `frontend/accessibility.md` · `frontend/data-fetching.md`
