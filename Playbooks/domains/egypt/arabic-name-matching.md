# Arabic person-name matching

- **Situation:** "عبد الرحمن" vs "عبدالرحمن", a customer typed "محمد احمد" once and "محمد أحمد علي حسن" later, matching a bank transfer's sender name to a customer, the name on a national ID vs the name typed at sign-up, payee name checks before a payout, a screening list hit on a common name, Latin spellings (Mohamed, Mohammed, Muhammad), "الاسم مش مطابق".
- **Skip when:** exact uniqueness of a name or a search box: `domains/egypt/arabic-text-search.md` (the fold and the unique key) and `backend/data/search.md`. Merging records once a match is accepted: `domains/crm/contacts-dedup.md`, `backend/data/record-merge-dedup.md`.
- **Decision:** person names are compared as ordered token lists built from `NameKeyV2` (never a second fold), with compound prefixes joined (`عبد`, `ابو`, `ام`, `ابن`/`بن` handling) and punctuation dropped; the result is a graded match (`Exact`, `Prefix`, `Partial`, `None`) with a score, and a name match only ever suggests or adds evidence: it never merges, approves a payout or clears a screening hit alone. Grades, thresholds and the joiner list are defaults when the project has none; the owner's or compliance officer's rules win.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Duplicate suggestions on customer names |
| Standard | Matching names across sources (ID vs typed, transfer sender vs customer, payee before payout) with a reviewer |
| Advanced | Screening lists, Latin–Arabic transliteration matching, tuned thresholds measured on labelled pairs |

## Rules

### Minimum — always, never cut

- Tokens come from `NameKeyV2` (`domains/egypt/arabic-text-search.md`) of the stored display name; this file adds only tokenising on top of it. Never write a second normalisation for names.
- Join compound prefixes with the next word: `عبد الله` and `عبدالله` are one token `عبدالله`; same for `ابو`, `بو`, `ام`. `بن`, `بنت`, `ابن` between two names are dropped (Gulf "محمد بن سلمان" = "محمد سلمان"); at the start of a name they join (a family name such as "بن علي").
- Arabic names are ordered: given name, father, grandfather, family. Compare in order: a short name that is a prefix of a long one (`محمد احمد` vs `محمد احمد علي حسن`) is `Prefix`, not a mismatch. A single shared given name is `None`: thousands of customers are called محمد.
- A match is evidence for a person or a reviewer: never auto-merge, never auto-approve a payout, never auto-clear a screening hit on a name match.
- Inputs are capped at 200 characters before tokenising (`400 VALIDATION_FAILED`); a name with no tokens after folding is `400 VALIDATION_FAILED` with `Code: "name_empty"`.
- Candidate lookups filter by `TenantId` first and return at most 20 candidates; another tenant's record is never a candidate.

### Standard — adds

- Store `NameTokens text[]` (or a joined `NameTokenKey`) written by the same write path as `NameKey`, plus a trigram index on the joined key for candidate search (`pg_trgm`, `backend/data/full-text-search-postgres.md`); candidates come from SQL, grading happens in memory on at most 20 rows.
- Grades: `Exact` (same tokens, same order), `Prefix` (the shorter list, at least 2 tokens, is the start of the longer), `Partial` (at least 2 shared tokens in any order, score = shared ÷ longer length), `None`. Suggestions show the grade and both names side by side.
- Transfer sender vs customer (`domains/accounting/bank-reconciliation.md`): bank statements often carry the name in Latin capitals or truncated to a fixed width; a truncated last token that is a prefix of the customer's token counts as shared only when the source is marked truncating.
- Payee name checks before a payout (`domains/fintech/payouts.md`): `Exact` or `Prefix` passes the name check; anything else goes to review. The name check never replaces the account or wallet verification.
- When the definitive name comes from an ID (KYC), the ID name is stored as its own field; the typed name is not overwritten, and a non-`Exact` result is shown to the reviewer.

### Advanced — adds

