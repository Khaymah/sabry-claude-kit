# Go-live cutover

- **Situation:** "we launch Sunday", the client moves from Excel or an old system to ours, importing customers, balances and stock from the legacy system, "what if launch goes wrong", the first real payment, invoice numbers must continue from the old system, a launch checklist, the first two weeks after launch.
- **Skip when:** an ordinary release of a system already live (`practices/release-rollback.md`); moving a live system between providers (`devops/provider-migration.md`); building the server (`devops/new-server-checklist.md`).
- **Decision:** go-live is a dated, rehearsed event with a written go/no-go list: code frozen three days before; legacy data moved by an idempotent import keyed on legacy ids, rehearsed at least twice on a full copy and reconciled to totals the client signs (customer count, open balances, stock quantities, last document numbers); at cutover the old system becomes read-only, the delta since the last rehearsal is imported, totals are checked again, live provider keys are proven with one small real payment, and the old system stays readable until the client signs off after two weeks of hypercare.

## Levels

| Level | Pick when |
|---|---|
| Minimum | New system with no legacy data or a small list: checklist, live keys tested, admin created from the shell, backups and alerts on before launch |
| Standard | Legacy data or money involved: two import rehearsals with signed reconciliation, freeze of the old system, delta import, go/no-go meeting, hypercare |
| Advanced | Many branches or high volume: phased go-live per branch or tenant, parallel run of old and new for one closing period, rollback rehearsed |

## Rules

### Minimum — always, never cut

- Launch day is not the last working day before the weekend (Thursday in Egypt), month end, payroll day, or a peak season (Ramadan evenings for food, back-to-school for schools); the date is agreed in writing.
- Before go: restore tested (`devops/backups-restore.md`), uptime and error alerts live (`devops/monitoring-logs.md`), staging passed the release, every provider switched from sandbox to live keys and the staging guard still refuses live keys on staging (`devops/staging-environment.md`).
- No seeded or test accounts in production; the first admin is created from the server shell with MFA (`security/admin-panel-hardening.md`); demo data is removed by script, never by hand.
- One small real payment (for example EGP 10) through each live method, then refunded, and one real SMS and email to the team, before users are invited.
- Invitations and password-setup links go out after go, not days before, so they have not expired.

### Standard — adds

- Code freeze from three days before go: only fixes found in rehearsal, through the normal pipeline; production deploy approvals paused during the cutover window.
- Legacy import is idempotent: each imported row stores `LegacyId` with a unique `(TenantId, LegacyId)`, so a re-run or delta run inserts what is new and updates only rows whose values changed (`backend/files/idempotent-imports.md`). Phones go through `NormalizePhone`; names keep the typed value and get their `NameKey` from `NameKeyV2` (the generated column of `domains/egypt/arabic-text-search.md`); rows that fail are listed for the client, never silently dropped.
- Money arrives as opening entries dated the cutover day (opening balances, outstanding invoices), never as recomputed history (`backend/data/money.md`, `domains/accounting/journal-entries.md`).
- Document numbering continues: `DocumentCounters` for the current year is seeded to the legacy last number, so the next `NextNumber` follows it (`backend/data/ids-and-numbers.md`); e-invoice and receipt rules stay as `domains/accounting/e-invoice-egypt.md` says.
- Two full rehearsals on a production-sized copy, each timed and reconciled; the client signs the reconciliation sheet before the go decision.
- Cutover order: old system read-only at T, final legacy export, delta import, reconciliation against the export totals, smoke test, go/no-go, open to users.
- Hypercare for two weeks: daily check of error tracking and job failures, a named contact for the client, quick fixes through the normal pipeline.

### Advanced — adds

- Phased go-live per branch or tenant, each with its own freeze and reconciliation.
- Parallel run for one closing period (day or month) where both systems produce the closing totals and they must match.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Twice / parallel: the delta import is run twice, or two operators start it at once | `(TenantId, LegacyId)` unique with `ON CONFLICT … DO UPDATE … WHERE` changed: the second run reports `Inserted: 0, Updated: 0`; no duplicate customer |
| A legacy customer was edited after the last rehearsal | The final import updates that row (name or phone differ) and counts it in `Updated`; opening balances always come from the final export at T, never from a rehearsal |
| The legacy file lists the same `LegacyId` twice | The second row goes to `Rejected` as "duplicate in file"; the batch still imports (PostgreSQL would otherwise abort it: `ON CONFLICT DO UPDATE` cannot touch a row twice) |
| A cashier records a sale in the old system after the freeze | The old system is read-only for their role; if it still got in, the final export includes it and the delta import brings it, or the reconciliation shows the gap and the go is held |
| Legacy totals: 4,812 customers and EGP 1,250,430.75 receivables; ours: 4,809 and EGP 1,249,980.75 | Mismatch above zero: no-go until the 3 rejected rows and the EGP 450.00 are explained and fixed, then reconciled again |
| Legacy timestamps are Cairo wall-clock times with no zone | Converted to UTC with the zone rules of each date (DST since 2023), never a fixed `+02:00` (`backend/data/time-zones.md`) |
| Legacy phone `01012345678`, `+20 10 1234 5678` and `٠١٠١٢٣٤٥٦٧٨` for one customer | `NormalizePhone` makes them one `+201012345678`; duplicates are merged or listed for the client (`backend/data/record-merge-dedup.md`) |
| Import file contains rows of another branch-tenant or an id from another tenant | The import runs for one `TenantId` taken from the session, never from the file; foreign ids are rejected into the error list |
| Live payment key pasted into production is actually the sandbox key | The real EGP 10 payment fails or shows as test in the gateway dashboard; go is held until the live payment succeeds and is refunded |
| Last legacy invoice is `INV-2026-004817` | Counter for `(Tenant, "Invoice", 2026)` seeded to 4817; the first new invoice is 4818; a seed lower than the current value is ignored by `greatest` |
| Data at 100×: 2 million legacy stock movements | Bulk loaded with `COPY` into a staging table and inserted set-based in batches of 50,000 (`backend/data/bulk-upsert-copy.md`), not row by row through the API; rehearsal must finish inside the window |
| A developer merges a feature during the cutover window | The `production` environment's approvals are paused for the window; the merge waits for the next normal release |

