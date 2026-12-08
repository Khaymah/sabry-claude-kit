# Arabic text in AI features

- **Situation:** the model must read or answer in Arabic, Egyptian or Gulf dialect, Franco-Arabic ("3ayez a3raf"), mixed Arabic and English in one message, "the bot answered in English", "it changed the customer's name", Arabic numbers in extracted fields.
- **Skip when:** the feature is English-only by contract. Matching and uniqueness keys: `domains/egypt/arabic-text-search.md` and `backend/data/search.md`; chatbot dialect tone: `ai/chatbots.md`; display, `dir` and formatting: `frontend/rtl-i18n.md`.
- **Decision:** send the model the user's original text, cleaned only of invisible control characters; detect the reply language and script in code, not by asking the model; normalise only for matching, keys and tool lookups, with the project's one normalisation function; check every answer's language and every extracted name, number and id against the source before use. Language codes, error codes and the reply-language rule are defaults when the project has none; the owner's and tenant's settings win.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any AI feature with Arabic users: control-character cleaning, length in code points, digits normalised for lookups, reply-language rule |
| Standard | Customer-facing answers or extraction: answer-language check, entity preservation check, dialect and Franco cases in evals |
| Advanced | Several Arab markets or channels: per-tenant language policy, dialect-specific prompts, per-segment quality reports |

## Rules

### Minimum — always, never cut

- At the edge, strip bidi control and invisible characters (`U+200B–U+200F`, `U+061C`, `U+202A–U+202E`, `U+2066–U+2069`, `U+FEFF`; tatweel is removed only in the matching key, not here) and reject input over the length cap in code points (default 4,000) with `400 VALIDATION_FAILED` (`Code: "too_big"`, `Max` in code points); never count bytes. `413` is only the raw body over the route's `bodyLimit`.
- Keep the original text for storage, display and the prompt. Normalised text comes from the project's one normalisation function (the current `NameKeyV2` of `domains/egypt/arabic-text-search.md`, with its SQL twin) and is used for search, dedupe keys, cache keys and tool lookups only; no feature writes its own fold; never write the normalised form back over what the user typed.
- Digits: Arabic-Indic (`٠-٩`) and Persian (`۰-۹`) digits are mapped to `0-9` by that same `NameKeyV2` before any id, phone, amount or order-number lookup; the answer shows digits in the tenant's display setting.
- The reply language is decided in code before the call (`DetectScript`: share of Arabic letters vs Latin letters; Franco = Latin letters with Arabizi digits `2 3 5 7 8 9` inside words) and passed in the system prompt as one instruction; the model does not choose it.
- Budgets and `max_tokens` use measured tokens: Arabic costs more tokens than the same English text (`ai/cost-limits.md`).
- Personal names, product names, order numbers and amounts are copied, never translated or transliterated by the model; the prompt says so and the check below enforces it.

### Standard — adds

- Answer-language check: if the reply's script does not match the decided language (Arabic answer under 60% Arabic letters, ignoring code, URLs and numbers), regenerate once with a stricter instruction; still wrong → return it flagged `LanguageMismatch` and count it.
- Entity check: every order number, phone, amount and id in an answer or extraction must appear in the source text or a tool result (after digit normalisation); an unknown one blocks the answer or sends the extraction to review.
- Default reply rule when the tenant has none: Arabic script answers in the same register (Egyptian stays Egyptian, MSA stays MSA); Franco input mirrors the customer (`ai/chatbots.md`) unless the tenant setting forces Arabic script.
- The eval set has tagged cases for Egyptian, Gulf, Levantine, MSA, Franco, mixed Arabic/English, Arabic-Indic digits, and names with hamza and ta marbuta variants (`ai/evals.md`).
- UI renders each message with `dir="auto"` (or the detected direction) so a reply that starts with an English word or a number does not flip the paragraph.

### Advanced — adds

