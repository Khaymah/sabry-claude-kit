# Agent loops and tool execution

- **Situation:** "let the AI do the task step by step", an assistant that looks things up and acts, a tool-use loop, "the agent ran 200 steps", "it created the order twice", tools that read or change the tenant's data.
- **Skip when:** one call answers the request (`ai/llm-calls.md`), or a fixed pipeline in code decides every step (a workflow, not an agent). Which tools a feature may hold and when writes need confirmation: `ai/prompt-injection.md`; this file covers running the loop.
- **Decision:** our server owns the loop: a persisted `AgentRuns` row with hard caps on steps, tokens and wall time, one active run per conversation, every tool executed through a registry that injects the tenant and user from the session and dedupes writes by `(RunId, ToolUseId)`. Caps, codes and table names are defaults when the project has none; the owner's limits and existing conventions win; tenant scoping and write idempotency are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any loop with tools: step cap, tool registry with server-injected tenant, validated arguments, bounded results |
| Standard | Tools that write or users who wait: persisted runs, idempotent writes, token budget, cancel, resume after crash |
| Advanced | Long or many concurrent runs: queue with concurrency caps, task budgets, loop detection, per-tool circuit breakers |

## Rules

### Minimum — always, never cut

- Hard caps per run: steps (default 10), tool calls per step (default 5), wall time (default 120 s). Hitting one ends the run with status `StepLimit`/`TimedOut` and a message to the user, never a silent cut.
- Tools are looked up in a server registry by name; an unknown name or one outside the feature's allowlist returns an `is_error` tool result, never an exception that kills the run.
- The model never supplies `TenantId`, `UserId` or role. The registry passes them from the session; every query inside a tool carries the tenant filter, including UPDATE and DELETE (`backend/data/multi-tenancy.md`), and each tool checks the session user's permission for its action, as the matching API route would (`backend/auth/rbac.md`).
- Tool arguments are parsed with Zod (bounded strings, ids as uuid, counts ≤ 100); a failure is an `is_error` result the model can correct, at most twice per tool per run.
- Every `tool_use` block in a turn gets exactly one `tool_result`, including calls over the per-step cap (an `is_error` result); a missing result makes the next request fail.
- Tool results are bounded: list tools return at most 50 rows with a `Truncated` flag and a cursor, text results are capped (default 8,000 characters). A tool never dumps a table into the context.
- A record from another tenant or another user is "not found" inside the tool, the same text as a missing id, so the model cannot probe ids (`backend/auth/rbac.md`).
- Append the full assistant `content` (including thinking blocks) to the history every turn, and return all `tool_result` blocks of one turn in one user message; forced `tool_choice` is rejected by current models, use `auto`.

### Standard — adds

- `AgentRuns(Id, TenantId, ConversationId, UserId, ParentRunId, TaskKey, Feature, Status, Steps, InputTokens, OutputTokens, Result, StartedAt, EndedAt)` with `Status` one of `Queued`, `Running`, `Cancelling`, `Done`, `Failed`, `TimedOut`, `Cancelled`, `StepLimit`, `BudgetExceeded`, `Skipped` (`ParentRunId`, `TaskKey`, `Result` jsonb, `Queued` and `Skipped` serve child runs of `ai/multi-agent-orchestration.md`; a child has a NULL `ConversationId`) and `AgentSteps(TenantId, RunId, ToolUseId, Tool, ArgsHash, Status, ResultSummary)`; a partial unique index allows one active (`Running` or `Cancelling`) run per conversation.
- Write tools are idempotent: they insert `AgentSteps` with `UNIQUE ("TenantId", "RunId", "ToolUseId")` in the same transaction as the change; a replayed `ToolUseId` returns the stored result instead of acting twice. Calls to outside services use an idempotency key built from the same pair (`backend/reliability/idempotency.md`).
- Token budget per run, checked before each step against the tenant budget (`ai/cost-limits.md`); exhausted → the run ends with `BudgetExceeded`.
- No database transaction is held open across a model call or a slow tool; each step commits on its own.
- Cancel: the user's stop request sets `Status = 'Cancelling'`; the loop checks it between steps and aborts the in-flight model call with an `AbortSignal`.
- A run left `Running` or `Cancelling` past its wall cap plus 60 s (worker crash) is ended `Failed` by a sweeper or by the next start attempt, so a dead worker never locks the conversation.
- Runs longer than a request go to a job (`backend/reliability/background-jobs.md`); the client follows progress by run id (`ai/streaming-ui.md`).

