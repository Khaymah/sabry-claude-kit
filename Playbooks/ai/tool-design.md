# Designing tools for the model

- **Situation:** "give the AI a tool to look up orders", writing tool names, descriptions and input schemas, "the model never calls the tool", "it calls the wrong tool", "it invents order ids", "the tool result is huge", too many tools in one feature, turning an API into tools.
- **Skip when:** the model needs no tools (summaries, classification: use structured output, `ai/structured-output.md`). Running the loop, caps and write idempotency: `ai/agent-loops.md`; which tools a feature may hold and confirmations: `ai/prompt-injection.md`.
- **Decision:** a tool is a narrow server function for one user intent, defined once in a registry with a hand-written strict input schema (`strict: true`, closed objects, every field required, `null` for "not given") plus the same shape in Zod with bounds the API does not enforce; it never takes tenant, user or role, it takes ids only from earlier tool results, and it returns a compact, bounded, structured result or an actionable `is_error` message. Names, caps and result shapes are defaults when the project has none; the project's existing tool registry wins; server-injected tenant and validation at the edge are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any tool: strict schema, Zod re-check, no tenant or user field, bounded results, `is_error` on failure |
| Standard | Several tools or write tools: read/write split, lookup-then-act ids, drafts instead of direct writes, sorted definitions, eval cases per tool |
| Advanced | Large tool sets or shared tools across features: tool search, versioned definitions, per-tool latency and error metrics |

## Rules

### Minimum — always, never cut

