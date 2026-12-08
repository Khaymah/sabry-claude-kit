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
| Roll out an AI feature, prompt or model change gradually, shadow test it, or switch it off fast | `ai-rollout-flags.md` | ✅ |
| Run AI over thousands of records overnight at lower cost (batch API) | `batch-processing.md` | ✅ |
| Split documents into chunks for RAG: structure first, size caps, headings, pages, versioned hashing | `chunking.md` | ✅ |
| AI answers that cite the exact document and page, with quotes verified and access-checked links | `citations-grounding.md` | ✅ |
| Let AI tag or categorise records from the tenant's own tag list, with suggestions, thresholds and backfills | `classification-tagging.md` | ✅ |
| Long chats or agent runs: what history to send, running summaries, token budgets, never truncating silently | `context-window-management.md` | ✅ |
| The assistant should remember a user's preferences across conversations, safely and deletably | `conversation-memory.md` | ✅ |
| The bot must understand Egyptian expressions (bokra, amounts in words, yes/no) and reply in Egyptian | `egyptian-dialect.md` | ✅ |
| Users rate AI answers and the team turns failures into fixes | `feedback-loops.md` | ✅ |
| Someone asks to fine-tune or train a model on our data | `fine-tuning-when-not.md` | ✅ |
| Build and maintain the test set of real cases for an AI feature | `golden-datasets.md` | ✅ |
| Stop the AI from inventing prices, numbers, ids, dates, phones or links before anyone sees them | `hallucination-guards.md` | ✅ |
| A person must approve AI output: one shared review queue with claims, versions, SLA and escalation | `human-review-queue.md` | ✅ |
| Combine keyword and vector retrieval, fuse with RRF, rerank the top candidates with a fallback | `hybrid-search-rerank.md` | ✅ |
| AI answers are slow; time-to-first-token and latency targets for AI routes | `latency-budgets.md` | ✅ |
| Expose our product to AI assistants through an MCP server, or use a third-party MCP server | `mcp-servers.md` | ✅ |
| Pick the Claude model and effort per feature, cheap first, escalate once, plan caps, retired model ids | `model-selection-routing.md` | ✅ |
| Split one AI job across several agents: code-owned fan-out, read-only children, shared budget, partial results | `multi-agent-orchestration.md` | ✅ |
| Make scanned Arabic PDFs and archives searchable text (OCR), reversed letters from PDFs | `ocr-arabic-documents.md` | ✅ |
| Check every AI answer before customers see it (promises, leaks, personal data) | `output-guardrails.md` | ✅ |
| Charge tenants for AI usage with credits, overage and invoices | `per-tenant-ai-billing.md` | ✅ |
| The AI provider is down or overloaded; fallback model, second provider, circuit breaker | `provider-fallback.md` | ✅ |
| Customers-also-bought, related products and recommended-for-you lists | `recommendations-basic.md` | ✅ |
| AI writes a paragraph explaining a report's numbers or a monthly digest | `report-narratives.md` | ✅ |
| Summarise tickets, threads, documents or calls with attribution, audience filtering and fact checks | `summarisation.md` | ✅ |
| AI drafts replies, summaries and triage for human support agents in the helpdesk | `support-ai-agent.md` | ✅ |
| Managers ask questions about their data in plain Arabic or English (text to SQL) | `text-to-sql.md` | ✅ |
| Design the tools the AI can call: names, descriptions, strict schemas, ids from lookups, bounded results | `tool-design.md` | ✅ |
| Translate content or chat between Arabic and English with protected numbers, glossary and approval | `translation-ar-en.md` | ✅ |
| Is it OK to send client data to the AI provider: terms, region, retention, tenant opt-out | `vendor-data-privacy.md` | ✅ |
| The customer uploads a photo and AI checks or classifies it (damage, product, screenshot) | `vision-inputs.md` | ✅ |
| Transcribe voice notes or speak answers aloud, with confirmations, consent and retention | `voice-stt-tts.md` | ✅ |
| An AI bot answering customers on WhatsApp | `whatsapp-ai-agent.md` | ✅ |