### Advanced — adds

- Loop detection: the same tool with the same `ArgsHash` three times in a run ends it with `Looping`.
- Global and per-tenant caps on concurrent runs through the job queue; per-tool timeouts and a circuit breaker for flaky outside APIs.
- The API's task budget (`output_config.task_budget`, beta) lets the model pace itself; our hard caps still apply.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Model asks for step 11 of a 10-step cap | Run ends `StepLimit`; user sees what was done and a "continue" option; no 11th model call |
| Tool argument `OrderId` belongs to tenant B (attacker typed it, or a poisoned document) | Tool query filters by session tenant, finds nothing, returns "order not found"; logged; no 403 that confirms the id |
| Model calls `DeleteCustomer`, which is not in this feature's registry | `is_error` result "tool not available"; run continues; the attempt is logged |
| `SearchOrders` matches 40,000 rows | Returns 50 rows, `Truncated: true` and a cursor; index `(TenantId, CreatedAt)` keeps it fast |
| Tool times out after 10 s | `is_error` result "timed out"; the model may retry once; the run is not marked failed |
| Worker crashes after `CreateRefundDraft` committed but before the result reached the model | On resume the same `ToolUseId` hits the unique key; the stored result is returned; one draft exists |
| Twice / parallel: the user presses send twice, or two tabs start a run on one conversation | Partial unique index on active runs (`Running`, `Cancelling`): the second `INSERT` fails → `409 AGENT_RUN_ACTIVE`; one run executes |
| Same read tool called with identical args 3 times | Advanced: run ends `Looping`; Standard: the step cap ends it |
| Token budget runs out mid-run | Before the next step the budget check fails; run ends `BudgetExceeded`; finished steps stay |
| User cancels while a write tool runs | The write finishes and commits (it is atomic); the loop stops before the next model call |
| Data at 100×: 1,000 runs at once at month end | Runs are jobs with a per-tenant concurrency cap (default 3) and a global cap; extra runs wait `Queued`; DB connections are never held across model calls |
| Model returns `stop_reason: "max_tokens"` with a half tool call | The partial `tool_use` is not executed; the run ends `Failed` with the finished steps kept; raise the feature's `max_tokens` if it recurs |
| Model asks for 8 tool calls in one step (cap 5) | Calls 1–5 run; calls 6–8 get an `is_error` result "too many tool calls in one step", so every `tool_use` id still gets a result and the next request is valid |

## Example — Standard, Bun + Hono + Drizzle

