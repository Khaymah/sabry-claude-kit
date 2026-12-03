# Tamper-evident audit trail

- **Situation:** "prove nobody edited the audit log", a client or regulator asks whether a DBA could change history, a financial dispute where the log is the evidence, "make the audit log immutable", hash chains, a pentest finding that the app user can delete audit rows.
- **Skip when:** the plain append-only `AuditLogs` of `backend/data/audit-log.md` (insert-only grants, same-transaction writes) answers the need and nobody asks for proof against people with database admin rights. This file adds the proof on top of that table; it does not replace it.
- **Decision:** audit rows are inserted as today, then a single sealing job gives each tenant's new rows a gap-free `Seq` and a chain hash `SHA-256(PrevHash + canonical row text)` computed from text Postgres produces, a trigger forbids changing sealed rows, and every day the head hash of each tenant is copied to a store the database admins cannot rewrite (an object-lock bucket). A verifier walks the chain from the last anchored checkpoint and alerts on the first break. Column and table names are defaults when the project has none; sealing outside the business transaction, external anchoring and redaction that keeps the chain valid stay absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Use `backend/data/audit-log.md` alone: insert-only role, no update or delete. This file starts at Standard |
| Standard | A client or contract asks for tamper evidence: sealing job, chain per tenant, trigger, nightly incremental verification, daily anchor |
| Advanced | Regulated finance or legal evidence: anchors shared with the client or a third party, signed exports a client can verify offline, separate sealer host |

## Rules

### Minimum — always, never cut

- Nothing here weakens `backend/data/audit-log.md`: audit rows are still written in the same transaction as the change, and `app_rw` still has only `INSERT, SELECT` on `AuditLogs`.

### Standard — adds

- Sealing runs outside the business transaction. Hashing at insert would need a per-tenant lock held until commit, which serialises every write of a tenant; a job that seals a minute later does not.
- One sealer at a time (`pg_try_advisory_lock`, `backend/reliability/single-runner-leader.md`), under its own login `app_sealer` with `UPDATE ("Seq", "PrevHash", "Hash", "ContentHash")` on `AuditLogs` and nothing else.
- `Seq` is per tenant, starts at 1, has no gaps; `AuditChainHeads (TenantId, LastSeq, LastHash)` is locked `FOR UPDATE` and advanced in the same transaction as the rows it seals.
- The canonical text is built in SQL as `jsonb_build_array(...)::text` over fixed columns, with `CreatedAt` as epoch microseconds: no dependence on the session `TimeZone`, JavaScript `Date` precision or JSON key order.
- `Changes` and `Ip` (the personal-data columns) enter the chain only through `ContentHash = SHA-256(jsonb_build_array("Changes", "Ip")::text)`, so they can later be redacted without breaking the chain.
- A `BEFORE UPDATE OR DELETE` trigger rejects any change to a row whose `Hash` is set, except the redaction path (below). It stops mistakes and the app role; it does not stop an owner, which is what the anchor is for.
- Anchor: once a day the job writes `{ TenantId, LastSeq, LastHash, At }` for every tenant to an object-lock (WORM) bucket in another provider account (`devops/backups-restore.md`). The database admins have no credentials to that bucket.
- The verifier runs nightly from each tenant's last verified checkpoint, weekly from the last anchor, and alerts a person on a hash mismatch, a `Seq` gap, or a head that differs from the anchor.

### Advanced — adds