- Per-tenant language policy (`ReplyLanguage`: `Mirror` | `ArabicScript` | `MSA` | `English`) stored in `TenantSettings` and versioned with the prompt.
- Quality reported per dialect segment; a model or prompt change that drops one segment is blocked even when the total rises.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `عايز ارجع الاوردر ١٢٣٤ refund` | Intent understood; order looked up as `1234` with the tenant filter; reply in Egyptian Arabic; the number shown exactly |
| Franco `ana 3ayez a3raf el se3r` | Detected as Franco; reply mirrors Franco (or Arabic script if the tenant forces it); retrieval embeds the original Franco text, no code transliterates it to Arabic; keyword misses are tracked in the Franco eval cases |
| Attacker pastes `U+202E` to make `exe.pdf` look like `fdp.exe`, or zero-width spaces to slip a banned word past a filter | Control characters stripped at the edge before storage, matching and moderation; the stored text shows the real order of characters |
| Name `فاطمة` in the source, model writes `فاطمه` or `Fatma` | Entity check fails; extraction goes to review or the answer is regenerated with the exact name |
| Model answers an Arabic question in English | Language check fails, one regeneration; second failure returned flagged and counted |
| 4,001 code points of Arabic (≈ 8,000 bytes) | `400 VALIDATION_FAILED` (`too_big`, `Max: 4000`); the limit is in code points, so Arabic is not cut at half the English length |
| Mixed line `السعر 150 EGP للقطعة` shown in the UI | Rendered with `dir="auto"`; number and currency stay in reading order |
| Customer looks up an order number from another tenant | The lookup runs with the session tenant; "not found", same text as a missing number |
| Data at 100×: 2M stored messages need a normalised key after a function change | Backfill in batches of 10,000 by primary key in a job, into a new plain key column filled by the new version's SQL function; no generated column or table rewrite under lock (`domains/egypt/arabic-text-search.md`) |
| Twice / parallel: the same message is detected twice (retry, two workers) | `DetectScript` is a pure function of the text, so both give the same language; no model call decides it |
| Persian keyboard `ي`/`ك` variants (`ی`, `ک`) in a name lookup | Folded by the normalisation function for matching; original kept for display |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ControlChars = /[\u200B-\u200F\u061C\u202A-\u202E\u2066-\u2069\uFEFF]/g
const ArabicLetter = /[ء-يٱ-ۓ]/g
const LatinLetter = /[A-Za-z]/g
const FrancoWord = /\b[a-z]*[2356789][a-z]+\b/i

export type TReplyLanguage = "ArabicScript" | "Franco" | "English"

export function CleanInput(Raw: string, MaxCodePoints = 4_000) {
  const Clean = Raw.replace(ControlChars, "").normalize("NFC").trim()
  if ([...Clean].length > MaxCodePoints) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Text", Code: "too_big", Params: { Max: MaxCodePoints } }])
  return Clean
}

export function DetectScript(Text: string): TReplyLanguage {
  const Arabic = Text.match(ArabicLetter)?.length ?? 0
  const Latin = Text.match(LatinLetter)?.length ?? 0
  if (Arabic >= Latin) return "ArabicScript"
  return FrancoWord.test(Text) ? "Franco" : "English"
}

export function AnswerMatchesLanguage(Answer: string, Expected: TReplyLanguage) {
  const Prose = Answer.replace(/```[\s\S]*?```/g, "").replace(/https?:\/\/\S+/g, "")
  const Arabic = Prose.match(ArabicLetter)?.length ?? 0
  const Latin = Prose.match(LatinLetter)?.length ?? 0
  const Share = Arabic / Math.max(1, Arabic + Latin)
  return Expected === "ArabicScript" ? Share >= 0.6 : Share <= 0.4
}

export function UnknownNumbers(Answer: string, Sources: string[]) {
  const Known = new Set(Sources.flatMap((S) => NameKeyV2(S).match(/\d{3,}/g) ?? []))
  return (NameKeyV2(Answer).match(/\d{3,}/g) ?? []).filter((N) => !Known.has(N))
}
```

`UnknownNumbers` returning anything blocks the answer (Standard). The 60% threshold and the Franco regex are defaults to tune on the eval set; numbers shorter than three digits (quantities, "2 days", and percentages such as 12 vs 11.6) are not checked, so an answer stating figures as facts (reports, prices, percentages) uses the every-number check of `ai/report-narratives.md` instead.

Other stacks: the same pure functions; keep one shared test list of Arabic strings across the TS and SQL versions.

## Verify

- [ ] `[M]` Input with `U+202E` and zero-width spaces is stored without them.
- [ ] `[M]` `"١٢٣٤"` finds order `1234` for the same tenant and nothing for another tenant.
- [ ] `[M]` 4,000 Arabic code points pass; 4,001 return 400 `VALIDATION_FAILED`.
- [ ] `[S]` An English answer to an Arabic question triggers one regeneration.
- [ ] `[S]` An answer containing an order number absent from the sources is blocked.
- [ ] `[A]` The per-dialect eval report exists for the last model change.

## Pitfalls

- **Normalising the prompt text** → the model answers with `فاطمه` for `فاطمة` → normalise only for matching.
- **Asking the model "reply in the user's language"** → drifts to English on mixed input → decide in code.
- **Length limits in bytes or UTF-16 units** → Arabic users get half the limit → code points.
- **Letting the model transliterate names** → wrong names on invoices → copy, then check.
- **Bidi control characters kept** → spoofed text in admin views → strip at the edge.

## Related

`domains/egypt/arabic-text-search.md` · `backend/data/search.md` · `ai/chatbots.md` · `ai/rag.md` · `ai/evals.md` · `ai/cost-limits.md` · `frontend/rtl-i18n.md` · `ai/moderation.md`
