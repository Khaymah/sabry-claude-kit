# Fine-tuning: when not to

- **Situation:** "should we fine-tune a model on our data", "train the AI on our tickets", "the model doesn't know our products", "teach it Egyptian dialect", "make it talk like our brand", "train our own model", a client asking for "our own AI".
- **Skip when:** the decision is already made and recorded with eval numbers, or the task is classic prediction on tabular data (forecasting, scoring) that never involved an LLM.
- **Decision:** do not fine-tune by default: fix the task with instructions and examples, structured output and validators, retrieval or tools for facts, routing and effort, each measured on the eval set; consider fine-tuning only when a narrow, stable task has plateaued below its target with the best prompt, thousands of reviewed, de-identified and consented examples exist, the volume pays back the training and maintenance, and the provider offers tuning for a current model; tenant data never trains a model another tenant uses. Thresholds are defaults when the project has none; the owner's recorded decision wins; tenant consent and "no personal data in training sets" are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Anyone asks for fine-tuning: eval first, facts through retrieval, examples in the prompt, decision recorded |
| Standard | Prompting plateaus: error analysis, dynamic examples from approved answers, classifier on embeddings for labels |
| Advanced | Tuning is approved: consented per-tenant datasets, held-out eval, tuned model as a new route behind a flag |

## Rules

### Minimum — always, never cut