- Anchors are also sent to the client (a monthly email with the head hashes) or a public timestamping service, so even we cannot rewrite history unnoticed.
- Exports for a dispute include each row's `Seq`, `PrevHash`, `Hash`, `ContentHash` and a small verifier script, so a third party checks the range offline.
- The sealer and verifier run on a host separate from the app, with read access to the database and write access only to the anchor bucket.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A DBA edits `Changes` of a sealed row with the trigger disabled | `ContentHash` no longer matches; the nightly verifier reports tenant and `Seq` and alerts |
| A DBA deletes row `Seq` 1,042 | Gap between 1,041 and 1,043; verifier alerts |
| Someone with full database access rewrites a tenant's whole chain consistently | Every row verifies internally, but the head differs from yesterday's anchor in the WORM bucket → alert |
| Personal data in `Changes` must be erased after a deletion request | The redaction path sets `Changes` and `Ip` to NULL and `RedactedAt`, writes a new audit row "redacted Seq N", and keeps `ContentHash`; the trigger refuses a redaction that touches any other column; the verifier accepts the stored `ContentHash` only when `RedactedAt` is set |
| Two requests of one tenant insert audit rows at the same moment | Neither waits on the other; both rows are unsealed; the next sealer run orders them by `Id` and chains them |
| A long transaction commits a row with an older `Id` after newer rows were sealed | It is picked up by the next run and gets the next `Seq`; the chain order is `Seq`, not `Id` or `CreatedAt` |
| Old partitions archived after 7 years | The verifier starts from the anchored checkpoint at the archive boundary; the archive keeps its own head hash |
| Tenant B asks for a proof export of tenant A's audit range | Export queries carry B's `TenantId` → `404` for A's entity; a range request outside B's chain returns nothing |
| Export request with `FromSeq` 0, negative, or a 10-million-row range | `400 VALIDATION_FAILED`; ranges are 1 to 100,000 rows, larger exports run as a job (`backend/reporting/large-exports.md`) |
| 100×: 2,000 audit rows/s across 5,000 tenants | The sealer takes at most 5,000 unsealed rows per tenant per run through a partial index on `(TenantId, Id) WHERE "Hash" IS NULL`, hashes in memory and writes one `UPDATE … FROM (VALUES …)` per batch; verification is incremental, so its cost grows with new rows, not with history |
| Twice / parallel: the sealer starts on two servers | The advisory lock lets one run; the head row `FOR UPDATE` would serialise them anyway, so no `Seq` is assigned twice |

## Example — Standard, Bun + Drizzle

```ts
const Sha256 = (V: string) => new Bun.CryptoHasher("sha256").update(V).digest("hex")

export async function SealTenant(TenantId: string) {
  return db.transaction(async (Tx) => {
    await Tx.insert(AuditChainHeads).values({ TenantId, LastSeq: 0, LastHash: "GENESIS" }).onConflictDoNothing()
    const [Head] = await Tx.select().from(AuditChainHeads).where(eq(AuditChainHeads.TenantId, TenantId)).for("update")
    const Rows = await Tx.execute<{ Id: string; ContentHash: string; Canonical: string }>(sql`
      SELECT "Id", encode(sha256(convert_to(jsonb_build_array("Changes", "Ip")::text, 'UTF8')), 'hex') AS "ContentHash",
        jsonb_build_array("Id", "TenantId", "ActorId", "ActorType", "Action", "EntityType", "EntityId",
          "RequestId", (extract(epoch FROM "CreatedAt") * 1000000)::bigint)::text AS "Canonical"
      FROM "AuditLogs" WHERE "TenantId" = ${TenantId} AND "Hash" IS NULL ORDER BY "Id" LIMIT 5000`)
    if (Rows.length === 0) return 0
    let Seq = Head.LastSeq
    let Prev = Head.LastHash
    const Sealed = Rows.map((R) => {
      Seq += 1
      const Hash = Sha256(`${Prev}\n${Seq}\n${R.Canonical}\n${R.ContentHash}`)
      const Out = sql`(${R.Id}::uuid, ${Seq}::bigint, ${Prev}, ${Hash}, ${R.ContentHash})`
      Prev = Hash
      return Out
    })
    await Tx.execute(sql`
      UPDATE "AuditLogs" AS A SET "Seq" = V."Seq", "PrevHash" = V."PrevHash", "Hash" = V."Hash", "ContentHash" = V."ContentHash"
      FROM (VALUES ${sql.join(Sealed, sql`, `)}) AS V("Id", "Seq", "PrevHash", "Hash", "ContentHash")
      WHERE A."TenantId" = ${TenantId} AND A."Id" = V."Id" AND A."Hash" IS NULL`)
    await Tx.update(AuditChainHeads).set({ LastSeq: Seq, LastHash: Prev }).where(eq(AuditChainHeads.TenantId, TenantId))
    return Rows.length
  })
}
```

