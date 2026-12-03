# Legacy data migration as project work

- **Situation:** "we'll just import their Excel", quoting a migration from an old system, the client sends a 50-row sample and the real file has 400,000 rows, Arabic names arrive as `Ø§Ù„`, dates that may be day-first or month-first, the same customer three times with different spellings, negative stock in the old system, "bring all 15 years of history", the export contains plaintext passwords, a second Excel source discovered in week 10.
- **Skip when:** the cutover itself (freeze, delta import, reconciliation sign-off, counters): `devops/go-live-cutover.md`; replacing a running system slice by slice: `architecture/legacy-strangler-migration.md`; parsing the file itself (encodings, delimiters, limits): `backend/files/csv-edge-cases.md`. This file is the work before those: profiling, mapping, cleansing ownership, scope and price.
- **Decision:** treat migration as its own scoped and priced work item: get the full real export (never a sample) under NDA before quoting, profile it into a numbers report, write a field-by-field mapping with a rule for every kind of bad value that the client's data owner signs, have the client decide every cleansing question from our reject reports while we never "fix" data by judgment, migrate master data, open balances and an agreed window of history only, and run the first trial load by the middle of the project. History window, rehearsal count and file handling are defaults when the owner has none; the signed mapping and the client's data owner's decisions win, and personal-data handling stays absolute.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One clean list (customers or products) under ~10,000 rows: profile, mapping, reject report, one trial load |
| Standard | Several entities, balances or money: signed mapping, three trial loads starting mid-project, history window agreed, reconciliation totals |
| Advanced | Multiple sources or branches, years of transactions, regulated data: per-source profiles, data owner per entity, archive of old history, parallel run via go-live |

## Rules

### Minimum — always, never cut

- No migration price before seeing the full export of every source; a sample hides the problems. If the client cannot export yet, migration is quoted as "time and materials after profiling".
- The export is personal data: received through an encrypted channel, kept on an encrypted disk or the staging server only, never in chat, email attachments or the repo, and deleted after go-live with written confirmation (`security/personal-data.md`).
- Profile before mapping: row count per table, null and blank share per column, duplicates on natural keys (code, phone, national ID), value formats (dates, numbers, Arabic digits, currencies), encoding, out-of-range values (negative stock, future dates).
- Mapping document: each target field ← source field + transformation + rule for invalid values (normalise, default, reject, or ask the client); signed by the client's data owner.
- Bad data is never fixed by our judgment: rows that break a rule go to a reject report by source row number with the reason; the client decides per category (fix in source, accept a default, merge, drop).
- Passwords, card numbers and similar secrets from the old system are never migrated; users set passwords through a reset link at go-live.
- Imports are code, repeatable and idempotent on the legacy id (`backend/files/idempotent-imports.md`); no hand edits in Excel by us between runs.

### Standard — adds

- History window agreed in scope: master data + open documents + opening balances always; closed transactions for the last N years (default 2) only if paid for; older history stays readable in an export or the old system (`devops/go-live-cutover.md`).
- Three trial loads: the first at about 50% of the project, the second after the client's cleansing round, the third as the go-live rehearsal; each produces a reject report and reconciliation totals (counts, balances, stock per warehouse).
- Duplicate candidates found by `NameKeyV2` plus `NormalizePhone` are listed for the client to confirm, never merged automatically (`backend/data/record-merge-dedup.md`).
- Each trial load is timed; the final one must fit inside the go-live window with margin.
- A new source discovered after the mapping is signed is a change request (`practices/change-requests.md`).

### Advanced — adds