- Latin to Arabic: names in Latin are compared through a reviewed variant table (`NameVariants (Latin, ArabicKey)`: Mohamed, Mohammed, Muhammad → `محمد`), never a generic transliteration library's guess. Unknown Latin tokens fall to `None`.
- Screening lists (`domains/fintech/kyc-onboarding.md`): the threshold and grades that create a hit are set and signed off by compliance; a common-name hit is resolved with date of birth and national id, never by name alone.
- Thresholds are tuned on a labelled set of real pairs (true and false matches) and re-measured when the joiner list or table changes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| `عبد الرحمن محمد` vs `عبدالرحمن محمد` | Tokens `[عبدالرحمن, محمد]` both: `Exact` |
| `محمد أحمد` vs `محمد احمد علي حسن` | `Prefix`, score 0.5; suggested, not merged |
| `محمد أحمد علي` vs `أحمد محمد علي` | `Partial` (3 shared, wrong order): review only |
| `محمد` vs `محمد علي` | `None`: one shared given name proves nothing |
| `محمد بن سلمان آل سعود` vs `محمد سلمان ال سعود` | `بن` dropped, `آل` folds to `ال`: `Exact` |
| `مُحَمَّد` with diacritics, `فاطمة` vs `فاطمه` | `NameKeyV2` removes marks and folds `ة`: equal tokens |
| Name of only tatweel or punctuation | No tokens → `400 VALIDATION_FAILED`, `Code: "name_empty"` |
| Bank statement sender `MOHAMED AHMED ALI` for customer `محمد احمد علي` | Without a variant table → `None`; with it → `Exact` via the table; never a guessed transliteration |
| A payout whose payee name grades `Partial` | Held for review; the payout is not sent until a person approves |
| A crafted name with 10,000 spaces or 1 MB of text | `400` on the 200-character cap before tokenising; no regex runs on the oversized input |
| Data at 100×: 5 million customers, a suggestion request on every save | Trigram candidate query with `TenantId` and `LIMIT 20` on the indexed key; grading in memory under 1 ms; no full scan |
| Twice / parallel: two saves of near-identical names at once | Both may save (names are not unique); each gets the suggestion; merging is a later explicit action |

## Example — Standard, Bun

```ts
import { NameKeyV2 } from "@app/contracts/NameKey"

const Joiners = new Set(["عبد", "ابو", "بو", "ابن", "بن", "بنت", "ام"])
const Particles = new Set(["بن", "بنت", "ابن"])

export function NameTokens(Name: string) {
  if (Name.length > 200) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Name", Code: "too_big", Params: { Max: 200 } }])
  const Words = NameKeyV2(Name).replace(/[^\p{L}\p{N} ]/gu, " ").split(" ").filter(Boolean)
  const Tokens: string[] = []
  for (let I = 0; I < Words.length; I++) {
    const W = Words[I]
    if (Particles.has(W) && Tokens.length > 0) continue
    if (Joiners.has(W) && I + 1 < Words.length) { Tokens.push(W + Words[++I]); continue }
    Tokens.push(W)
  }
  return Tokens
}

export function NameMatch(A: string[], B: string[]) {
  if (A.length === 0 || B.length === 0) return { Score: 0, Kind: "None" as const }
  const [Short, Long] = A.length <= B.length ? [A, B] : [B, A]
  const Prefix = Short.every((T, I) => Long[I] === T)
  const Shared = Short.filter((T) => Long.includes(T)).length
  if (Prefix && Short.length === Long.length) return { Score: 1, Kind: "Exact" as const }
  if (Prefix && Short.length >= 2) return { Score: Short.length / Long.length, Kind: "Prefix" as const }
  return { Score: Shared / Long.length, Kind: Shared >= 2 ? ("Partial" as const) : ("None" as const) }
}
```

Checked under Bun 1.4 with the `NameKeyV2` of `arabic-text-search.md`: every row of the table above except the Latin and bank rows gives the stated grade. The caller turns an empty token list into `400 VALIDATION_FAILED` with `Details: [{ Field: "Name", Code: "name_empty" }]`.

## Verify

- [ ] `[M]` No module other than the shared `NameKeyV2` folds Arabic letters for names.
- [ ] `[M]` No code path merges records or releases a payout on a name grade alone.
- [ ] `[S]` Candidate search uses the trigram index with `TenantId` (`EXPLAIN` shows an index scan) and returns at most 20 rows.
- [ ] `[A]` Precision and recall on the labelled pairs are recorded before a threshold change ships.

## Pitfalls

- **Edit-distance on the whole string** → `محمد احمد` "matches" `محمود احمد` (two letters apart), a different person → whole-token comparison in order, with grades.
- **Removing `عبد` as noise** → every `عبد…` name collides → join it.
- **Auto-merge on a high score** → two cousins' orders combined → suggest only.

## Related

`domains/egypt/arabic-text-search.md` · `domains/crm/contacts-dedup.md` · `backend/data/record-merge-dedup.md` · `domains/fintech/kyc-onboarding.md` · `domains/fintech/payouts.md` · `domains/accounting/bank-reconciliation.md`
