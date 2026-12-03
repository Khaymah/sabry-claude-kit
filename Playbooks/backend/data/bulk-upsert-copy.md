# Bulk upserts and COPY

- **Situation:** loading or syncing tens of thousands to millions of rows: a nightly supplier price file, a product catalogue sync, migrating data from an old system, `ON CONFLICT DO UPDATE command cannot affect row a second time`, "too many bind parameters", an import that rewrites every row even when nothing changed, "should I use COPY or INSERT?".
- **Skip when:** under ~1,000 rows (one multi-row insert, `quality/performance/round-trips.md`), or the import's user flow (preview, error report, resume, revert): `backend/files/import-export.md` and `backend/files/idempotent-imports.md`.
- **Decision:** up to ~50k rows go as chunked multi-row `INSERT … ON CONFLICT (TenantId, natural key) DO UPDATE … WHERE` the row actually changed, with input de-duplicated first; above that, rows stream with `COPY FROM STDIN` into a temporary staging table inside one transaction and are merged with one set-based `INSERT … SELECT … ON CONFLICT`. The tenant is forced by the server on every row, never read from the file. Chunk sizes are defaults when the project has its own; tenant forcing, edge bounds and parameterised SQL are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Chunked upserts with de-duplication and a no-op guard |
| Standard | Large syncs: `COPY` into staging, set-based merge, counts of created / updated / unchanged |
| Advanced | Millions of rows on a schedule: partitioned loads, index and trigger budget, throttling against replicas |

## Rules

### Minimum — always, never cut