- A named data owner per entity on the client side (customers: sales manager; stock: warehouse manager; balances: accountant).
- Per-source profiles when several systems or branches feed the same entity, with a precedence rule written in the mapping.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Arabic names show as `Ù…Ø­Ù…Ø¯` | UTF-8 text decoded as Windows-1252 somewhere in the export chain: the profile counts affected rows; the export is redone or decoded by an explicit rule confirmed on samples, never guessed row by row |
| Dates like `05/04/2023` with no format stated | Format determined per source column from rows where the first or second part is over 12; a column with evidence for both orders is rejected back to the client |
| Gulf client's dates in Hijri, or mixed Hijri and Gregorian | Detected in profiling by year range (14xx vs 20xx); converted with a library and the client's confirmed calendar rule, mixed columns rejected per row |
| Amounts as text `"1,250.50 ج.م"` or with Arabic digits `١٢٥٠` | Parsed by the mapping's rule into integer minor units (`backend/data/money.md`); anything that does not match the rule goes to the reject report |
| Legacy stock is negative for 312 items | Reported; the client's warehouse manager decides an opening adjustment per item; never silently set to zero |
| Same customer three times: "محمد احمد", "محمّد أحمد", "Mohamed Ahmed" with one phone | Listed as a duplicate candidate group; the client confirms merges; the kept record stores all legacy ids |
| Export contains users' plaintext passwords and national IDs | Passwords dropped at load and the file's copy handled as a sensitive-data incident risk; national IDs migrated only if the scope needs them, validated (`domains/egypt/national-id.md`) |
| One legacy database holds 6 branches; 4% of rows have no branch | Each branch mapped to its `TenantId` or `BranchId` in the mapping; rows without a branch go to the reject report, never to a default branch |
| Data at 100×: 15 years and 8 million transaction rows | Scope limits history to open documents plus 2 years (about 1.1 million rows); loaded with `COPY` into a staging table and inserted set-based in batches (`backend/data/bulk-upsert-copy.md`); the trial load time is measured against the window |
| Attacker or careless source: names or notes start with `=`, `+`, `-`, `@` (`=HYPERLINK(...)`) or contain `<script>` | Stored as text unchanged; every reject report and export we send back prefixes such cells with `'` through `SafeCell` (`backend/files/import-export.md`, `security/csv-formula-injection.md`); the UI escapes them on output |
| Twice / parallel: the trial load is run again after the client fixed some rows | Idempotent on `(TenantId, LegacyId)`: only new and fixed rows change; the reject report shrinks and is compared with the previous run |
| Client finds a second Excel of "special customers" in week 10 | Change request with profiling, mapping and load effort; it does not enter the signed mapping silently |

## Example — Standard, profiling queries on the raw load

```sql
SELECT count(*) AS "Rows",
  count(*) FILTER (WHERE nullif(btrim("Phone"), '') IS NULL) AS "NoPhone",
  count(*) FILTER (WHERE "Balance" !~ '^-?[0-9]{1,12}(\.[0-9]{1,2})?$') AS "BadBalance",
  count(*) FILTER (WHERE "CreatedOn" ~ '^(1[3-9]|2[0-9]|3[01])/[0-9]{1,2}/[0-9]{4}$') AS "DayFirstEvidence",
  count(*) FILTER (WHERE "CreatedOn" ~ '^[0-9]{1,2}/(1[3-9]|2[0-9]|3[01])/[0-9]{4}$') AS "MonthFirstEvidence",
  count(*) FILTER (WHERE "Name" ~ '[ØÙ]') AS "Mojibake",
  count(*) FILTER (WHERE "Name" ~ '[٠-٩]' OR "Balance" ~ '[٠-٩]') AS "ArabicDigits"
FROM "RawCustomers"
WHERE "TenantId" = $1 AND "ImportRunId" = $2;

SELECT "Code", count(*) AS "Copies", min("RowNo") AS "FirstRow"
FROM "RawCustomers"
WHERE "TenantId" = $1 AND "ImportRunId" = $2
GROUP BY "Code" HAVING count(*) > 1
ORDER BY count(*) DESC
LIMIT 100;
```

`RawCustomers` holds the export as text columns exactly as received, one `ImportRunId` per load, with `TenantId` from the operator's session on every row and an index on `("TenantId", "ImportRunId")`; each query is one pass over the run (8 million rows: seconds, not a row-by-row script). Both queries ran on PostgreSQL 16. The numbers go into the profiling report sent to the client with the mapping draft. Other stacks: the same queries over any SQL staging table; for Excel-only sources, load each sheet as CSV first.

## Verify

- [ ] `[M]` A profiling report with counts per issue exists for every source before the migration price was sent.
- [ ] `[M]` The mapping is signed by the client's data owner and covers every target field and every reject rule.
- [ ] `[M]` No legacy export file is in the repo, chat or email; deletion after go-live is confirmed in writing.
- [ ] `[S]` The first trial load happened by the project midpoint; three reject reports show the shrinking count.
- [ ] `[A]` Each entity names a data owner who approved its reject decisions.

## Pitfalls

- **Quoting from a sample** → the real file has five times the problems → full export before price.
- **Cleaning data by judgment** → merged customers nobody approved → reject report and client decisions.
- **First trial load the week before launch** → surprises with no time left → first load at mid-project.
- **"All history" by default** → weeks of work on data nobody opens → agreed history window.

## Related

`devops/go-live-cutover.md` · `architecture/legacy-strangler-migration.md` · `backend/files/csv-edge-cases.md` · `backend/files/idempotent-imports.md` · `backend/data/record-merge-dedup.md` · `practices/change-requests.md`
