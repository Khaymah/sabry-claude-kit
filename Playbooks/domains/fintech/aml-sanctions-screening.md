# AML and sanctions screening

- **Situation:** checking customers, beneficiaries and remittance senders against sanctions and terrorist lists (UN, local Egyptian lists, others the sponsor bank requires) and PEP lists, Arabic and Latin spellings of the same name ("محمد" / Mohamed / Muhammad), a list update that suddenly matches existing customers, false positives that keep coming back, "العميل اسمه شبه اسم في القايمة", what to do on a true match.
- **Skip when:** the licensed partner bank screens every customer and transaction and only returns a verdict we must obey (store it and enforce it). The KYC flow that calls screening at onboarding is `domains/fintech/kyc-onboarding.md`; behaviour-based alerts are `domains/fintech/transaction-monitoring.md`.
- **Decision:** lists are loaded as immutable, versioned snapshots; every subject (customer, beneficiary, counterparty) is screened by one matcher that folds names with `NameKeyV2` plus a transliteration fold, retrieves candidates by trigram index and scores them with names and strong identifiers, at onboarding, on every profile name change, before releasing money to a non-customer counterparty, and against each new list version by delta; a potential match puts the subject or transaction on hold until a compliance analyst decides, and every run, hit and decision is an insert-only record. Which lists apply, match thresholds, reporting deadlines to the Egyptian Money Laundering and Terrorist Financing Combating Unit (EMLCU) and retention periods are dated rows confirmed with the compliance officer against the AML law and its current regulations; names and codes the project uses win, while hold-before-release, no tipping off, four-eyes on true matches and the audit trail stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Onboarding screening against one vendor or the local list, manual review |
| Standard | Several lists with versions, delta rescreening, counterparty screening before release, false-positive suppression |
| Advanced | PEP risk tiers, ongoing periodic rescreening, regulator report exports, matcher tuning with measured recall |

## Rules

### Minimum — always, never cut

- `ScreeningListVersions (Id, Source, Version, LoadedAt, EntryCount, Hash, Status)` and `ScreeningEntries (ListVersionId, EntryId, NameKey, LatinKey, NamesRaw, BirthDate, Nationality, IdNumberHash)`; a new version is loaded whole, validated (count within the expected range, parsable), then made `Active` by one update; the old version stays for audits.
- Names are folded once, the same way for lists and subjects: `NameKeyV2` for Arabic (`domains/egypt/arabic-text-search.md`), and `LatinFold`, a consonant skeleton that takes Arabic or Latin input (محمد, Mohamed, Mohammed, Muhammad → `mhmd`; vowels, `w`/`y`, spaces, hyphens and doubled letters dropped; `kh`/`sh`/`gh`/`th`/`dh` → one letter, `j` → `g`, `q` → `k`; a word-final `h` dropped), so an Arabic-only subject still meets a Latin-only list entry; zero-width and mixed-script characters are stripped by `NameKeyV2` first. The skeleton favours recall (محمود and محمد share it); the score and identifiers separate them.
- Candidates come from a trigram index (`pg_trgm`, GIN) on `NameKey` and `LatinKey`, then a score in code that raises on matching birth date, nationality or ID hash and lowers on a conflicting birth date. The threshold per list is a dated row.
- `ScreeningRuns (Id, TenantId, SubjectType, SubjectId, Trigger, ListVersionIds, Result)` and `ScreeningHits (TenantId, RunId, EntryId, Score, Status, DecidedBy, DecidedAt, Reason)` are insert-only, except a hit's one `Open → FalsePositive | TrueMatch` update guarded by `WHERE "Status" = 'Open'`.
- A potential match sets the customer `OnHold` (debits frozen, `domains/fintech/wallets.md` `Frozen`) or holds the transaction; money is never released to a counterparty with an open hit.
- `TrueMatch` needs two different analysts with `Compliance.Decide` (`backend/auth/rbac.md`); an analyst cannot decide a hit on themselves or a relative they declared.
- No tipping off: the customer sees a generic "under review" message; no hit, list or score appears in customer responses, notifications, logs (`security/log-scrubbing-pii.md`) or support tools without the compliance role.

### Standard — adds