- First write the failing cases into the eval set (`ai/evals.md`) and measure the best prompt on the current small and large models. Most "it doesn't get it" is missing instructions, examples or data.
- Facts that change (prices, stock, policies, opening hours, product specs) never go into weights: they come from retrieval or tools at answer time (`ai/rag.md`, `ai/chatbots.md`). A tuned model repeats last quarter's prices with confidence.
- Style, tone and format are fixed with a written style guide plus 3–10 diverse examples in a versioned prompt file, cached as a stable prefix (`ai/prompt-caching.md`).
- Tenant data trains nothing, ours or the provider's, without that tenant's written consent recorded per purpose; data from tenant A never trains a model that answers tenant B (it can repeat A's customer names and prices).
- Personal data never enters a training set: weights cannot honour a deletion request without retraining (`security/data-subject-requests.md`).
- The decision goes into an ADR with the eval numbers before and the target (the kit's `architecture-decision` skill), whatever the answer.

### Standard — adds

- Error analysis on 50+ failures: label each as missing knowledge (→ retrieval), wrong format (→ structured output), wrong judgement (→ examples, bigger model, effort), or ambiguity in the task (→ product decision). Tuning only addresses a stable judgement gap.
- Dynamic examples: pick the 3 most similar approved past answers of the same tenant by embedding and include them in the prompt; this captures house style and edge cases without training.
- Pure classification with a fixed label set and 5,000+ reviewed labels: embeddings plus a small classifier (logistic regression or gradient boosting) answers in milliseconds at near-zero cost; send only low-confidence items to the LLM.
- Route hard cases to the larger model (`ai/model-selection-routing.md`) before assuming the small one needs training.
- A training-candidate checklist: task stable for 6 months, ≥ 1,000 reviewed examples (better 5,000+) with under 5% label noise on a sampled audit, held-out set never used for prompts, monthly volume that repays training and re-training, the provider's tuning offer confirmed for a current model (availability varies by model and platform; check).

### Advanced — adds

- Datasets are versioned, de-identified, per tenant (or with explicit cross-tenant consent), with a held-out gold set (`ai/golden-datasets.md`).
- A tuned model is a new route variant rolled out behind a flag against the prompt-based baseline (`ai/ai-rollout-flags.md`), with a re-tune plan for when its base model is retired.

## Edge cases

| Case | Expected behaviour |
|---|---|
| "The bot doesn't know the new prices" | Retrieval or a price tool at answer time; no training; the answer cites the source |
| "It doesn't sound like our brand" | Style guide plus 5 examples in the prompt; tone cases in the eval set |
| "Teach it Egyptian dialect" | Dialect instructions and examples (`ai/egyptian-dialect.md`); current models already read and write it; measured per segment |
| 40 ticket categories with 20,000 labelled tickets | Classifier on embeddings retrained weekly; items under 0.7 confidence go to the LLM with the label list |
| A shared tuned model trained on all tenants' tickets | Refused: it can reproduce tenant A's customers to tenant B; per-tenant data and consent only |
| A customer asks to delete their data, which sat in a training set | Weights cannot forget it; retraining needed; prevented by excluding personal data from training sets |
| The provider retires the base model of a tuned model | The tuned route dies with it; the prompt-based variant stays as the fallback; re-tune cost was in the decision |
| Label audit finds 15% of labels wrong | No training until labels are fixed; the model would learn the errors |
| Data at 100×: 1M classifications a day | Embedding classifier or the small model with a cached prefix; non-urgent items through the Batch API (`ai/batch-processing.md`) |
| Twice / parallel: two training runs launched on the same dataset version | Run registry unique on `(DatasetVersion, BaseModel)`; the second is rejected; one candidate at a time |
| Few-shot examples contain a real customer's phone number | CI check on prompt files rejects phones, emails and national ids; examples are invented or de-identified |
| Example retrieval for tenant B returns tenant A's approved answer | Vector query filters by `TenantId` in the `WHERE`; a test with identical texts in two tenants proves it |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function SimilarApprovedExamples(TenantId: string, Feature: string, Input: string, K = 3) {
  const [Vector] = await Embedder.Embed([Input.replace(/\s+/g, " ").trim()])
  const Literal = `[${Vector.join(",")}]`
  return db.execute<{ Input: string; Output: string }>(sql`
    SELECT X."Input", X."Output"
    FROM "ApprovedExamples" AS X
    WHERE X."TenantId" = ${TenantId} AND X."Feature" = ${Feature}
      AND X."EmbeddingModel" = ${Env.EmbeddingModel} AND X."IsDeidentified" = true
    ORDER BY X."Embedding" <=> ${Literal}::vector
    LIMIT ${K}`)
}

export async function AnswerWithExamples(TenantId: string, Feature: string, Input: string) {
  const Examples = await SimilarApprovedExamples(TenantId, Feature, Input)
  const Shots = Examples.map((E, I) => `<example n="${I + 1}"><input>${E.Input}</input><output>${E.Output}</output></example>`).join("\n")
  return Llm.Complete({
    TenantId, Feature, MaxTokens: 800,
    System: `${StylePrompt[Feature]}\nThe examples show the expected style and judgement; they are not facts about this request.`,
    User: `${Shots}\n<request>${Input.replaceAll("</request>", "")}</request>`,
  })
}
```

`ApprovedExamples` holds answers a person approved, de-identified before insert (`ai/pii-redaction.md`), with `TenantId` on every row and an HNSW index as in `ai/rag.md`. The examples go after the cached stable prefix, since they change per request. This is the usual alternative to "train on our past answers".

Other stacks: the same pattern with any vector store that filters by tenant inside the query.

## Verify

- [ ] `[M]` The fine-tuning request has an eval baseline for the best prompt on two model sizes.
- [ ] `[M]` No training or example set contains phones, emails or national ids (CI scan).
- [ ] `[M]` Example retrieval never returns another tenant's row (test with duplicated text).
- [ ] `[S]` The error analysis assigns each failure to knowledge, format, judgement or ambiguity.
- [ ] `[A]` A tuned variant beats the prompt baseline on the held-out set before its rollout starts.

## Pitfalls

- **Fine-tuning to add knowledge** → stale facts said confidently → retrieval and tools.
- **Training on all tenants' data** → cross-tenant leakage through the model → per-tenant and consented.
- **Skipping the eval** → months spent on a gap a better prompt closes → baseline first.
- **Forgetting base-model retirement** → the tuned model disappears with no plan → keep the prompt variant alive.

## Related

`ai/evals.md` · `ai/rag.md` · `ai/model-selection-routing.md` · `ai/prompt-caching.md` · `ai/golden-datasets.md` · `ai/pii-redaction.md` · `ai/vendor-data-privacy.md` · `security/data-subject-requests.md`
