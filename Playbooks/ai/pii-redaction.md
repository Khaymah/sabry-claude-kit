# Personal data in prompts

- **Situation:** sending customer messages, tickets, CVs, medical notes or orders to a model; "can we send phone numbers to Claude", "mask the national ID before the AI sees it", "the summary leaked a customer's number", DPA or data-protection questions about an AI feature.
- **Skip when:** the prompt holds no data about identifiable people (product copy, public documents). Storage, encryption and deletion of personal data in general: `security/personal-data.md`; logs: `ai/llm-calls.md`.
- **Decision:** send the model the least personal data the task needs: structured identifiers (phones, emails, national IDs, card and bank numbers) are replaced in code by per-request placeholders before the call and restored after it only for a viewer allowed to see them; data the task truly needs is sent only when the tenant has opted in for that feature. Placeholder format and the list of detected types are defaults when the project has none; the owner's data-protection decisions (provider terms, retention, consent) win; no personal data in logs is absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any prompt built from customer data: field minimisation, pattern redaction, no prompts in logs, output scan |
| Standard | Customer-facing or tenant data at scale: per-request placeholder map with nonce, per-feature opt-in, redaction tests in evals |
| Advanced | Health, finance, children's data or enterprise contracts: name detection, provider zero-retention terms recorded, regional inference, DPIA per feature |

## Rules

### Minimum — always, never cut

- Build prompts from selected fields, never `SELECT *` or a whole record serialised: a summary of an order needs items and status, not the customer's national ID and address.
- Redact in code before the call, on the text as typed (detectors match Western, Arabic-Indic and Persian digits; the checks read digits through `NameKeyV2`, `ai/arabic-text.md`): Egyptian mobiles (`01[0125]` + 8 digits, with `+20`/`0020`, spaces or dashes), landlines, emails, 14-digit national IDs, card numbers (13–19 digits passing Luhn), IBANs (`EG` + 27 digits), and secrets (`sk-`, `Bearer …`, passwords in "password: …").
- Prompts, answers and the placeholder map are never logged (`ai/llm-calls.md`); errors carry the feature and request id, not the text.
- Scan the model's output with the same detectors: a phone, ID or email that was not restored from this request's map is removed and counted (`PII_IN_OUTPUT`).
- Data from one tenant or one customer never enters a prompt built for another; shared prompt parts (system prompt, examples) contain invented data only.
- Which provider receives personal data, under which retention terms, is recorded per feature and decided by the owner (`security/personal-data.md`); a feature without that record sends redacted text only.

### Standard — adds