```ts
import Anthropic from "@anthropic-ai/sdk"

export async function RunAgent(Ctx: { TenantId: string; UserId: string; Feature: string }, ConversationId: string, Messages: Anthropic.MessageParam[]) {
  const [Run] = await db.insert(AgentRuns).values({ TenantId: Ctx.TenantId, ConversationId, UserId: Ctx.UserId, Status: "Running" })
    .onConflictDoNothing().returning({ Id: AgentRuns.Id })
  if (!Run) throw new AppError("AGENT_RUN_ACTIVE", 409)
  const Tools = Registry.ForFeature(Ctx.Feature)
  const Deadline = Date.now() + 120_000
  try {
    for (let Step = 0; Step < 10; Step++) {
      if (Date.now() > Deadline) return EndRun(Ctx.TenantId, Run.Id, "TimedOut")
      if (await IsCancelling(Ctx.TenantId, Run.Id)) return EndRun(Ctx.TenantId, Run.Id, "Cancelled")
      await ReserveBudget(Ctx.TenantId, CurrentPeriod(), 4_000, await PlanLimit(Ctx.TenantId))
      const Res = await Sdk.messages.create({ model: Env.LlmModelAgent, max_tokens: 4_000, system: AgentSystemPrompt, tools: Tools.Definitions, messages: Messages },
        { timeout: Math.max(1_000, Deadline - Date.now()), signal: CancelSignal(Run.Id) })
      await RecordRunUsage(Ctx.TenantId, Run.Id, Res.usage)
      Messages.push({ role: "assistant", content: Res.content })
      if (Res.stop_reason !== "tool_use") return EndRun(Ctx.TenantId, Run.Id, Res.stop_reason === "end_turn" ? "Done" : "Failed")

      const Calls = Res.content.filter((B): B is Anthropic.ToolUseBlock => B.type === "tool_use")
      const Results = await Promise.all(Calls.map((Call, I) => I < 5
        ? Tools.Execute({ ...Ctx, RunId: Run.Id }, Call)
        : Promise.resolve<Anthropic.ToolResultBlockParam>({ type: "tool_result", tool_use_id: Call.id, is_error: true, content: "too many tool calls in one step" })))
      Messages.push({ role: "user", content: Results })
    }
    return EndRun(Ctx.TenantId, Run.Id, "StepLimit")
  } catch (Err) {
    await EndRun(Ctx.TenantId, Run.Id, Err instanceof AppError && Err.Code === "AI_BUDGET_EXCEEDED" ? "BudgetExceeded" : "Failed")
    throw Err
  }
}

export async function ExecuteWrite(Ctx: TToolCtx, Call: Anthropic.ToolUseBlock, Tool: TWriteTool): Promise<Anthropic.ToolResultBlockParam> {
  const Args = Tool.Schema.safeParse(Call.input)
  if (!Args.success) return { type: "tool_result", tool_use_id: Call.id, is_error: true, content: Args.error.message.slice(0, 500) }
  return db.transaction(async (Tx) => {
    const [Fresh] = await Tx.insert(AgentSteps).values({ TenantId: Ctx.TenantId, RunId: Ctx.RunId, ToolUseId: Call.id, Tool: Tool.Name, ArgsHash: HashArgs(Args.data), Status: "Done" })
      .onConflictDoNothing({ target: [AgentSteps.TenantId, AgentSteps.RunId, AgentSteps.ToolUseId] }).returning({ Id: AgentSteps.Id })
    if (!Fresh) {
      const [Prior] = await Tx.select({ ResultSummary: AgentSteps.ResultSummary }).from(AgentSteps)
        .where(and(eq(AgentSteps.TenantId, Ctx.TenantId), eq(AgentSteps.RunId, Ctx.RunId), eq(AgentSteps.ToolUseId, Call.id)))
      return { type: "tool_result", tool_use_id: Call.id, content: Prior?.ResultSummary ?? "already done" }
    }
    const Summary = await Tool.Run(Tx, { TenantId: Ctx.TenantId, UserId: Ctx.UserId }, Args.data)
    await Tx.update(AgentSteps).set({ ResultSummary: Summary }).where(and(eq(AgentSteps.TenantId, Ctx.TenantId), eq(AgentSteps.Id, Fresh.Id)))
    return { type: "tool_result", tool_use_id: Call.id, content: Summary }
  })
}
```

Migration: `CREATE UNIQUE INDEX "AgentRunsOneActive" ON "AgentRuns" ("TenantId", "ConversationId") WHERE "Status" IN ('Running', 'Cancelling')` and `UNIQUE ("TenantId", "RunId", "ToolUseId")` on `AgentSteps`. `Tool.Run` does only database work inside `Tx`; a write tool that calls an outside API records the step first and calls out after commit with the idempotency key. `EndRun` settles the budget (`ai/cost-limits.md`).

Other stacks: the SDK tool runners (`toolRunner`, `@beta_tool`) can drive the loop; keep the caps, the registry and the idempotent write wrapper in our code either way. Hosted agents (Claude Managed Agents) replace the loop, not the tenant checks inside our tools.

## Verify

- [ ] `[M]` A mocked model that always asks for a tool stops after 10 model calls with status `StepLimit`.
- [ ] `[M]` A tool call with tenant B's id from tenant A's session returns "not found" and changes nothing.
- [ ] `[M]` A list tool never returns more than 50 rows to the model.
- [ ] `[S]` Replaying the same `ToolUseId` twice creates one record.
- [ ] `[S]` Two parallel run starts on one conversation: one 201, one `409 AGENT_RUN_ACTIVE`.
- [ ] `[A]` The same call three times ends the run `Looping`.

## Pitfalls

- **`while (stop_reason === "tool_use")` with no cap** → runaway cost → step, time and token caps.
- **Tenant id in the tool schema** → model-chosen tenant → injected from the session.
- **Returning only the text of the assistant turn to history** → thinking and tool blocks lost, broken next turn → append `Res.content`.
- **Tool results split across several user messages** → the model stops calling tools in parallel → one message.
- **A transaction around the whole loop** → locks held for minutes → one short transaction per step.

## Related

`ai/prompt-injection.md` · `ai/llm-calls.md` · `ai/cost-limits.md` · `ai/streaming-ui.md` · `backend/reliability/idempotency.md` · `backend/reliability/background-jobs.md` · `backend/data/multi-tenancy.md` · `backend/auth/rbac.md`
