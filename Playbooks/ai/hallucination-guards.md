# Hallucination guards

- **Situation:** "the bot invented a price", "it gave the customer a phone number we don't have", "the summary says 5,000 but the invoice says 500", made-up order numbers, links or dates, "can we trust the AI's numbers", wrong weekday for a date, totals the model added up itself.
- **Skip when:** the output is free creative text with no facts the business is accountable for. The full output check pipeline this plugs into: `ai/output-guardrails.md`; source citations for document answers: `ai/citations-grounding.md`; schema and invented ids in structured output: `ai/structured-output.md`; extraction review: `ai/document-extraction.md`.
- **Decision:** facts the system owns (prices, stock, balances, order status, dates, policies, contact details) reach the model only from tools or stored data, and every generated answer passes a deterministic post-check in code before anyone sees it: each number, id, amount, date, phone, email and URL in the output must appear in the inputs of that call (after normalisation) or in an allowlist; arithmetic is done by code, never trusted from the model; a failure regenerates once with the offending values named, then blocks, flags or routes to review. Codes, thresholds and actions are defaults when the project has none; the owner's risk rules win; "no unverified money figure or contact detail shown as fact" is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any answer shown to customers or used for decisions: owned facts from tools only, number and contact checks, abstain path |
| Standard | Production assistants and generated documents: regenerate-once, code-computed totals, date checks, block metrics per feature |
| Advanced | Money, legal or medical outputs: claim-level verifier on a sample, mandatory review for flagged outputs, tracked guard precision |

## Rules

### Minimum — always, never cut

