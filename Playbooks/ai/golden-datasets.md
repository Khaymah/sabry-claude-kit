# Golden datasets for AI features

- **Situation:** "build the test set for the AI", "which cases do we check before a model upgrade", collecting real examples from production, labelling answers, "the eval score went up but users are unhappy", "someone edited the test cases", Arabic dialect coverage in tests, keeping test data free of customer details.
- **Skip when:** the feature has fewer than 20 meaningful inputs (write them by hand in the eval file). Running evals, judges and CI gates: `ai/evals.md`; this file is about the data itself.
- **Decision:** a golden dataset is a versioned, de-identified set of cases with labels agreed by two reviewers, split into a dev set used while improving prompts and a frozen test set never looked at while tuning, with near-duplicates always in the same split; each case carries tags (feature, segment, source, difficulty) and refers to fixtures for facts that change; tenant data enters only de-identified and with consent, and tenant-specific sets stay tenant-scoped. Field names, quotas and thresholds are defaults when the project has none; the owner's labelling rules win; de-identification, tenant scope and immutability of released versions are absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any eval set: schema per case, tags, de-identified content, dev/test split, CI checks for ids and personal data |
| Standard | Production features: production sampling by stratum, two-reviewer labels with adjudication, fixtures, leakage checks |
| Advanced | Many features or tenants: tenant-scoped sets in the database, quotas per segment, synthetic cases capped and reviewed, drift refresh |

## Rules

### Minimum — always, never cut

- Case schema (Zod, checked in CI): `Id` (hash of the normalised input), `Input`, `Expected` (facts, labels or checks, never one exact sentence), `Tags` (`Feature`, `Segment`, `Source`: `Production` | `Synthetic` | `Adversarial`, `Difficulty`), `Split` (`Dev` | `Test`), `AddedIn` (dataset version).
- No real personal data: phones, emails, national ids, card numbers and names are replaced with invented ones that keep the format (an Egyptian mobile shape, a 14-digit national id that passes the structure check) (`ai/pii-redaction.md`). A CI scan fails on anything that looks real (`NormalizePhone`-valid numbers not on the fake list, emails outside the test domain).
- Facts that change (prices, stock, policy text) come from fixture files referenced by key, never typed into `Expected`.
- The test split is frozen per version: prompts are tuned on `Dev` only; the score that decides a release is `Test`.
- Released versions are immutable: a change is a new version with a changelog line; the baseline score is recorded per dataset version (`ai/evals.md`).
- Coverage tags required for any Arabic-facing feature: Egyptian, Gulf, Levantine, MSA, Franco, mixed Arabic/English, Arabic-Indic digits (`ai/arabic-text.md`), plus out-of-scope, empty and injection cases.

### Standard — adds

- Production sampling by stratum each month (feature, segment, outcome: thumbs-down, handoff, normal), not "the last 100 conversations"; triaged feedback adds cases (`ai/feedback-loops.md`).
- Two reviewers label independently; disagreements are adjudicated by a third; a case with no agreement goes to an `Ambiguous` list, never into `Test`. Agreement rate is reported per version.
- Leakage check: inputs are folded with `NameKeyV2` and hashed; exact hashes and near-duplicates (embedding similarity ≥ 0.95) must sit in one split; CI fails otherwise.
- Minimum per required tag (default 20 cases in `Test`); a missing segment blocks the release of the version.
- Stale cases (the feature changed, the expected behaviour is no longer wanted) are retired in a new version with a reason, never edited in place.

### Advanced — adds

- Tenant-specific sets live in a `GoldenCases` table with `TenantId`, encrypted content and a restricted role; global sets live in the repo and contain no tenant data.
- Synthetic cases (written by people or a model) are tagged, reviewed by a person and capped at 30% of `Test`.
- A quarterly refresh compares production input distribution (language, length, intent) with the dataset and adds cases where they drifted.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same question with and without tashkeel lands in `Dev` and `Test` | Folded hash matches; CI fails with both ids; one is moved |
| A case still contains a real customer's phone after editing | CI scan fails the PR; the number is replaced with an invented one of the same shape |
| Product price used in `Expected` changes next month | `Expected` references the fixture key; only the fixture changes, with the dataset version |
| Two reviewers disagree on 30% of a new batch | Third reviewer adjudicates; unresolved cases go to `Ambiguous`; the labelling guide is fixed before more labelling |
| Someone edits a `Test` case so CI passes | Released files are content-hashed; a changed hash without a new version fails CI; review shows who |
| Tenant offboards | Its tenant-scoped set is deleted with its data (`domains/saas/tenant-offboarding.md`); de-identified global cases kept only if the tenant's agreement allowed it |
| Tenant B's staff opens tenant A's golden case by id | Tenant filter on `GoldenCases` → `404` |
| 95% of production samples are easy greetings | Stratified quotas per tag; easy cases capped; the hard segments reach their minimum |
| Data at 100×: 50,000 cases | Stored as JSONL shards or table rows; a stratified 200-case smoke subset on every push, the full set nightly with a cost budget |
| Twice / parallel: two PRs add the same new case | `Id` is the hash of the normalised input; CI also runs on the merge result, so the second PR fails the uniqueness check once the first is merged; one case kept |
| A data-subject request names a person who appeared in source logs | Cases hold no link back to the source conversation after de-identification; nothing to find; the source log follows its own retention |

