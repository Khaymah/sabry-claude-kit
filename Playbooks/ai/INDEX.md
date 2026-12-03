# AI playbooks

Pick 1–3 files whose situation matches the task. File paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. `planned` = not written yet: work without it and say so.

Default provider in examples: Anthropic Claude via `@anthropic-ai/sdk`, always behind an adapter. Model ids and prices change: check current model list and pricing before hardcoding anything.

| Situation | File | Status |
|---|---|---|
| Call an LLM from the backend: timeouts, retries, streaming, JSON output, logging | `llm-calls.md` | ✅ |
| Answer questions from the tenant's own documents, embeddings, pgvector, citations | `rag.md` | ✅ |
| The model reads user documents, emails or web pages, or can call tools | `prompt-injection.md` | ✅ |
| AI bill, per-tenant budgets, caching, model choice, abuse by long inputs | `cost-limits.md` | ✅ |
| Test an AI feature, prompt change, model upgrade, "is it better now" | `evals.md` | ✅ |
| Customer-support chatbot, handoff to a human, Arabic dialects, no invented prices | `chatbots.md` | ✅ |
| Get JSON or a category from the model, invented ids, cut-off output | `structured-output.md` | ✅ |
| AI that calls tools over several steps, step and token caps, duplicate actions | `agent-loops.md` | ✅ |
| Arabic, Egyptian dialect, Franco or mixed-language input and answers | `arabic-text.md` | ✅ |
| Show the answer while it is written, stop button, reload mid-answer, proxy buffering | `streaming-ui.md` | ✅ |
| Search by meaning, similar items, pgvector index choice, changing the embedding model | `semantic-search.md` | ✅ |
| Read invoices, receipts, ID cards or transfer screenshots with AI, then human review | `document-extraction.md` | ✅ |
| Phones, national IDs and other personal data before they reach the model | `pii-redaction.md` | ✅ |
| Cut input-token cost with prompt caching, cache not hitting | `prompt-caching.md` | ✅ |
| Moderate or classify user comments, reviews and messages with AI | `moderation.md` | ✅ |
| Record and explain what the AI decided, overrides, disputes | `audit-logging.md` | ✅ |
