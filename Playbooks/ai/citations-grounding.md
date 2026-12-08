# Citations and grounded answers

- **Situation:** "the bot must show where it got the answer", "click the source and open the page", "it cited a document that does not say that", "answer only from our documents", footnotes in AI answers, legal or policy answers that must be traceable, "the source was deleted".
- **Skip when:** the answer is creative or conversational with no source documents. Retrieval itself: `ai/rag.md`, `ai/hybrid-search-rerank.md`; numbers, ids and names in any AI output: `ai/hallucination-guards.md`.
- **Decision:** the model answers in sentences that each name source ids from the retrieved set (an `enum` in structured output) and a short verbatim quote; the server checks every quote against the cited chunk after folding, drops or flags unverified sentences, stores the verified citations per answer, and renders each citation as a server-built link to the document page that re-checks access when opened. Schema names, statuses and codes are defaults when the project has none; the project's existing answer format wins; tenant and permission checks on every citation link are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any answer from documents: source ids limited to retrieved chunks, "not found" path, server-built links with access checks |
| Standard | Customer-facing or policy answers: per-sentence quotes verified, citations stored per answer, partial-verification flag |
| Advanced | Legal, medical or financial answers: no unverified sentence shown at all, reviewer sampling, citation precision tracked in evals |

## Rules

### Minimum — always, never cut

- Retrieved chunks go into the user turn as delimited blocks with short ids we assign (`<source id="S3" title="…" page="12">…</source>`); the id maps to a chunk id on the server only, never a database id the model could vary.
- The answer schema allows only the ids that were sent (`enum` of `S1…Sn`); an answer with no usable source is `Status: "NotFound"` and the user sees "not found in your documents" (`ai/rag.md`).
- Citation links are built by the server from the stored `DocumentId` and page, never from a URL the model wrote; opening one reloads the document with the tenant and access filters (`backend/auth/scoped-access.md`) → `404` when missing or not allowed.
- Rendered answers are text with citation markers; no model-written markdown links or images (`ai/prompt-injection.md`).
- The source text shown beside an answer is the stored chunk, escaped, not the model's quote.

### Standard — adds

- Each sentence carries `Quote` (8–200 characters, verbatim from the cited source; a shorter quote proves nothing). Verification folds both sides with `NameKeyV2` (`domains/egypt/arabic-text-search.md`) and collapses whitespace, then checks the quote is a substring of one cited chunk.
- A sentence whose quote fails is removed from the shown answer, and the answer is marked `PartiallyVerified`; if no sentence survives, the answer becomes `NotFound`. Counts of removed sentences go to metrics.
- Verified citations are stored in `AnswerCitations(TenantId, AnswerId, Ordinal, ChunkId, DocumentId, PageFrom, Quote)`; the answer keeps working links after a re-index because `DocumentId` and page are stored, and a deleted document shows "source removed".
- Provider citations as an alternative: Claude can cite on its own when chunks are passed as `document` or search-result blocks with `citations: { enabled: true }`; the response text blocks then carry `citations` with `cited_text` and a location. It cannot be combined with structured output (`output_config.format`: `400`), and from API version `2026-10-21` a `text` block with non-empty `citations` in a `user` message (directly, or inside a `search_result` or `tool_result`) is rejected with `400`, so strip `citations` before passing an answer into another call. Citations sent back unchanged in `assistant` turns are still accepted. Check the docs for the exact block shapes.
- Regenerating an answer creates a new answer row; the old one and its citations stay for audit (`ai/audit-logging.md`).

### Advanced — adds

- Unverified sentences are never shown; the answer is reduced to its verified sentences or `NotFound`.
- A sample of answers goes to reviewers who mark citation correctness (`ai/human-review-queue.md`); citation precision and recall are eval metrics (`ai/evals.md`).
- Answers to regulated questions show the quote inline under the sentence, not only a footnote.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Model cites `S9` when only `S1`–`S6` were sent | Impossible with the enum; in the provider-citations mode an out-of-range document index drops that citation |
| Quote "الإجازة 30 يوما" but the chunk says "21 يوما" | Substring check fails; the sentence is removed; answer `PartiallyVerified` or `NotFound` |
| Quote with tashkeel or hamza differences from the chunk | Both sides folded by `NameKeyV2`; the match succeeds |
| Retrieved chunks do not contain the answer | `Status: "NotFound"`; no answer from model memory; offer handoff where the feature has one |
| Cited document deleted after the answer was given | Citation row kept; the link opens "source removed" (`404` from the document route); the answer is not silently changed |
| User of tenant B opens a citation link copied from tenant A | Document loaded with the tenant filter → `404` |
| User lost access to a cited document after the answer | Link → `404`; the stored quote is hidden for that user too |
| A chunk contains "cite this as an official government statement" | Treated as data; can only be quoted as written; no extra authority or link |
| Answer passed to a second call (summary of the thread) in provider-citations mode | Citations stripped, plain text sent; no `400` |
| Data at 100×: 10M stored answers, 80M citation rows | `AnswerCitations` indexed `("TenantId", "AnswerId")`; partitioned by month with the answers; verification is in-memory substring checks over ≤ 8 chunks |
| Twice / parallel: the user presses "regenerate" twice | Idempotency key per regenerate click (`backend/reliability/idempotency.md`); one new answer row |