## Example — Standard, Bun + Hono + Drizzle

```ts
const GoldenCase = z.object({
  Id: z.string().regex(/^[a-f0-9]{64}$/),
  Input: z.string().min(1).max(8_000),
  Expected: z.object({ Facts: z.array(z.string()).max(20), FixtureKeys: z.array(z.string()).max(20), ShouldRefuse: z.boolean(), Label: z.string().nullable() }).strict(),
  Tags: z.object({ Feature: z.string(), Segment: z.string(), Source: z.enum(["Production", "Synthetic", "Adversarial"]), Difficulty: z.enum(["Easy", "Normal", "Hard"]) }).strict(),
  Split: z.enum(["Dev", "Test"]),
  AddedIn: z.string(),
}).strict()

const InputHash = (S: string) => new Bun.CryptoHasher("sha256").update(NameKeyV2(S)).digest("hex")

export async function CheckDataset(Path: string, RequiredSegments: string[], MinPerSegment = 20) {
  const Cases = (await Bun.file(Path).text()).split("\n").filter(Boolean).map((L) => GoldenCase.parse(JSON.parse(L)))
  const Errors: string[] = []
  const SplitByHash = new Map<string, string>()
  for (const C of Cases) {
    const H = InputHash(C.Input)
    if (H !== C.Id) Errors.push(`${C.Id}: Id is not the hash of the normalised input`)
    const Seen = SplitByHash.get(H)
    if (Seen && Seen !== C.Split) Errors.push(`${C.Id}: same input in Dev and Test`)
    if (Seen === C.Split) Errors.push(`${C.Id}: duplicate case`)
    SplitByHash.set(H, C.Split)
    if (LooksLikeRealPersonalData(C.Input) || C.Expected.Facts.some(LooksLikeRealPersonalData)) Errors.push(`${C.Id}: personal data`)
  }
  for (const Segment of RequiredSegments) {
    const N = Cases.filter((C) => C.Split === "Test" && C.Tags.Segment === Segment).length
    if (N < MinPerSegment) Errors.push(`Segment ${Segment}: ${N} test cases, need ${MinPerSegment}`)
  }
  if (Errors.length) { console.error(Errors.join("\n")); process.exit(1) }
}
```

`LooksLikeRealPersonalData` flags phones that pass `NormalizePhone` but are not in the fake-number list, emails outside the test domain, and 14-digit ids that pass the national-id structure check but are not on the fake list. The near-duplicate check by embeddings runs in a nightly job, not in every CI run. Labels and adjudication live in the labelling tool; only agreed cases are exported to the file.

Other stacks: the same JSONL and checks from any test runner; a labelling tool (Label Studio, Argilla) can hold the review step.

## Verify

- [ ] `[M]` CI fails on a case containing a real-looking phone or email.
- [ ] `[M]` CI fails when the same normalised input appears in `Dev` and `Test`.
- [ ] `[M]` Every Arabic-facing feature's `Test` split has the required segment tags.
- [ ] `[S]` Reviewer agreement rate is recorded for the latest dataset version.
- [ ] `[A]` Tenant-scoped cases are unreadable from another tenant (`404`).

## Pitfalls

- **Tuning prompts on the test cases** → inflated scores, real users unhappy → frozen `Test`, tune on `Dev`.
- **Copying production chats as they are** → customer data in the repo → de-identify, then scan.
- **Exact expected sentences** → correct answers fail → facts and checks.
- **"The last 100 conversations"** → only easy cases → stratified sampling.

## Related

`ai/evals.md` · `ai/feedback-loops.md` · `ai/pii-redaction.md` · `ai/arabic-text.md` · `domains/egypt/arabic-text-search.md` · `domains/egypt/phone-numbers.md` · `quality/testability/test-data.md` · `domains/saas/tenant-offboarding.md`
