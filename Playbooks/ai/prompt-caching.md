# Prompt caching

- **Situation:** "the AI bill is mostly input tokens", a long system prompt or reference document sent on every call, chat history resent each turn, agent loops, "caching isn't working", `cache_read_input_tokens` stays zero, slow time to first token on long prompts.
- **Skip when:** prompts are short (below the model's minimum cacheable prefix: 512 tokens on the newest Claude models, up to 4,096 on older ones such as Haiku 4.5; check the docs for the model in use) or each request shares nothing with the next. Budgets and metering: `ai/cost-limits.md`; caching our own responses: `backend/reliability/caching.md`.
- **Decision:** build every request in a fixed order (sorted tools → frozen system prompt → stable reference text → per-tenant stable block → history → the new message), mark cache breakpoints at those boundaries with `cache_control`, keep anything that changes per request after the last breakpoint, and prove hits through `cache_read_input_tokens` in the usage table. The breakpoint plan and TTL are defaults when the project has none; the project's existing prompt layout wins when its hit rate is measured and fine.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | A stable prefix above the minimum: one breakpoint after it, nothing volatile before it, cached tokens metered |
| Standard | Chats, agents or several features: layered breakpoints, deterministic tool order, history caching, hit-rate alert |
| Advanced | High volume or bursty traffic: 1-hour TTL where the gap pays, pre-warming before known bursts, cache diagnostics |

## Rules

### Minimum — always, never cut

- Caching is an exact prefix match over `tools` → `system` → `messages`; one changed byte invalidates everything after it. Nothing per request (timestamp, request id, user name, today's date, random example order) goes before a breakpoint.
- Put the date or time, when needed, in the user turn at the end, rounded to the day in Africa/Cairo (or the tenant zone), not in the system prompt.
- Serialise any JSON in the prefix deterministically (sorted keys) and send the tool list in a fixed, sorted order; a feature-dependent tool set is a different prefix per feature, by design.
- Record `cache_creation_input_tokens` and `cache_read_input_tokens` per call in the usage table (`ai/cost-limits.md`); "caching works" means non-zero reads in production, not a flag in code.
- The provider cache is isolated per workspace on the Claude API (per organisation on Bedrock and Vertex) and never shared across organisations, so traffic split across workspaces caches separately; but our prompts still never mix tenants: a tenant's own data sits in a per-tenant block after the shared part, never in the shared system prompt.

### Standard — adds

- Breakpoint layout (max 4): after tools + system (shared by all tenants), after the per-tenant block (policies, catalogue extract), and on the last history message in a chat or agent loop, so each turn reads the previous turn's prefix.
- Each breakpoint looks back at most 20 content positions for an earlier entry: an agent turn that appends more than ~15 positions of text or images gets an intermediate breakpoint, or the next request misses silently.
- Prompts live in versioned files; a prompt change is deployed knowing it cold-starts the cache once.
- Changing model, effort level or thinking settings mid-conversation invalidates the cache (caches are per model); route by feature, not per turn, and use mid-conversation system messages instead of editing `system` for instructions that change during a chat.
- Alert when a feature's hit rate (`cache_read / (cache_read + cache_creation + input)`) drops below its 7-day level by half (`quality/observability/alerting.md`).

### Advanced — adds

- TTL by start-to-start gap: under 5 minutes → default 5-minute TTL; 5–60 minutes → `ttl: "1h"` (writes cost 2× instead of 1.25×); over an hour → re-warm only before known bursts.
- Pre-warm with a `max_tokens: 0` request using the same model, tools, system and thinking settings before a scheduled burst (a morning report run).
- Use the cache diagnostics beta in staging to find which byte broke the prefix.

## Edge cases

| Case | Expected behaviour |
|---|---|
| System prompt starts with `Today is ${new Date()}` | Zero cache reads; fix moves the day into the last user turn; reads appear on the next calls |
| Tool list built from `Object.keys` of a set that changes order between deploys or requests | Tools sorted by name before sending; identical bytes on every request |
| Prefix of 400 tokens | Not cacheable (minimum 512 on the newest models, 1,024–4,096 on older ones); no breakpoint added, no misleading metric |
| Tenant A's catalogue block in the cached prefix, tenant B calls next | B's prefix differs after the shared part, so B never reads A's block; the shared system prompt has no tenant data |
| Attacker learns that a cached response layer of ours keys only by the question text | Our response cache (not the provider's) keys by `TenantId`, feature, model, schema version and input hash; a key without `TenantId` fails review |
| Chat turn 30 of a long conversation | The breakpoint on the last history message makes turn 30 read turns 1–29 from cache; history trimming happens at fixed points so the prefix stays stable between trims |
| User replies after 20 minutes | 5-minute entry expired: one cache write; if this is the normal gap for the feature, Advanced switches it to the 1-hour TTL |
| Twice / parallel: 20 identical requests start in the same second after a deploy | The entry exists only once the first response starts, so the first few each pay a write; acceptable, or pre-warm with one `max_tokens: 0` call before opening traffic |
| Data at 100×: 50 requests/s sharing a 30,000-token prefix | Shared prefix read from cache at the cache-read price on each call; metered per call; the 5-minute entry stays warm because each read refreshes it |
| Effort raised from `low` to `high` mid-chat for one hard question | Cache for the messages is invalidated for that call; route hard questions to a separate feature call instead |
| Personal data redacted with per-request placeholders | Placeholders differ per request, so redacted text goes after the last breakpoint (`ai/pii-redaction.md`) |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Anthropic from "@anthropic-ai/sdk"

export function BuildRequest(Feature: TFeature, TenantBlock: string, History: Anthropic.MessageParam[], UserText: string): Anthropic.MessageCreateParamsNonStreaming {
  const Tools = [...Feature.Tools].sort((A, B) => A.name.localeCompare(B.name))
  if (Tools.length) Tools[Tools.length - 1] = { ...Tools[Tools.length - 1], cache_control: { type: "ephemeral" } }
  const Last = History.at(-1)
  const CachedHistory = Last && typeof Last.content !== "string"
    ? [...History.slice(0, -1), { ...Last, content: Last.content.map((B, I, All) => (I === All.length - 1 ? { ...B, cache_control: { type: "ephemeral" as const } } : B)) }]
    : History
  return {
    model: Feature.Model,
    max_tokens: Feature.MaxTokens,
    tools: Tools,
    system: [
      { type: "text", text: Feature.SystemPrompt, cache_control: { type: "ephemeral" } },
      ...(TenantBlock ? [{ type: "text" as const, text: TenantBlock, cache_control: { type: "ephemeral" as const } }] : []),
    ],
    messages: [...CachedHistory, { role: "user", content: `${UserText}\n\nToday (Africa/Cairo): ${CairoDate()}` }],
  }
}

export const UsageTokenFields = (Usage: Anthropic.Usage) => ({
  InputTokens: Usage.input_tokens,
  OutputTokens: Usage.output_tokens,
  CacheWriteTokens: Usage.cache_creation_input_tokens ?? 0,
  CachedTokens: Usage.cache_read_input_tokens ?? 0,
})
```

`UsageTokenFields` feeds the adapter's usage row of `ai/cost-limits.md`, which gains a `CacheWriteTokens integer NOT NULL DEFAULT 0` column next to `CachedTokens`.

With tools, the tool breakpoint plus two system breakpoints plus the history one is the 4-breakpoint maximum; with no tools, the history breakpoint still fits. Store history content as block arrays so the last block can carry the marker (a text or tool block; a `thinking` block cannot carry one). An empty tenant block is left out, since an empty text block is rejected. `CairoDate` formats with `Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" })`, never a fixed offset. `Feature.Model` comes from config (for example `claude-sonnet-5-5`).

Other stacks: the Python SDK takes the same `cache_control` blocks; for the simplest case a top-level `cache_control` caches the last cacheable block automatically.

## Verify

- [ ] `[M]` Two identical requests a minute apart: the second shows `cache_read_input_tokens > 0`.
- [ ] `[M]` `grep` finds no `new Date()`, `Date.now()` or request id inside system prompt builders.
- [ ] `[S]` Tool definitions serialise to identical bytes across two process restarts (snapshot test).
- [ ] `[S]` Hit rate per feature is on the dashboard with an alert.
- [ ] `[A]` A pre-warm before the scheduled run shows reads on the first real request.

## Pitfalls

- **Breakpoint on a block that changes each call** → a write every time, never a read, at 1.25× cost → mark only stable ends.
- **User's name in the system prompt "for personalisation"** → one cache per user → move it to the user turn.
- **Switching models per turn for cost** → each model has its own cache → measure before cascading (`ai/cost-limits.md`).
- **Assuming caching from the code** → silent misses → read the usage fields.
- **1-hour TTL everywhere** → double write cost with continuous traffic → pick by measured gap.

## Related

`ai/cost-limits.md` · `ai/llm-calls.md` · `ai/agent-loops.md` · `ai/pii-redaction.md` · `backend/reliability/caching.md` · `backend/data/time-zones.md` · `quality/observability/alerting.md`