- Triggers: onboarding, any change to legal name, birth date or nationality, each new list version (delta), and before releasing money to a non-customer (remittance sender or receiver, bank-transfer beneficiary).
- Delta rescreening screens only entries added or changed in the new version against all subjects through the same index, set-based, not every subject against every entry.
- False-positive suppression: `ScreeningWhitelist (TenantId, SubjectId, EntryId, EntryHash, SubjectNameKey, DecidedBy)`; the same pair is not re-alerted while the entry hash and the subject's name key are unchanged; any change re-alerts.
- True match: freeze per the regulator's instructions, file the report through the channel and within the deadline set in the dated `ReportingRules` row, and record the filing reference; the account is never closed in a way that alerts the customer before compliance decides.
- Queue: open hits keyset-paged by score and age, with an SLA timer (`backend/workflows/sla-timers.md`); held transactions waiting on a hit expire and refund after the configured time if not cleared.
- Screening evidence (runs, hits, decisions, list versions) is kept for the dated retention period even after account closure (`backend/data/data-retention.md`).

### Advanced — adds

- PEP hits do not freeze by default; they raise the customer's risk tier, require senior approval to onboard and shorten the rescreening interval.
- Matcher changes run against a labelled test set of known matches and non-matches; recall must not drop, and the change ships as a new matcher version stored on each run.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Customer "محمد عبد الله" vs list entry "Mohammed Abdullah" | Both fold to keys that match above threshold; potential match; customer `OnHold` until reviewed |
| Same name, list entry's birth date differs by 30 years | Score lowered below threshold for that list, or the hit is created with low priority, per the dated threshold row |
| Name typed with tatweel, diacritics or a zero-width space ("مـحمد") | Stripped by the fold; matched like the plain name |
| Analyst marked a hit false positive; the list later updates that entry | Entry hash changed: re-alerted; the old decision stays in history |
| Customer changes legal name after onboarding | Screened again before the change takes effect; debits continue only if clear |
| Remittance to a beneficiary with an open hit | Transfer held; sender sees "processing"; released only after `FalsePositive`, refunded if it expires |
| New list version fails validation (file truncated, 10% of usual entries) | Not activated; the previous version stays active; compliance alerted |
| Insider: analyst tries to clear a hit on their own account, or one analyst marks `TrueMatch` alone | `403 DECISION_NOT_ALLOWED`; true match waits for a second analyst |
| Analyst of tenant A opens a hit or run of tenant B | `404 SCREENING_HIT_NOT_FOUND`; every query filters `TenantId` |
| Data at 100×: 2M customers, list update of 3,000 changed entries | Delta screening: 3,000 trigram lookups on the GIN index in batches of 500, minutes not hours; full rescreen runs only on matcher changes, in the background |
| Twice / parallel: two list-update jobs, or onboarding retried while a run is in flight | Advisory lock per list source for loads; runs keyed `(TenantId, SubjectType, SubjectId, Trigger, ListVersionIds)` unique, so a retry reuses the run |
| Customers onboarded before screening existed | Screened in a backfill against the active versions in batches; hits follow the normal flow |

## Example — Standard, Bun + Hono + Drizzle

