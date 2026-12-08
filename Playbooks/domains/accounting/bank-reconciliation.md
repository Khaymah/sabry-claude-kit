# Bank reconciliation

- **Situation:** importing the bank statement (Excel, CSV, MT940, CAMT), matching statement lines to our recorded receipts, payments and fees, "التسوية البنكية", "كشف الحساب مش مطابق للدفاتر", unmatched lines, a line matched twice, bank charges and interest.
- **Skip when:** the task is matching gateway settlement reports to our payments: that is `domains/fintech/reconciliation.md`. This file covers a bank account in our books against the bank's statement.
- **Decision:** statement lines are imported idempotently into their own table, matched to ledger lines on the bank account through a `BankMatches` table whose unique constraints make any statement line and any ledger line matched at most once (amounts may split one-to-many only through explicit match groups that must sum exactly); unmatched bank-only items (fees, interest) are cleared by new journal entries, never by editing ledger rows. Matching tolerances, date windows and auto-match rules the owner stated win over the defaults here.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One bank account, monthly statement, manual matching with exact amounts |
| Standard | Import formats, auto-match rules, groups (one-to-many), reconciliation report, lock |
| Advanced | Many accounts and banks, daily feeds, rules engine for recurring fees, bank API |

## Rules

### Minimum — always, never cut

- `BankStatementLines (Id, TenantId, BankAccountId, ValueDate date, AmountMinor, Currency, Description, BankRef, RowHash, Occurrence, RunningBalanceMinor, ImportId, State)` with unique `(TenantId, BankAccountId, RowHash, Occurrence)`; `RowHash` = hash of value date, signed amount, normalised description and bank ref; `Occurrence` numbers identical rows within one statement, so two genuine identical fees both import and a re-import adds nothing.
- Amounts signed from the bank's view converted to our convention once in the importer (deposit positive); parsed into integer minor units (`backend/data/money.md`); the statement currency must equal the bank account's currency → else the import is rejected.
- A match links statement lines to posted ledger lines of that bank account only: `BankMatches (Id, TenantId, GroupId, StatementLineId, JournalLineId, IsActive)` with unique partial indexes on `StatementLineId` and on `JournalLineId` among active matches. A second match of either side → 409 `ALREADY_MATCHED`.
- A match group must balance: sum of its statement lines = sum of its ledger lines (signed), checked in the transaction that creates it → else 422 with the difference.
- Never edit or delete a posted ledger line to make the bank agree; bank-only items become new entries (`domains/accounting/journal-entries.md`).
- Unmatching is an explicit action, audited (`backend/data/audit-log.md`); only allowed while the reconciliation is not locked.

### Standard — adds

- Import as a job (`backend/files/import-export.md`): bank-specific adapters for column mapping, date formats (never guessed), Arabic-Indic digits and `(1,000.00)` negatives; the import checks opening balance + lines = closing balance from the file and rejects a statement that does not add up.
- Auto-match in rule order: exact bank reference or our payment reference in the description; then same amount and value date within ±3 days with exactly one candidate; never auto-match when there are two candidates. Suggestions beyond that are shown, not applied.
- Bank rules for recurring items (`"Commission"` → `BankCharges` account) create the clearing entry and the match in one transaction; the rule and the generated entry are linked for audit.
- Reconciliation per statement period: statement closing balance = book balance of the bank account at the same date − deposits in transit + outstanding cheques/transfers ± unmatched statement lines. Shown as a report; finishing it with a non-zero unexplained difference → 409.
- Finishing locks its matches (`Reconciliations (Id, BankAccountId, StatementDate, ClosingBalanceMinor, Status)`); unmatching a locked line requires reopening it with a reason and a role.

### Advanced — adds

- Daily bank feeds through the bank's API or file drop, idempotent by the same key; alerts for unmatched lines older than N days.
- Machine-suggested matches ranked by reference similarity; a person confirms.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same statement imported twice, or an overlapping statement for the next week | Rows with the same hash and occurrence are skipped; only new rows insert |
| Two genuine identical 15.00 bank charges on one day | Occurrence 1 and 2; both import; re-import adds none |
| One bank deposit of 5,000.00 for three customer receipts | One match group: 1 statement line, 3 ledger lines summing 5,000.00 |
| Group sums 4,999.99 vs 5,000.00 | 422 with difference 0.01; user adds a rounding or fee entry first |
| Two candidates of 1,200.00 within the date window | Not auto-matched; both shown as suggestions |
| Statement line already matched, user matches it again in another tab | 409 `ALREADY_MATCHED` from the unique index |
| Cheque issued 28 March, cleared 3 April | Outstanding on the 31 March reconciliation; matched on April's statement |
| Value date in the bank's zone vs our posting date in Cairo | Matching window absorbs it; reconciliation uses the statement's value dates |
| Old rows: bank entries posted before reconciliation existed | Opening reconciliation at go-live marks prior ledger lines as reconciled in bulk with one audited action |
| Data at 100×: 200k statement lines a month across 30 accounts | Auto-match as set-based `JOIN`s on `(TenantId, BankAccountId, AmountMinor, ValueDate)`, batch per account; UI pages unmatched lines only |
| Twice / parallel: auto-match job and a user matching the same line | Unique indexes on both sides decide; the loser gets 409 or skips the line |

