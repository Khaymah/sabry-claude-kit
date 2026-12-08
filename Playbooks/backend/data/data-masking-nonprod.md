# Masking production data for non-production use

- **Situation:** "give me a copy of production on staging to reproduce this bug", a production-sized database for load tests or migration rehearsals, a developer or contractor asking for "real data", anonymising a dump, staging sent SMS or webhooks to real customers.
- **Skip when:** synthetic seed data is enough (`backend/data/seeding.md`, `quality/testability/test-data.md`): prefer it. Staging setup itself (basic auth, test-mode providers, boot guards): `devops/staging-environment.md`. A user's own deletion request: `backend/data/data-retention.md`.
- **Decision:** a copy of production leaves production only after one scripted masking run on an isolated restore, driven by a registry that classifies every column (`Keep`, `Fake`, `Map`, `Null`, `Wipe`); CI fails when a column is unclassified; personal values are replaced through a mapping table keyed by a per-run HMAC whose key is discarded, so the same value gets the same fake everywhere and unique keys stay unique; secrets, tokens and outbound destinations are wiped; verification queries pass before the copy is moved. Strategy names are defaults; no unmasked personal data or secret outside production is absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any copy of production data leaving the production server |
| Standard | Regular refreshes of staging or load-test copies: registry, CI check, verification queries |
| Advanced | Regulated data or contractors: approval per copy, access logging on the copy, statistical fidelity checks |

## Rules

### Minimum — always, never cut

- Restore into a private box with no outbound network except what the masking needs; never run masking on the production database and never `pg_dump` unmasked data to a laptop or shared drive.
- Every column of every table is in the masking registry; a new column without a classification fails CI (a test compares the registry with `information_schema.columns`).
- Personal data (names, phones, emails, national ids, addresses, birth dates, bank accounts, free text such as notes, comments, chat and ticket bodies) is never `Keep`. Free text is replaced whole, never "scrubbed" with regexes.
- Secrets and credentials are wiped: `SystemSettings` secrets (`Stacks/Database.md` §1 rule 7), API key hashes, sessions, refresh tokens, OTPs, reset tokens, OAuth tokens, saved-card tokens, webhook signing secrets.
- Outbound destinations are neutralised: customers' webhook URLs, email addresses (`@example.invalid`), phone numbers, push tokens, so staging can never reach a real person or system.
- Password hashes are replaced with a disabled marker; the team signs in with seeded staff accounts, never with a shared password that opens every user.
- Never an unkeyed hash for masking: `sha256(phone)` is reversed by trying every Egyptian mobile number in minutes. Use HMAC with a random key generated for the run and destroyed after it.

### Standard — adds

- `Map` strategy for values that repeat across tables or carry a unique index (phones, emails, national ids, customer codes): a temporary `MaskMap(Kind, Hmac, Fake)` table, fakes assigned from a sequence (`user-000123@example.invalid`, `0100000123`-style numbers), so the mapping is consistent and collision-free. Truncating an HMAC into 8 digits for phones collides by the thousands at a few million rows.
- `Fake` values keep the shape the app validates: Arabic and English names from a list, valid-format national ids with a fake birth date and governorate (`domains/egypt/national-id.md`), phones that pass `NormalizePhone` (`domains/egypt/phone-numbers.md`).
- Derived columns are recomputed after masking: app-written keys (`NameKeyV2`, phone hashes, search text) are rebuilt; generated columns follow automatically.
- `jsonb` columns holding provider payloads, audit `Changes` and import rows are `Null` or `Wipe` unless a reviewed key list is kept.
- Files are not copied: `Files` rows point to one placeholder object per type.
- Money, quantities, statuses and dates are kept (bugs live there); birth dates shift by a random number of days per person.
- The masking run logs counts per table, never values; it finishes with verification queries, and the copy is moved only when they all return zero.

### Advanced — adds

- Each copy is approved by the owner, recorded (who, when, which purpose), and expires: staging copies are refreshed or destroyed monthly.
- Statistical checks (row counts, null rates, distribution of statuses) compared with production, so the copy still reproduces load and bugs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A developer asks for last night's backup to debug | Refused; the masked staging copy or a masking run on demand; the raw backup stays in the backup bucket |
| `Customers.Phone` unique per tenant, 3M customers | `Map` assigns sequential fakes per distinct HMAC: no collisions, the same customer's phone matches across `Orders.CustomerPhone` and `Customers.Phone` |
| New column `Customers.WhatsAppNumber` added last week, not in the registry | CI fails on the migration's PR with the column name; the copy cannot be produced until it is classified |
| Staging job sends the daily WhatsApp reminder | Every phone is a fake from the reserved pattern and the provider is in test mode (`devops/staging-environment.md`); no real person receives it |
| A tenant's outgoing webhook endpoint in the copy | Replaced with a sink URL on the private network; secrets wiped; staging never posts to the customer's system |
| Audit log rows with `Changes` containing old emails and addresses | Wiped (`{}`) or masked through the same map; ids and actions kept |
| Attacker obtains the masked dump | Finds fakes, no secrets and no reversible hashes: the HMAC key was destroyed after the run |
| Masking run fails at table 40 of 90 | The box is wiped and the run restarts from the restore; a half-masked copy is never moved |
| Data at 100×: 50M order rows, 5M customers | Set-based `UPDATE … FROM "MaskMap"` in 50,000-row batches by `Seq` range, triggers off and unique indexes on masked columns dropped for the run on the private box, recreated after; minutes, not row-by-row app code |
| Twice / parallel: two refreshes of staging start at once | The refresh job takes an advisory lock (`backend/data/advisory-locks.md`); the second exits; a copy is never built from two runs' mappings |