## Example — Standard, legacy import and counter seed (Bun + Drizzle)

```ts
export async function ImportLegacyCustomers(Tx: TTx, TenantId: string, Rows: TLegacyCustomer[]) {
  if (Rows.length > 5_000) throw new AppError("VALIDATION_FAILED", 400, { Rows: "at most 5000 per batch" })
  const Rejected: { LegacyId: string; Reason: string }[] = []
  const Values = []
  const Seen = new Set<string>()
  for (const Row of Rows) {
    const LegacyId = Row.LegacyId.trim()
    const Name = Row.Name.trim()
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(LegacyId) || Name.length < 1 || Name.length > 200) { Rejected.push({ LegacyId, Reason: "invalid id or name" }); continue }
    if (Seen.has(LegacyId)) { Rejected.push({ LegacyId, Reason: "duplicate in file" }); continue }
    Seen.add(LegacyId)
    let Phone: string | null = null
    try { Phone = Row.Phone ? NormalizePhone(Row.Phone).Phone : null } catch { Rejected.push({ LegacyId, Reason: "invalid phone" }); continue }
    Values.push({ Id: uuidv7(), TenantId, LegacyId, Name, Phone })
  }
  const Written = Values.length === 0 ? [] : await Tx.insert(Customers).values(Values)
    .onConflictDoUpdate({
      target: [Customers.TenantId, Customers.LegacyId],
      set: { Name: sql`excluded."Name"`, Phone: sql`excluded."Phone"` },
      setWhere: sql`(${Customers.Name}, ${Customers.Phone}) IS DISTINCT FROM (excluded."Name", excluded."Phone")`,
    })
    .returning({ IsNew: sql<boolean>`xmax = 0` })
  const Inserted = Written.filter((W) => W.IsNew).length
  return { Inserted, Updated: Written.length - Inserted, Unchanged: Values.length - Written.length, Rejected }
}

export async function SeedCounter(Tx: TTx, TenantId: string, Kind: string, Year: number, LegacyLast: number) {
  if (!Number.isInteger(LegacyLast) || LegacyLast < 0 || LegacyLast > 2_000_000_000) throw new AppError("VALIDATION_FAILED", 400, { LegacyLast: "integer 0..2000000000" })
  await Tx.insert(DocumentCounters).values({ TenantId, Kind, Year, Last: LegacyLast })
    .onConflictDoUpdate({
      target: [DocumentCounters.TenantId, DocumentCounters.Kind, DocumentCounters.Year],
      set: { Last: sql`greatest(${DocumentCounters.Last}, excluded."Last")` },
    })
}
```

```sql
SELECT count(*) AS Customers,
       count(*) FILTER (WHERE "Phone" IS NULL) AS WithoutPhone
FROM "Customers" WHERE "TenantId" = $1 AND "LegacyId" IS NOT NULL;
```

`Customers` has a plain unique index on `("TenantId", "LegacyId")`: customers created in the new system have `LegacyId` `NULL`, and `NULL`s do not collide in a default unique index, so the conflict target matches without a partial index. `TenantId` comes from the operator's session, never from the file. The reconciliation queries run for every imported kind (customers, open invoices, stock per item and warehouse) and their totals go into the sheet the client signs. Other stacks: Laravel `upsert` with `insertOrIgnore` on the same unique key; any stack seeds the counter with the same `greatest` rule.

## Verify

- [ ] `[M]` A real payment of the smallest amount succeeded on every live method and was refunded; the gateway shows it as live.
- [ ] `[M]` `SELECT count(*) FROM "Users"` matches only the people invited; no `admin@example.com` or test user exists.
- [ ] `[S]` Running the delta import twice reports `Inserted: 0, Updated: 0` the second time.
- [ ] `[S]` The signed reconciliation sheet shows zero differences on counts and money.
- [ ] `[S]` The first invoice after go continues the legacy number.
- [ ] `[A]` The parallel-run closing totals match for the agreed period.

## Pitfalls

- **Launching on Thursday night** → problems found when nobody can respond → mid-week morning.
- **Importing through the public API row by row** → hours of runtime, rate limits, partial state → staging table and set-based inserts.
- **Restarting invoice numbers at 1** → duplicate numbers with the old system and tax trouble → seed the counter.
- **Turning off the old system on day one** → no way to check a disputed balance → read-only until sign-off.

## Related

`devops/new-server-checklist.md` · `backend/files/idempotent-imports.md` · `backend/data/ids-and-numbers.md` · `practices/release-rollback.md` · `devops/staging-environment.md` · `domains/egypt/phone-numbers.md`