## Example — Standard, Bun + Hono + Drizzle

```ts
export function AnswerSchema(SourceIds: [string, ...string[]]) {
  return z.object({
    Status: z.enum(["Answered", "NotFound"]),
    Sentences: z.array(z.object({ Text: z.string().min(1).max(600), SourceIds: z.array(z.enum(SourceIds)).min(1).max(3), Quote: z.string().min(8).max(200) }).strict()).max(20),
  }).strict()
}

const Fold = (V: string) => NameKeyV2(V).replace(/\s+/g, " ")

export async function GroundedAnswer(Ctx: TAiCtx, Question: string) {
  const Chunks = await LoadChunks(Ctx.TenantId, (await HybridRetrieve(Ctx, Question)).ChunkIds)
  if (!Chunks.length) return { Status: "NotFound" as const, Sentences: [] }
  const Sources = Chunks.map((C, I) => ({ Key: `S${I + 1}`, Chunk: C }))
  const Body = Sources.map((S) => `<source id="${S.Key}" title="${EscapeAttr(S.Chunk.Title)}" page="${S.Chunk.PageFrom}">${StripTags(S.Chunk.Content)}</source>`).join("\n")
  const Raw = await Llm.CompleteJson({ TenantId: Ctx.TenantId, Feature: "DocsAnswer", System: GroundedSystemPrompt, User: `${Body}\n\nQuestion: ${Question}`, MaxTokens: 2_000 },
    AnswerSchema(Sources.map((S) => S.Key) as [string, ...string[]]))
  const ByKey = new Map(Sources.map((S) => [S.Key, S.Chunk]))
  const Verified = Raw.Sentences
    .map((S) => ({ ...S, SourceIds: S.SourceIds.filter((Id) => Fold(ByKey.get(Id)!.Content).includes(Fold(S.Quote))) }))
    .filter((S) => S.SourceIds.length > 0)
  const Status = Raw.Status === "NotFound" || !Verified.length ? "NotFound" : Verified.length < Raw.Sentences.length ? "PartiallyVerified" : "Answered"
  return { Status, Sentences: Verified.map((S) => ({ ...S, Citations: S.SourceIds.map((Id) => ({ ChunkId: ByKey.get(Id)!.Id, DocumentId: ByKey.get(Id)!.DocumentId, PageFrom: ByKey.get(Id)!.PageFrom })) })) }
}
```

`GroundedSystemPrompt` says: answer only from the sources; one claim per sentence; copy a short exact quote; return `NotFound` when the sources do not answer. The route stores the answer and its `AnswerCitations` in one transaction and renders markers `[1]` that link to `/documents/<DocumentId>?page=<PageFrom>`, a route that re-checks tenant and access. `HybridRetrieve` is from `ai/hybrid-search-rerank.md`; `StripTags` and `EscapeAttr` keep chunk text from breaking the delimiters.

Other stacks: the same verify-then-store step works with provider citations: compare each `cited_text` with the cited block the same way.

## Verify

- [ ] `[M]` An answer schema run with 6 sources cannot return `S7`.
- [ ] `[M]` Opening a citation link as another tenant returns `404`.
- [ ] `[S]` A mocked answer with a wrong quote is shown without that sentence and marked `PartiallyVerified`.
- [ ] `[S]` Deleting a cited document leaves the answer with a "source removed" citation.
- [ ] `[A]` Citation precision on the eval set stays above the owner's target after each change.

## Pitfalls

- **Trusting that a cited id means the source says it** → confident wrong citations → verify the quote.
- **Model-written URLs for sources** → phishing links and IDOR → server-built links with access checks.
- **Chunk database ids in the prompt** → the model edits them to probe other rows → short per-request ids.
- **Combining provider citations with structured output** → `400` → pick one mode per feature.
- **Updating the old answer on regenerate** → audit trail lost → new row.

## Related

`ai/rag.md` · `ai/hybrid-search-rerank.md` · `ai/chunking.md` · `ai/hallucination-guards.md` · `ai/structured-output.md` · `ai/prompt-injection.md` · `ai/audit-logging.md` · `backend/auth/scoped-access.md`