```sql
CREATE FUNCTION "AuditLogsSealedGuard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."Hash" IS NOT NULL AND NOT (TG_OP = 'UPDATE' AND current_setting('app.audit_redaction', true) = 'on'
     AND NEW."Changes" IS NULL AND NEW."Ip" IS NULL AND NEW."RedactedAt" IS NOT NULL
     AND to_jsonb(NEW) - 'Changes' - 'Ip' - 'RedactedAt' = to_jsonb(OLD) - 'Changes' - 'Ip' - 'RedactedAt') THEN
    RAISE EXCEPTION 'sealed audit row % cannot change', OLD."Id";
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER "AuditLogsSealed" BEFORE UPDATE OR DELETE ON "AuditLogs" FOR EACH ROW EXECUTE FUNCTION "AuditLogsSealedGuard"();
CREATE UNIQUE INDEX "AuditLogsTenantSeq" ON "AuditLogs" ("TenantId", "Seq") WHERE "Seq" IS NOT NULL;
CREATE INDEX "AuditLogsUnsealed" ON "AuditLogs" ("TenantId", "Id") WHERE "Hash" IS NULL;
```

The verifier repeats the same `SELECT` for sealed rows in `Seq` order and recomputes each hash; it uses the stored `ContentHash` for redacted rows and recomputes it for the rest. The redaction job runs as a role granted `UPDATE ("Changes", "Ip", "RedactedAt")` and sets `app.audit_redaction` with `set_config(…, true)` inside its transaction. On a partitioned `AuditLogs`, the unique index includes the partition key. On an existing, unpartitioned `AuditLogs` with rows, the two indexes go in the post-migrate script as `CREATE INDEX CONCURRENTLY IF NOT EXISTS` with the `indisvalid` check (`backend/data/migrations.md`), not in the migration file. `sha256()` is built into Postgres 11+.

Other stacks: AWS QLDB was retired; ledger-style tables in Azure SQL or an external append-only log service give the same proof, and the anchoring rule still applies.

## Verify

- [ ] `[S]` Changing one character of a sealed row's `Changes` (trigger disabled in a test database) makes the verifier report that tenant and `Seq`.
- [ ] `[S]` Deleting a sealed row reports a gap; rewriting a whole test chain reports an anchor mismatch.
- [ ] `[S]` 50 parallel audit inserts for one tenant are all sealed in one run with `Seq` 1..50 and a valid chain.
- [ ] `[S]` `UPDATE "AuditLogs"` on a sealed row as any app role fails with the trigger's error.
- [ ] `[S]` A redacted row has `Changes` and `Ip` NULL and the chain still verifies; a redaction that also changes `Action` is refused.
- [ ] `[A]` A third party verifies an exported range with the supplied script and the anchor sent to the client.

## Pitfalls

- **Hashing at insert with "select the last hash"** → parallel inserts fork the chain or serialise all writes → sealing job with a locked head.
- **Hashing JavaScript objects (`JSON.stringify(Row)`)** → key order and timestamp precision change, false alarms → canonical text from SQL.
- **Hashing `Changes` directly** → erasing personal data breaks the chain → `ContentHash` plus redaction path.
- **Keeping the anchor in the same database** → whoever rewrites the chain rewrites the anchor → WORM bucket in another account.

## Related

`backend/data/audit-log.md` · `devops/backups-restore.md` · `backend/data/data-retention.md` · `backend/reliability/single-runner-leader.md` · `security/least-privilege-db-roles.md` · `backend/data/partitioning-time-series.md`