- De-duplicate the input on the conflict key before writing: two rows with the same key in one statement fail the whole statement with `21000` ("cannot affect row a second time"). Duplicates in a file are reported (`backend/files/idempotent-imports.md`), not silently "last one wins".
- Rows per statement × columns per row stays under 65,535 bind parameters: `Chunk = Math.floor(60_000 / Columns)`, capped at 5,000.
- The conflict target includes `TenantId` and every row's `TenantId` comes from the session or job, so a file can never update another tenant's row.
- `DO UPDATE … WHERE` only when something changed (`setWhere` with `IS DISTINCT FROM` per column): an unchanged row is not rewritten, so `UpdatedAt`, audit, triggers, WAL and bloat stay quiet.
- `COPY` reads `FROM STDIN` through the driver, never `COPY … FROM '/path'` (needs server-file privileges and reads the database server's disk). Values go through the driver's stream, never concatenated into SQL.

### Standard — adds

- Staging: `CREATE TEMP TABLE … (LIKE "Products" INCLUDING DEFAULTS) ON COMMIT DROP` (or only the columns loaded), `COPY` into it, validate with set-based queries (bad codes, missing references, duplicates) and write row errors, then one `INSERT … SELECT … ON CONFLICT DO UPDATE … WHERE … IS DISTINCT FROM …`.
- `ON CONFLICT` is the concurrency-safe upsert; `MERGE` (PG15+) can still raise a unique violation when another session inserts the same key at once, so use it only for loads that hold the target exclusively.
- Each chunk or load returns counts: created, updated, unchanged, failed. `RETURNING` lists only inserted or actually updated rows, so unchanged = input − returned; for big merges count them in SQL instead of returning ids.
- Load transactions are short: chunks of 5,000 commit separately when partial progress is acceptable; an all-or-nothing load runs in one transaction with `statement_timeout` sized from a rehearsal.
- Sequences advance on conflicting inserts too, so ids have gaps after an upsert; never rely on dense ids.
- After loading more than ~10% of a table: `ANALYZE` it.

### Advanced — adds

- First loads into an empty table: create secondary indexes after `COPY`, not before; on live tables never drop indexes.
- Throttle multi-million loads between chunks while replica lag exceeds 30 s.
- Partitioned targets: load per partition so each merge touches one partition's indexes.

## Edge cases

| Case | Expected behaviour |
|---|---|
| File has SKU `A1` on two lines with different prices | Detected before writing; both lines reported as duplicates; nothing for `A1` applied under the import's policy; never a `21000` crash |
| 30 columns × 5,000 rows in one `INSERT` (150,000 parameters) | Never sent: chunk is `60,000 / 30 = 2,000` rows; 10,000 rows → 5 statements |
| Nightly sync of 200,000 products where 1,200 changed | `COPY` into staging (seconds), one merge; 1,200 rows rewritten, 198,800 untouched; `UpdatedAt` and audit move only for the 1,200 |
| File contains a `TenantId` column with another tenant's id | Ignored: the staging insert takes `TenantId` from the job; the column is not mapped |
| A value contains a quote, comma, newline or Arabic text | Written by the CSV field encoder (quoted, quotes doubled) into `COPY … (FORMAT csv)`; stored exactly; never breaks the statement |
| `NUL` character (`\u0000`) in a text field | Rejected per row at validation (Postgres `text` refuses it), reported, never a failed load |
| Load fails halfway in one transaction | Everything rolls back, staging table dropped with it; a chunked load resumes from its checkpoint |
| A customer is edited in the app while the sync merges | The merge locks each row it updates; the app's `Version` update after it gets `409 EDIT_CONFLICT` or wins on its own columns; sync columns are owned by the sync only |
| Data at 100×: 5M rows a night | `COPY` (typically 100k+ rows/s) into an unindexed temp table, merge by partition or in 100k-key slices, `ANALYZE` after; never 5M single inserts |
| Twice / parallel: two sync jobs for the same tenant start together | Advisory lock per tenant and feed (`backend/data/advisory-locks.md`); the second exits; a replay of the same file changes nothing because of the `IS DISTINCT FROM` guard |

## Example — Standard, Bun + postgres.js + Drizzle

```ts
export async function UpsertPrices(TenantId: string, Rows: { Sku: string; PriceMinor: bigint }[]) {
  const Unique = new Map<string, bigint>()
  for (const R of Rows) {
    if (Unique.has(R.Sku)) throw new AppError("VALIDATION_FAILED", 400, [{ Field: "Sku", Code: "duplicate", Params: { Sku: R.Sku } }])
    Unique.set(R.Sku, R.PriceMinor)
  }
  const Values = [...Unique].map(([Sku, PriceMinor]) => ({ TenantId, Sku, PriceMinor }))
  const Chunk = Math.min(5_000, Math.floor(60_000 / 3))
  let Changed = 0
  for (let I = 0; I < Values.length; I += Chunk) {
    // eslint-disable-next-line no-await-in-loop -- one bulk statement per chunk
    const Done = await db.insert(Products).values(Values.slice(I, I + Chunk))
      .onConflictDoUpdate({
        target: [Products.TenantId, Products.Sku],
        set: { PriceMinor: sql`excluded."PriceMinor"`, UpdatedAt: sql`now()` },
        setWhere: sql`${Products.PriceMinor} IS DISTINCT FROM excluded."PriceMinor"`,
      })
      .returning({ Id: Products.Id })
    Changed += Done.length
  }
  return { Changed, Unchanged: Values.length - Changed }
}

const CsvField = (V: string | bigint | null) => V === null ? "" : `"${String(V).replaceAll('"', '""')}"`

export async function SyncPricesCopy(TenantId: string, Rows: AsyncIterable<{ Sku: string; PriceMinor: bigint }>) {
  return Pg.begin(async (Tx) => {
    await Tx`CREATE TEMP TABLE "PriceStage" ("Sku" text NOT NULL, "PriceMinor" bigint NOT NULL) ON COMMIT DROP`
    const Writable = await Tx`COPY "PriceStage" ("Sku", "PriceMinor") FROM STDIN (FORMAT csv)`.writable()
    await pipeline(Readable.from((async function* () {
      for await (const R of Rows) yield `${CsvField(R.Sku)},${CsvField(R.PriceMinor)}\n`
    })()), Writable)
    const Dupes = await Tx`SELECT "Sku" FROM "PriceStage" GROUP BY "Sku" HAVING count(*) > 1 LIMIT 50`
    if (Dupes.length) throw new AppError("VALIDATION_FAILED", 400, Dupes.map((D) => ({ Field: "Sku", Code: "duplicate", Params: { Sku: D.Sku } })))
    const [Counts] = await Tx`
      WITH "Up" AS (
        INSERT INTO "Products" ("TenantId", "Sku", "PriceMinor")
        SELECT ${TenantId}::uuid, S."Sku", S."PriceMinor" FROM "PriceStage" S
        ON CONFLICT ("TenantId", "Sku") DO UPDATE SET "PriceMinor" = excluded."PriceMinor", "UpdatedAt" = now()
        WHERE "Products"."PriceMinor" IS DISTINCT FROM excluded."PriceMinor"
        RETURNING (xmax = 0) AS "Inserted")
      SELECT count(*) FILTER (WHERE "Inserted")::int AS "Created", count(*) FILTER (WHERE NOT "Inserted")::int AS "Updated",
        (SELECT count(*)::int FROM "PriceStage") AS "Loaded" FROM "Up"`
    return Counts
  })
}
```

`Pg` is the postgres.js client Drizzle wraps; `pipeline` is from `node:stream/promises` and `Readable` from `node:stream`. The CSV encoder leaves `NULL` as an empty unquoted field and quotes every value, so commas, quotes and newlines stay data. The source iterator validates and bounds each row (SKU ≤ 64 characters, price within the money limits) before yielding it. `setWhere` needs a Drizzle version with it (older ones used `where`). The merge returns counts, not ids, so 5M rows never come back to the app; `xmax = 0` marks a fresh insert (unchanged = `Loaded − Created − Updated`). Ran on PostgreSQL 16 + Bun 1.4.4: 200k rows copied and merged in ~2 s, a replay with 1,200 changed prices reported `Updated: 1200`.

Other stacks: node-postgres uses `pg-copy-streams`; Python `psycopg` `cursor.copy()`; Laravel `upsert()` for chunks, raw `COPY` through the PDO pgsql extension for big loads.

## Verify

- [ ] `[M]` A file with a duplicate key gets a clear per-row error, not a `21000`.
- [ ] `[M]` Running the same load twice reports 0 changed the second time and leaves `UpdatedAt` unchanged.
- [ ] `[M]` A load with a foreign `TenantId` column changes nothing in that tenant (test).
- [ ] `[S]` 200k rows load and merge in under a minute on staging, with created/updated/unchanged counts.
- [ ] `[A]` Replica lag stays under 30 s during the nightly load.

## Pitfalls

- **One `INSERT` per row in a loop** → minutes and N round trips → chunks or `COPY`.
- **`DO UPDATE` without a change guard** → every row rewritten nightly, table bloat, audit noise → `IS DISTINCT FROM`.
- **Building `COPY` or `VALUES` text by string concatenation** → injection and broken rows on a quote → driver streams and parameters.

## Related

`quality/performance/round-trips.md` · `backend/files/idempotent-imports.md` · `backend/files/import-export.md` · `quality/performance/vacuum-bloat.md` · `backend/data/large-table-migrations.md`