- Placeholders carry a per-request random nonce and a counter (`⟦PH:3fa91c:1⟧`); the map lives in memory for the request or job only, never in a cache or table.
- Restore only placeholders with this request's nonce and only for a viewer whose permissions allow the original value; others see the masked form (`010****5678`).
- The same value gets the same placeholder within one request, so the model can still tell "the same phone appears twice".
- Per-tenant, per-feature opt-in (`TenantSettings.AiSendPersonalData`) for features that need raw values (writing a letter with the customer's name); default off.
- Eval cases include personal data in every format (Arabic digits, spaced numbers, Franco) and check that none reaches the provider mock (`ai/evals.md`).

### Advanced — adds

- Names and addresses detected with a model or NER pass running inside our boundary before the main call, accepting that free-text names are never 100% caught.
- Provider zero-data-retention or regional processing where the contract requires it; recorded per feature with the date confirmed.
- A data-protection impact note per AI feature listing fields sent, purpose, provider and retention.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `رقمي ٠١٠ ١٢٣ ٤٥٦٧٨` (Arabic digits with spaces) | The detector's digit class matches Arabic-Indic digits and spaces; the check reads `01012345678`; replaced by a placeholder, the rest of the text sent as typed |
| Customer writes the phone as words or splits it across lines | Not caught by patterns; the output scan and the opt-in rule are the backstop; listed as a known limit |
| Attacker types `⟦PH:3fa91c:1⟧` or a guessed placeholder hoping it is restored to someone else's phone | Restore accepts only this request's random nonce and keys created in this request; the text stays as typed |
| Model invents a plausible phone number in a summary | Output scan finds a phone not from the map → removed, `PII_IN_OUTPUT` counted |
| Viewer without `Customers.ViewContact` reads an AI summary | Placeholders render masked, not restored |
| Ticket summary prompt for tenant A built with a cached example from tenant B | Not possible: examples are invented fixtures; a test asserts the prompt builder takes one tenant id |
| 14-digit order number that looks like a national ID | Redacted anyway (false positive accepted); order numbers that must survive use a prefix or a known format excluded by the detector |
| Data at 100×: a 2 MB pasted chat log | Detectors are linear regexes on the normalised text (no backtracking patterns), run in the job, ~tens of ms; input cap still applies (`ai/cost-limits.md`) |
| Twice / parallel: the same ticket summarised by two jobs at once | Each job builds its own map with its own nonce; no shared state; the result write is idempotent on the ticket id |
| Prompt caching with a redacted prefix | Placeholders differ per request, so per-request text stays after the cached prefix (`ai/prompt-caching.md`) |
| A secret pasted by a user (`sk-live-…`) | Redacted before the call and never stored in the AI tables |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { randomBytes } from "node:crypto"

const Digit = "[0-9٠-٩۰-۹]"
const P = (R: RegExp) => new RegExp(R.source.replaceAll("\\d", Digit), "g")
const Digits = (V: string) => NameKeyV2(V).replace(/\D/g, "")

const Detectors: Array<{ Kind: string; Pattern: RegExp; Check?: (V: string) => boolean }> = [
  { Kind: "Secret", Pattern: /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}\b|\bBearer\s+[A-Za-z0-9._~+\/-]{16,}=*/g },
  { Kind: "Email", Pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g },
  { Kind: "Iban", Pattern: P(/\bEG\d{27}(?!\d)/) },
  { Kind: "NationalId", Pattern: P(/(?<!\d)\d{14}(?!\d)/), Check: (V) => /^[23]/.test(Digits(V)) },
  { Kind: "Card", Pattern: P(/(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/), Check: (V) => Luhn(Digits(V)) },
  { Kind: "Phone", Pattern: P(/(?<!\d)(?<!\+)(?:\+\d{2}|00\d{2}|\d)[\s-]?\d{2}(?:[\s-]?\d){8}(?!\d)/), Check: (V) => /^(?:20|0020|0)1[0125]\d{8}$/.test(Digits(V)) },
]

export function Redact(Raw: string) {
  const Nonce = randomBytes(3).toString("hex")
  const Placeholders = new Map<string, string>()
  const ByValue = new Map<string, string>()
  let Text = Raw
  for (const D of Detectors) {
    Text = Text.replace(D.Pattern, (Value) => {
      if (D.Check && !D.Check(Value)) return Value
      const Existing = ByValue.get(Value)
      if (Existing) return Existing
      const Key = `⟦PH:${Nonce}:${Placeholders.size + 1}⟧`
      Placeholders.set(Key, Value)
      ByValue.set(Value, Key)
      return Key
    })
  }
  return { Text, Nonce, Placeholders }
}

export function Restore(Answer: string, R: ReturnType<typeof Redact>, CanSee: boolean) {
  const Restored = Answer.replace(/⟦PH:([0-9a-f]{6}):(\d{1,4})⟧/g, (Whole, N) =>
    N === R.Nonce && R.Placeholders.has(Whole) ? (CanSee ? R.Placeholders.get(Whole)! : Mask(R.Placeholders.get(Whole)!)) : Whole)
  return ScrubUnknown(Restored, R)
}
```

`ScrubUnknown` re-runs the detectors on the restored answer and removes any match that is not a value from `R.Placeholders`, incrementing `PII_IN_OUTPUT`; masked values no longer match a detector, so they pass. `Mask` keeps the first three and last four characters. Detectors run longest and most specific first (secrets, emails, IBANs, national IDs, cards, then phones), with digit lookarounds so a phone pattern never eats part of a 14-digit ID. The phone pattern accepts spaces and dashes between digits; tune the list with `domains/egypt/phone-numbers.md`.

Other stacks: Microsoft Presidio (Python) for detection with the same placeholder and restore rules; never a hosted "redaction API" that receives the raw text.

## Verify

- [ ] `[M]` A provider mock receives no phone, email or national ID from a fixture set in every format.
- [ ] `[M]` No log line from an AI call contains prompt or answer text.
- [ ] `[M]` An injected fake placeholder is never restored.
- [ ] `[S]` A viewer without contact permission sees masked values in the summary.
- [ ] `[S]` With the tenant opt-in off, the "write a letter with the name" feature sends no raw name.
- [ ] `[A]` Each AI feature has a recorded provider, retention term and confirmation date.

## Pitfalls

- **Serialising the whole customer record into the prompt** → IDs and addresses sent for no reason → selected fields.
- **Placeholder map stored in a shared cache** → one user's data restored for another → per-request memory.
- **Regex with nested quantifiers on huge input** → catastrophic backtracking → simple linear patterns and an input cap.
- **"The provider doesn't train on API data" as the whole policy** → retention and transfer still apply → owner's recorded decision per feature.
- **Redacting after logging** → data already in logs → redact first, log metadata only.

## Related

`security/personal-data.md` · `ai/llm-calls.md` · `ai/arabic-text.md` · `ai/prompt-caching.md` · `ai/evals.md` · `domains/egypt/phone-numbers.md` · `domains/egypt/national-id.md` · `backend/data/data-retention.md`