## Example — Standard, Bun + postgres.js on the private restore

```ts
export const MaskRegistry = {
  "Customers.Name": "Fake:Name", "Customers.Phone": "Map:Phone", "Customers.Email": "Map:Email",
  "Customers.NationalId": "Fake:NationalId", "Customers.Notes": "Null", "Customers.TotalSpentMinor": "Keep",
  "Users.PasswordHash": "Wipe", "ApiKeys.KeyHash": "Wipe", "WebhookEndpoints.Url": "Fake:SinkUrl",
} as const satisfies Record<string, string>

export async function MapPhones(Sql: TSql, RunKey: string) {
  await Sql`CREATE TEMP TABLE "MaskMap" ("Hmac" text PRIMARY KEY, "Fake" text NOT NULL UNIQUE)`
  await Sql`
    INSERT INTO "MaskMap" ("Hmac", "Fake")
    SELECT H, '010' || lpad((row_number() OVER (ORDER BY H))::text, 8, '0')
    FROM (SELECT encode(hmac(P, ${RunKey}, 'sha256'), 'hex') AS H
      FROM (SELECT "Phone" AS P FROM "Customers" UNION SELECT "CustomerPhone" FROM "Orders") U WHERE P IS NOT NULL) S`
  const [{ Max }] = await Sql<{ Max: string | null }[]>`SELECT max("Seq")::text AS "Max" FROM "Customers"`
  const Last = BigInt(Max ?? "0")
  for (let From = 0n; From <= Last; From += 50_000n) {
    // eslint-disable-next-line no-await-in-loop -- one set-based statement per id range
    await Sql`
      UPDATE "Customers" C SET "Phone" = M."Fake"
      FROM "MaskMap" M
      WHERE C."Seq" >= ${From.toString()} AND C."Seq" < ${(From + 50_000n).toString()}
        AND M."Hmac" = encode(hmac(C."Phone", ${RunKey}, 'sha256'), 'hex')`
  }
  const [{ Left }] = await Sql<{ Left: number }[]>`
    SELECT count(*)::int AS "Left" FROM "Customers" C
    WHERE C."Phone" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "MaskMap" M WHERE M."Fake" = C."Phone")`
  if (Left > 0) throw new Error(`MASK_INCOMPLETE Customers.Phone ${Left}`)
}

export const VerifyQueries = [
  `SELECT count(*) FROM "Customers" WHERE "Email" NOT LIKE '%@example.invalid'`,
  `SELECT count(*) FROM "SystemSettings" WHERE "SecretValue" IS NOT NULL`,
  `SELECT count(*) FROM "WebhookEndpoints" WHERE "Url" NOT LIKE 'http://sink.internal/%'`,
  `SELECT count(*) FROM "Users" WHERE "PasswordHash" <> 'DISABLED'`,
]
```

`hmac()` comes from `pgcrypto`, installed only on the private restore. `RunKey` is 32 random bytes generated at the start of the run, passed as a parameter, never logged, and dropped with the process; `MaskMap` is a temp table that dies with the session. The map is built from every column the registry marks `Map:Phone` (here `Customers.Phone` and `Orders.CustomerPhone`), so a phone that exists only in orders is masked too; the same batched `UPDATE … FROM "MaskMap"` then runs per column, and the `NOT EXISTS` check per column must find 0 before the key is destroyed. Unique indexes on masked columns are dropped before the run and recreated after it: fakes come from a range real numbers also use, so a batch can collide with a row not yet masked (`23505`, reproduced on PostgreSQL 16), and the recreation proves the final values are unique. `Seq` is a monotonically increasing column (or use keyset on `Id`). The `010…` pattern is a placeholder range chosen with the owner; the provider's test mode is what actually guarantees no message is delivered. `VerifyQueries` are fixed strings with no input, each must return `0`.

Other stacks: `pg_anonymizer` (PostgreSQL extension) implements masking rules declared on columns; Greenmask and similar tools read a column config; the registry-and-CI rule applies to any of them.

## Verify

- [ ] `[M]` CI fails when a migration adds a column absent from the registry.
- [ ] `[M]` All verification queries return 0 on the last copy.
- [ ] `[M]` No secret, token or password hash from production exists on staging (spot check by key names).
- [ ] `[S]` A phone that appears in two tables maps to the same fake in both.
- [ ] `[A]` Each copy has an approval record and an expiry.

## Pitfalls

- **"Just change the emails"** → names, phones, notes and audit JSON still real → full registry.
- **`md5(phone)` as the mask** → reversible by brute force over the number space → keyed HMAC with a destroyed key.
- **Webhook URLs and push tokens left as is** → staging contacts real customers and systems → neutralise destinations.

## Related

`devops/staging-environment.md` · `security/personal-data.md` · `quality/testability/test-data.md` · `backend/data/data-retention.md` · `security/secrets.md`