## Example — Standard, Bun + Hono + Drizzle

```ts
export async function CreateMatchGroup(Tx: TTx, TenantId: string, BankAccountId: string, StmtIds: string[], JournalIds: string[]) {
  const StatementLineIds = [...new Set(StmtIds)]
  const JournalLineIds = [...new Set(JournalIds)]
  if (StatementLineIds.length === 0 || JournalLineIds.length === 0) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "empty_side" }])
  if (StatementLineIds.length + JournalLineIds.length > 500) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Lines", Code: "too_big" }])
  const [Stmt] = await Tx.execute<{ Total: string; Count: number }>(sql`
    SELECT COALESCE(SUM("AmountMinor"), 0) AS "Total", COUNT(*)::int AS "Count" FROM "BankStatementLines"
    WHERE "TenantId" = ${TenantId} AND "BankAccountId" = ${BankAccountId} AND "Id" IN ${StatementLineIds}`)
  const [Book] = await Tx.execute<{ Total: string; Count: number }>(sql`
    SELECT COALESCE(SUM(L."DebitMinor" - L."CreditMinor"), 0) AS "Total", COUNT(*)::int AS "Count"
    FROM "JournalLines" L JOIN "BankAccounts" B ON B."LedgerAccountId" = L."AccountId" AND B."TenantId" = L."TenantId"
    JOIN "JournalEntries" E ON E."Id" = L."EntryId" AND E."TenantId" = L."TenantId" AND E."Status" = 'Posted'
    WHERE L."TenantId" = ${TenantId} AND B."Id" = ${BankAccountId} AND L."Id" IN ${JournalLineIds}`)
  if (Stmt.Count !== StatementLineIds.length || Book.Count !== JournalLineIds.length) throw new AppError("MATCH_LINE_NOT_FOUND", 404)
  if (BigInt(Stmt.Total) !== BigInt(Book.Total)) throw new AppError("MATCH_UNBALANCED", 422, { Difference: String(BigInt(Stmt.Total) - BigInt(Book.Total)) })
  const GroupId = uuidv7()
  const Rows = [
    ...StatementLineIds.map((Id) => ({ TenantId, GroupId, StatementLineId: Id, JournalLineId: null })),
    ...JournalLineIds.map((Id) => ({ TenantId, GroupId, StatementLineId: null, JournalLineId: Id })),
  ]
  await Tx.insert(BankMatches).values(Rows).catch(MapUniqueViolation)
  return GroupId
}
```

Ids are deduplicated and capped (500 per group) before any query, and both sides are counted with the tenant and bank account filter, so an id of another tenant or account is `404 MATCH_LINE_NOT_FOUND`, never matched. The arrays expand to `IN ($1, $2, …)` and are never empty there. `MapUniqueViolation` is `backend/data/unique-business-keys.md`, with `BankMatchesStatementOnce` and `BankMatchesJournalOnce` registered as `{ Code: "ALREADY_MATCHED", Field: "StatementLineIds" }` and `{ Code: "ALREADY_MATCHED", Field: "JournalLineIds" }`, so a second match is `409 ALREADY_MATCHED`.

```sql
CREATE UNIQUE INDEX "BankMatchesStatementOnce" ON "BankMatches" ("TenantId", "StatementLineId") WHERE "StatementLineId" IS NOT NULL AND "IsActive";
CREATE UNIQUE INDEX "BankMatchesJournalOnce" ON "BankMatches" ("TenantId", "JournalLineId") WHERE "JournalLineId" IS NOT NULL AND "IsActive";
```

## Verify

- [ ] `[M]` Importing the same file twice leaves the line count unchanged; two identical fees both exist.
- [ ] `[M]` Matching a line twice fails at the database.
- [ ] `[S]` A statement whose lines do not add up to its closing balance is rejected.
- [ ] `[S]` Reconciliation report: closing balance = book balance ± outstanding items, difference zero.
- [ ] `[A]` A daily feed delivering the same line again inserts nothing.

## Pitfalls

- **Dedup by bank ref only** → Egyptian bank exports often have none, so all rows look new or identical fees collapse → hash plus occurrence.
- **Auto-matching on amount alone with several candidates** → wrong customer marked paid → one candidate only.
- **"Fixing" a difference by editing a ledger amount** → books no longer match source documents → adjustment entry.

## Related

`domains/fintech/reconciliation.md` · `backend/files/import-export.md` · `domains/accounting/journal-entries.md` · `domains/accounting/accounts-receivable.md` · `backend/data/audit-log.md` · `backend/data/money.md`