- One tool per intent (`SearchOrders`, `GetOrder`, `CreateRefundDraft`), not one generic `Query(sql)` or `CallApi(path)`. Names match `^[a-zA-Z0-9_-]{1,128}$` (the API's rule at the time of writing; check the docs); we use PascalCase without hyphens, and names stay stable.
- The description says what it does, **when to call it**, when not to, and what it returns, in 1–4 sentences; property descriptions give the format with an example (`"Order number as printed, e.g. ORD-2026-000123"`).
- Input schema: `strict: true` on the definition, `additionalProperties: false` on every object, every property in `required`, optional values as `anyOf` with `{ "type": "null" }`, fixed choices as `enum`. Strict schemas reject `minLength`, `maxLength`, `minimum` and `maximum` with a `400` (structured-outputs limits; check the docs for your version), so leave them out of `input_schema`, state the bound in the description, and enforce it in the matching Zod schema on the server. The API also caps strict tools per request (20 at the time of writing) and union-typed (`anyOf`, nullable) parameters across them (16).
- No `TenantId`, `UserId`, role, price or permission field in any schema; the registry injects them from the session (`ai/agent-loops.md`). A tool that needs "the current customer" reads it from the session.
- Ids are never typed by the model from memory: a lookup tool returns candidate ids, the action tool takes one of them, and the server reloads it with the tenant filter; an unknown or foreign id is "not found", the same text either way (`security/idor-object-access.md`).
- Results are small JSON: only the fields the model needs (no internal ids it does not use, no personal data the task does not need, `ai/pii-redaction.md`), lists capped (default 20 rows) with `Truncated` and a `Cursor`, text capped (default 8,000 characters).
- Failures return `is_error: true` with a message the model can act on (`"Date must be YYYY-MM-DD"`, `"No order with that number"`), never a stack trace, SQL text or internal hostname.

### Standard — adds

- Read tools and write tools are separate; write tools create drafts or pending actions the user confirms (`ai/prompt-injection.md`), and say so in their description.
- Money in arguments is a decimal string (`"^\\d{1,9}(\\.\\d{1,2})?$"`) converted once with `ToMinor` (`backend/data/money.md`); dates are `YYYY-MM-DD` interpreted in the tenant's zone (`backend/data/time-zones.md`); relative phrases ("next Thursday") are resolved by the model against the current date given in the prompt, then validated.
- Name lookups fold the query with `NameKeyV2` (`domains/egypt/arabic-text-search.md`) and phones with `NormalizePhone` (`domains/egypt/phone-numbers.md`), so the model can pass what the customer typed.
- A write tool dedupes inside a run by its business key (for example one open refund draft per order), not only by `ToolUseId`, because the model can issue the same action twice with two ids.
- Tool definitions are sorted by name and built from constants so the prompt-cache prefix stays byte-identical (`ai/prompt-caching.md`).
- Each tool has eval cases: should-call, should-not-call and wrong-argument inputs (`ai/evals.md`); a description change reruns them.
- At most ~15 tools per feature (and within the API's strict-tool and union-parameter caps); above that, split the feature or use tool search.

### Advanced — adds

- Tool search (`defer_loading` on rarely used tools) for large sets; core tools stay loaded.
- Definitions carry a version; a breaking schema change is a new tool name, the old one removed after evals pass.
- Per-tool metrics: call rate, `is_error` rate, latency p95, rows returned; a tool the model never calls is removed or rewritten.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Model passes `TenantId` or `UserId` inside the arguments (without strict mode, or a hand-built call) | Zod `.strict()` rejects the unknown key → `is_error` "unexpected field"; the session values are the only ones used |
| `GetOrder` with an order id from tenant B | Query filtered by the session tenant finds nothing → `is_error` "No order with that number"; logged as a probe |
| Model invents `OrderId` `"12345"` never returned by a lookup | Schema requires a uuid → `is_error`; with a valid but unknown uuid → "not found"; the model is told to call `SearchOrders` first |
| `SearchOrders` matches 40,000 rows | Returns 20 rows, `Truncated: true`, a `Cursor`; index `(TenantId, CustomerId, CreatedAt DESC, Id DESC)` plus a trigram index on `SearchKey`; no full table in context |
| Arabic name with hamza or tashkeel (`أحمد` vs `احمد`) or Arabic-Indic digits in a phone | `NameKeyV2` and `NormalizePhone` before the lookup; the match is found |
| Amount `"1500.555"` or `1e3` | Pattern fails → `is_error` "Amount must have at most 2 decimals"; never rounded silently |
| String argument of 50,000 characters | Zod `max(200)` on `Query` fails → `is_error` "Query must be at most 200 characters"; nothing reaches the database |
| Tool raises a database timeout | `is_error` "Search is slow right now, try a narrower filter"; error id logged; no SQL text in the result |
| Twice / parallel: one assistant turn contains two `CreateRefundDraft` calls for the same order | Both run; the business key (`TenantId`, `OrderId`, `Status = 'Draft'`) unique index makes the second return the first draft; one draft exists |
| Data at 100×: 60 tools for an "assistant for everything" | Over the strict-tool cap the request fails with `400`; split by feature (at most ~15), or tool search with deferred loading; the per-feature allowlist still applies |
| The description is edited | Eval cases for that tool rerun; the cached prefix changes once, not per request |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Anthropic from "@anthropic-ai/sdk"

const SearchOrdersArgs = z.object({
  Query: z.string().trim().min(1).max(200),
  Status: z.enum(["Pending", "Paid", "Shipped", "Cancelled"]).nullable(),
  Cursor: z.string().max(200).nullable(),
}).strict()

export const SearchOrdersTool = {
  Name: "SearchOrders",
  Writes: false,
  Schema: SearchOrdersArgs,
  Definition: {
    name: "SearchOrders",
    description: "Find the current customer's orders by order number, product name or phone. Call this before any tool that needs an order id. Returns at most 20 orders, newest first.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["Query", "Status", "Cursor"],
      properties: {
        Query: { type: "string", description: "What the customer typed, e.g. ORD-2026-000123 or a product name, at most 200 characters" },
        Status: { anyOf: [{ type: "string", enum: ["Pending", "Paid", "Shipped", "Cancelled"] }, { type: "null" }] },
        Cursor: { type: ["string", "null"], description: "Cursor from a previous result, or null" },
      },
    },
  } satisfies Anthropic.Tool,
  async Run(Ctx: TToolCtx, Args: z.infer<typeof SearchOrdersArgs>) {
    const Rows = await db.select({ Id: Orders.Id, Number: Orders.Number, Status: Orders.Status, TotalMinor: Orders.TotalMinor, CreatedAt: Orders.CreatedAt })
      .from(Orders)
      .where(and(eq(Orders.TenantId, Ctx.TenantId), eq(Orders.CustomerId, Ctx.CustomerId), Args.Status ? eq(Orders.Status, Args.Status) : undefined,
        or(eq(Orders.NumberKey, NameKeyV2(Args.Query)), sql`${Orders.SearchKey} % ${NameKeyV2(Args.Query)}`), AfterCursor(Args.Cursor)))
      .orderBy(desc(Orders.CreatedAt), desc(Orders.Id))
      .limit(21)
    return JSON.stringify({ Orders: Rows.slice(0, 20).map(ToModelOrder), Truncated: Rows.length > 20, Cursor: Rows.length > 20 ? MakeCursor(Rows[19]) : null })
  },
}
```

`TToolCtx` comes from the session (`TenantId`, `UserId`, `CustomerId`); the registry parses `Call.input` with `Schema` and turns a failure into an `is_error` result (`ai/agent-loops.md`). `ToModelOrder` formats `TotalMinor` as a display string and drops fields the model does not need. A test asserts that every `Definition.input_schema` lists the same keys as its Zod schema.

Other stacks: the SDK tool helpers (`betaZodTool`, `@beta_tool`) generate the schema from one definition; the rules (no tenant field, bounded results, server re-check) stay the same.

## Verify

- [ ] `[M]` `grep` finds no `TenantId` or `UserId` property in any tool `input_schema`.
- [ ] `[M]` A test calls each tool with another tenant's id and gets "not found".
- [ ] `[M]` Every list tool returns at most its cap and a `Truncated` flag.
- [ ] `[S]` Should-call and should-not-call eval cases pass for each tool.
- [ ] `[S]` Two identical write calls in one turn leave one record.
- [ ] `[A]` Tool metrics show call and error rates per tool per week.

## Pitfalls

- **Vague description ("Order tool")** → the model never calls it or calls it for everything → state when to call and when not.
- **One `RunSql` or `HttpRequest` tool** → the model can do anything an attacker writes into a document → one narrow tool per intent.
- **Returning the full row with internal columns** → token cost and personal data leaks → a mapped, minimal result.
- **Throwing from a tool** → the run dies and the model cannot recover → `is_error` result.
- **Putting `maxLength` or `minimum` in a strict schema** → the request fails with `400`, or (non-strict) the bound is not guaranteed → bounds in the description and in Zod on the server.

## Related

`ai/agent-loops.md` · `ai/prompt-injection.md` · `ai/structured-output.md` · `ai/prompt-caching.md` · `ai/evals.md` · `security/idor-object-access.md` · `backend/data/money.md` · `domains/egypt/arabic-text-search.md`