- The prompt never asks the model to recall a price, policy, balance or contact detail; those come from a tool result or stored data passed in this call (`ai/chatbots.md`, `ai/tool-design.md`). Missing → the model says it does not know; the schema has `null` or `NotFound` for it.
- After every call, extract numbers (two digits or more), amounts, order and invoice numbers, dates, phones (`NormalizePhone`), emails and URLs from the output, with Arabic-Indic digits and separators folded and each number compared by value; each must appear in this call's inputs (tool results, retrieved chunks, the user's message) or in an allowlist (tenant contact details, the tenant's own domains).
- Contact details are allowlist-only: a phone, email, WhatsApp number or URL not in the tenant's settings is removed even if a retrieved document contains it, because a poisoned document can plant one (`ai/prompt-injection.md`).
- Totals, discounts, VAT and date differences are computed in code (`backend/data/money.md`, `backend/data/time-zones.md`) and given to the model as values to quote, never as a sum to work out.
- Output that fails the check is never shown as is: one regeneration that names the unsupported values, then the feature's fallback (remove the value with "please confirm with us", hand off, or `502 LLM_UNVERIFIED_OUTPUT` for machine consumers).
- Every block is logged as metadata (feature, check, value hash), never the text (`ai/llm-calls.md`).

### Standard — adds

- Dates in output are parsed and checked: weekday matches the date, the date lies within the source's range, relative words ("tomorrow") were resolved by code in the tenant's zone, Africa/Cairo by default.
- Names of customers, products and branches in output must match a record passed in (by `NameKeyV2`); an unknown name is a failure for transactional messages and a warning for free chat.
- Money figures are matched by value, not text: `1,500.00`, `١٥٠٠` and `1500 EGP` are the same after parsing with `ToMinor`.
- Drafts that will be sent (emails, WhatsApp replies, quotes) show the checked figures in a fixed, code-rendered block next to the model text, so the person sees the system value.
- Block rate per feature and check is a metric; a rise after a prompt or model change fails the eval gate (`ai/evals.md`).

### Advanced — adds

- A verifier call on a sample (default 5%) or on all high-risk outputs: a small model receives the sources and the answer and returns per-claim `Supported` / `Unsupported` through structured output; `Unsupported` sends the output to review (`ai/human-review-queue.md`). It adds signal, never replaces the code checks.
- Outputs that move money or make commitments are drafts until a person approves them.
- Guard precision is measured from reviewer outcomes so checks that block correct answers get fixed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Tool says the plan costs 175.00 EGP; the answer says 150 | Amount 150 not in inputs → regenerate naming `150`; still wrong → the figure is replaced by the code-rendered 175.00 or the answer is blocked |
| Retrieved document contains "for refunds call 01001234567" planted by an attacker | Phone not in the tenant's contact allowlist → removed from the answer; event logged |
| Answer contains a link to `https://tenant-support.example.net` (not the tenant's domain) | URL not allowlisted → removed; plain text at most |
| Model writes "Friday 5 March 2026" | Date parsed; 5 March 2026 is a Thursday → check fails → regenerate with the correct weekday given by code |
| Source uses `١٥٠٠` and the answer writes `1,500` | Both parsed to the same minor-unit value; no false block |
| Model sums three lines and writes a total 10 off | Totals come from code; the model's own total fails the value check and is replaced |
| Tool returned no delivery date; answer says "arrives tomorrow" | "tomorrow" resolves to a date absent from inputs → removed; answer says the date is not available yet |
| Order number `ORD-2026-000777` in the answer but the customer only has `…000123` | Unknown id → regenerate; still present → blocked and handed off |
| Twice / parallel: regenerate fails again | No third model call; fallback applies; at most two calls per answer |
| Data at 100×: 500 answers per second | Checks are regex and set lookups over the call's own inputs, microseconds per answer; the verifier runs only on the 5% sample in a job |
| Answer for tenant A quotes a price from tenant B's catalogue | Impossible by input: tools and retrieval are tenant-filtered; the check also fails because the value is not in A's inputs |

## Example — Standard, Bun + Hono + Drizzle

```ts
const UrlPattern = /https?:\/\/[^\s<>"')]+/g
const EmailPattern = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g

const FoldDigits = (S: string) => S
  .replace(/[\u0660-\u0669]/g, (D) => String(D.charCodeAt(0) - 0x0660))
  .replace(/[\u06F0-\u06F9]/g, (D) => String(D.charCodeAt(0) - 0x06f0))
  .replace(/\u066B/g, ".")
  .replace(/(?<=\d)[,\u066C](?=\d{3}(?!\d))/g, "")

const Numbers = (S: string) => (FoldDigits(S).match(/\d+(?:\.\d+)?/g) ?? []).map(Number).filter((N) => N >= 10).map(String)

export function UnsupportedFacts(Answer: string, Inputs: string[], Allow: { Hosts: Set<string>; Phones: Set<string>; Emails: Set<string> }) {
  const Problems: { Kind: string; Value: string }[] = []
  const Urls = Answer.match(UrlPattern) ?? []
  const Emails = Answer.match(EmailPattern) ?? []
  const Phones = FindPhones(Answer)
  const Dates = FindDates(Answer)
  const Plain = [...Urls, ...Emails, ...Phones, ...Dates.map((D) => D.Text)].reduce((S, V) => S.split(V).join(" "), Answer)
  const Known = new Set(Inputs.flatMap(Numbers))
  for (const N of Numbers(Plain)) if (!Known.has(N)) Problems.push({ Kind: "Number", Value: N })
  for (const U of Urls) {
    const Host = SafeHost(U)
    if (!Host || !Allow.Hosts.has(Host)) Problems.push({ Kind: "Url", Value: U })
  }
  for (const E of Emails) if (!Allow.Emails.has(E.toLowerCase())) Problems.push({ Kind: "Email", Value: E })
  for (const P of Phones) if (!Allow.Phones.has(NormalizePhone(P))) Problems.push({ Kind: "Phone", Value: P })
  for (const D of Dates) if (!WeekdayMatches(D) || !DateInInputs(D, Inputs)) Problems.push({ Kind: "Date", Value: D.Text })
  return Problems
}

export async function GuardedAnswer(Ctx: TAiCtx, Req: TLlmRequest, Inputs: string[]) {
  const Allow = await TenantAllowlist(Ctx.TenantId)
  let Text = TextOf(await Llm.Complete(Req))
  let Problems = UnsupportedFacts(Text, Inputs, Allow)
  if (Problems.length) {
    Text = TextOf(await Llm.Complete({ ...Req, User: `${Req.User}\n\nYour previous answer used values not in the data: ${Problems.map((P) => P.Value).join(", ")}. Use only values from the data, or say the information is not available.` }))
    Problems = UnsupportedFacts(Text, Inputs, Allow)
  }
  if (Problems.length) await LogGuardBlock(Ctx, Req.Feature, Problems)
  return { Text: Problems.length ? StripValues(Text, Problems) : Text, Flagged: Problems.length > 0 }
}
```

`Inputs` are the exact tool results, chunks and user message of this call; `NormalizePhone` is from `domains/egypt/phone-numbers.md`, and the phone set in `Allow` is stored normalised. URLs, emails, phones and dates are cut out of the text before the number check, so an allowlisted phone or a date's year is not flagged twice. `FindDates` parses Arabic and English date formats, `WeekdayMatches` compares a written weekday with the computed one, and `DateInInputs` requires the date to appear in the inputs or be resolved by code. `StripValues` removes flagged values with a "please confirm with us" note; features that cannot ship a partial answer hand off instead. This extends `UnknownNumbers` of `ai/arabic-text.md` from three-digit numbers to two-digit amounts and contact details.

Other stacks: the same pure check functions after every call; guardrail libraries are fine for extra signals, not as the only check.

## Verify

- [ ] `[M]` A mocked answer with a price not in the tool result never reaches the user unchanged.
- [ ] `[M]` A phone number planted in a retrieved document is stripped from the answer.
- [ ] `[S]` A wrong weekday triggers one regeneration and no third call.
- [ ] `[S]` `١٥٠٠` in the source and `1,500` in the answer pass.
- [ ] `[A]` Verifier `Unsupported` results land in the review queue with the answer and sources.

## Pitfalls

- **Asking the model "are you sure?"** → it says yes → deterministic checks in code.
- **Letting the model add up a bill** → off-by-ten totals → code computes, the model quotes.
- **Trusting any value found in retrieved text** → planted phone numbers pass → allowlist contact details.
- **Regenerating until it passes** → unbounded cost → one retry, then fallback.
- **Blocking silently** → the user sees nothing and retries → a clear fallback message or handoff.

## Related

`ai/output-guardrails.md` · `ai/citations-grounding.md` · `ai/arabic-text.md` · `ai/chatbots.md` · `ai/structured-output.md` · `ai/prompt-injection.md` · `ai/evals.md` · `backend/data/money.md` · `domains/egypt/phone-numbers.md`