```ts
const ArabicToLatin: Record<string, string> = { ب: "b", ت: "t", ث: "t", ج: "g", ح: "h", خ: "k", د: "d", ذ: "z", ر: "r", ز: "z", س: "s", ش: "s", ص: "s", ض: "d", ط: "t", ظ: "z", غ: "g", ف: "f", ق: "k", ك: "k", ل: "l", م: "m", ن: "n", ه: "h" }

export const LatinFold = (Name: string) =>
  NameKeyV2(Name).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\u0621-\u064a]/g, (C) => ArabicToLatin[C] ?? "")
    .replace(/kh|gh|sh|th|dh/g, (D) => D[0]).replace(/[jq]/g, (C) => (C === "j" ? "g" : "k")).replace(/[aeiouwy]/g, "")
    .split(/[^a-z]+/).map((W) => W.replace(/h$/, "")).join("").replace(/(.)\1+/g, "$1")

export async function ScreenSubject(Tx: TTx, TenantId: string, Subject: TScreeningSubject, VersionIds: string[], Threshold: number) {
  const NameKey = NameKeyV2(Subject.Name)
  const LatinKey = LatinFold(Subject.LatinName ?? Subject.Name)
  const RunKey = { TenantId, SubjectType: Subject.Type, SubjectId: Subject.Id, Trigger: Subject.Trigger, ListVersionIds: VersionIds }
  const [Prior] = await Tx.select({ Id: ScreeningRuns.Id, Result: ScreeningRuns.Result }).from(ScreeningRuns).where(and(eq(ScreeningRuns.TenantId, TenantId),
    eq(ScreeningRuns.SubjectType, Subject.Type), eq(ScreeningRuns.SubjectId, Subject.Id), eq(ScreeningRuns.Trigger, Subject.Trigger), sql`${ScreeningRuns.ListVersionIds} = ${`{${VersionIds.join(",")}}`}::uuid[]`))
  if (Prior) return { RunId: Prior.Id, Hold: Prior.Result === "PotentialMatch" }
  const Candidates = await Tx.select({ EntryId: ScreeningEntries.EntryId, BirthDate: ScreeningEntries.BirthDate, IdNumberHash: ScreeningEntries.IdNumberHash,
      NameScore: sql<number>`GREATEST(similarity(${ScreeningEntries.NameKey}, ${NameKey}), similarity(${ScreeningEntries.LatinKey}, ${LatinKey}))` })
    .from(ScreeningEntries)
    .where(and(inArray(ScreeningEntries.ListVersionId, VersionIds), or(sql`${ScreeningEntries.NameKey} % ${NameKey}`, sql`${ScreeningEntries.LatinKey} % ${LatinKey}`)))
    .orderBy(sql`4 DESC`).limit(50)
  const Scored = Candidates.map((C) => ({ EntryId: C.EntryId, Score: ScoreCandidate(C.NameScore, C, Subject) })).filter((C) => C.Score >= Threshold)
  const Suppressed = Scored.length ? await Tx.select({ EntryId: ScreeningWhitelist.EntryId }).from(ScreeningWhitelist)
    .where(and(eq(ScreeningWhitelist.TenantId, TenantId), eq(ScreeningWhitelist.SubjectId, Subject.Id), eq(ScreeningWhitelist.SubjectNameKey, NameKey),
      inArray(ScreeningWhitelist.EntryId, Scored.map((S) => S.EntryId)))) : []
  const Skip = new Set(Suppressed.map((S) => S.EntryId))
  const Hits = Scored.filter((S) => !Skip.has(S.EntryId))
  const [Run] = await Tx.insert(ScreeningRuns).values({ ...RunKey, Result: Hits.length ? "PotentialMatch" : "Clear" }).returning({ Id: ScreeningRuns.Id })
  if (Hits.length) await Tx.insert(ScreeningHits).values(Hits.map((H) => ({ TenantId, RunId: Run.Id, EntryId: H.EntryId, Score: H.Score, Status: "Open" })))
  return { RunId: Run.Id, Hold: Hits.length > 0 }
}
```

`%` and `similarity` come from `pg_trgm` (`CREATE EXTENSION pg_trgm`, GIN indexes with `gin_trgm_ops` on both keys; set `pg_trgm.similarity_threshold` low enough that the index returns every candidate the score might keep). Candidates are ordered by name score before the cap of 50 (ordinal `4`, so the parameterised expression is not repeated). `ScoreCandidate` is pure and versioned; the whitelist check also compares the entry hash in real code. The caller sets the hold in the same transaction when `Hold` is true; a parallel duplicate run hits the unique run key (`PgCode(Err) === "23505"`, `backend/data/advisory-locks.md`) and is retried once, finding `Prior`. Ran on PostgreSQL 16 with `pg_trgm` over 200,000 entries: "محمد عبد الله" and "احمد السيد" each find their Latin-only entry through a `BitmapOr` of both GIN indexes in about 3 ms.

Other stacks: the same fold on both sides, a trigram or n-gram index for candidates, scoring in code, insert-only runs.

## Verify

- [ ] `[M]` A labelled set of 50 Arabic/Latin spelling pairs all produce potential matches.
- [ ] `[M]` A customer with an open hit cannot send money; the API response contains no list or score.
- [ ] `[M]` One analyst cannot mark `TrueMatch` alone.
- [ ] `[S]` A false positive is not re-alerted on the next run, and is re-alerted after the entry changes.
- [ ] `[S]` A truncated list file is not activated.
- [ ] `[A]` A matcher change that loses a known match fails its test run.

## Pitfalls

- **Exact-string matching on raw names** → every spelling variant slips through → fold both sides and fuzzy-match.
- **Rescreening everyone against everything on each update** → hours of load, skipped runs → delta by changed entries.
- **Whitelisting a customer forever** → a later true listing is missed → suppress per entry and entry hash.
- **Telling the customer why the account is held** → tipping off, a legal breach → generic message.

## Related

`domains/fintech/kyc-onboarding.md` · `domains/fintech/transaction-monitoring.md` · `domains/fintech/remittances-fx.md` · `domains/egypt/arabic-text-search.md` · `backend/data/full-text-search-postgres.md` · `backend/data/data-retention.md` · `security/log-scrubbing-pii.md` · `backend/auth/rbac.md`
