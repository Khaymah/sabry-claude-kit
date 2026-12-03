# Encryption keys and rotation for stored data

- **Situation:** encrypting columns (national ID, bank account, tokens of third-party integrations), "rotate the encryption key", a key leaked, per-tenant keys, deleting a tenant's data by destroying its key, re-encrypting millions of rows, "is disk encryption enough".
- **Skip when:** no field needs application-level encryption (disk and backup encryption by the host are enough for the threat model). Which personal fields to encrypt, keyed lookup hashes and masking: `security/personal-data.md`; where master keys live: `security/secrets.md`.
- **Decision:** envelope encryption: each tenant (or the app) has data keys stored only wrapped by a master key from the secret store; every value is AES-256-GCM with a random 12-byte nonce and additional authenticated data that binds it to its tenant, table, column and row; rotation means new writes use the new key and a background job re-encrypts old rows in small batches before the old key is retired. The project's existing convention wins where it already decides this.

## Levels

| Level | Pick when |
|---|---|
| Minimum | A few encrypted columns, one app key: GCM, random nonce, key id on every value, AAD |
| Standard | Real tenants or regulated fields: wrapped per-tenant data keys, rotation job, retire check |
| Advanced | Regulated clients or a KMS: master key in a KMS, crypto-erase on offboarding, key-use audit |

## Rules

### Minimum — always, never cut

- AES-256-GCM only, a new random 12-byte nonce for every encryption (`randomBytes(12)`), never a counter or a derived nonce; stored format `KeyId.Nonce.Tag.Ciphertext`.
- AAD is `TenantId|Table.Column|RowId`; decrypting a value copied into another row, column or tenant fails. The row id is generated in the app (uuidv7) before the insert so it is known at encryption time.
- A decrypt failure (bad tag, unknown key id, wrong AAD) throws `500 DATA_DECRYPT_FAILED`, writes a security event, and never returns partial or empty data.
- `NULL` stays `NULL`; an empty string is encrypted like any value.
- Keys are never in the database next to the data, never in SQL text (`pgcrypto` with the key in the query puts it in logs and `pg_stat_statements`), never in logs or error messages.
- Disk or volume encryption is not field encryption: it does not protect against SQL access, a leaked dump or an admin query.
- Encrypted columns are not used in `WHERE`, `ORDER BY`, joins or unique indexes (`security/personal-data.md` keyed hash for lookup).

### Standard — adds

- `DataKeys(Id, TenantId, WrappedKey, Status, CreatedAt, RetiredAt)`: the data key is wrapped (AES-GCM or KMS `Encrypt`) by the master key; unwrapped keys are cached in memory for minutes, never written anywhere.
- Rotation: create a new active data key; new writes use it; a job re-encrypts rows still on old key ids in batches of 1,000 by keyset on `Id`, each batch its own short transaction; the old key moves to `Retired` only when no value in any encrypted column still starts with its id (`LIKE '<old key id>.%'` returns zero rows).
- Re-encryption is a conditional update (`WHERE "Id" = $1 AND "NationalIdEnc" = <old ciphertext>`), so a user's edit made during the job is never overwritten.
- Master key rotation re-wraps data keys only (a few rows), not the data.
- Retired keys are kept (wrapped) as long as backups that use them are retained (`devops/backups-restore.md`); a restore must still decrypt.
- Rotate a data key yearly and after any suspected exposure; GCM with random nonces stays safe well below 2^32 encryptions per key, so high-volume tables rotate by count too.

### Advanced — adds

- Master key in a KMS (AWS KMS, GCP KMS, Vault transit); unwrap calls audited by the KMS.
- Tenant offboarding destroys the tenant's data keys after the export window (`domains/saas/tenant-offboarding.md`): rows and backups become unreadable without touching them.
- Per-key usage metrics (encrypts, decrypts, failures) with an alert on decrypt failures.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Attacker with SQL write access copies tenant A's encrypted national ID into tenant B's row | AAD mismatch → `500 DATA_DECRYPT_FAILED` and a security event; the value is never shown to B |
| Cross-tenant: a bug loads tenant B's data key for tenant A's row | Key id belongs to another tenant → refused before decrypting; AAD would fail anyway |
| Ciphertext truncated, tag shortened, or one byte changed | Nonce must be 12 bytes and tag 16 bytes, then the GCM tag check fails → `500 DATA_DECRYPT_FAILED`; no partial plaintext |
| Old key removed from config while rows still use it | Prevented by the retire check; if it happens, decrypts fail loudly and the alert fires; restore the wrapped key |
| Restore of a 6-month-old backup after rotation | Retired keys are still present (wrapped) and decrypt the restored rows |
| Twice / parallel: the rotation job and a user edit touch the same row | The job's conditional update on the old ciphertext matches nothing and skips; the user's new value (new key) stays |
| Rotation job crashes halfway | Each batch committed independently; rerun continues from rows still on the old key id; no row is left half-written |
| Data at 100×: 50M encrypted rows to rotate | Keyset batches of 1,000 on the primary key, throttled (e.g. 200 batches/minute), off-peak Cairo hours; never one transaction or `OFFSET` paging |
| Key rotation for the keyed lookup hash | A second hash column is filled by the job; lookups use both until backfilled, then the old column is dropped |
| Leaked master key | New master key, re-wrap every data key, then rotate data keys whose wrapped form may have been read |
| Input to encrypt longer than the column's bound (national ID of 500 characters) | `400` at the edge validation; nothing is encrypted or stored |

## Example — Standard, Bun + Drizzle

```ts
const MasterKey = Buffer.from(Config.MasterKey, "base64")
const KeyCache = new Map<string, { Key: Buffer; At: number }>()

function Seal(Key: Buffer, Plain: Buffer, Aad: string) {
  const Nonce = randomBytes(12)
  const Cipher = createCipheriv("aes-256-gcm", Key, Nonce).setAAD(Buffer.from(Aad))
  const Body = Buffer.concat([Cipher.update(Plain), Cipher.final()])
  return [Nonce, Cipher.getAuthTag(), Body].map((B) => B.toString("base64url")).join(".")
}

function Open(Key: Buffer, Sealed: string, Aad: string) {
  const [Nonce, Tag, Body] = Sealed.split(".").map((P) => Buffer.from(P, "base64url"))
  if (Nonce?.length !== 12 || Tag?.length !== 16 || !Body) throw new Error("SEALED_FORMAT")
  const Decipher = createDecipheriv("aes-256-gcm", Key, Nonce).setAAD(Buffer.from(Aad)).setAuthTag(Tag)
  return Buffer.concat([Decipher.update(Body), Decipher.final()])
}

async function DataKey(TenantId: string, KeyId: string) {
  const CacheKey = `${TenantId}:${KeyId}`
  const Hit = KeyCache.get(CacheKey)
  if (Hit && Date.now() - Hit.At < 5 * 60_000) return Hit.Key
  const [Row] = await db.select({ Wrapped: DataKeys.WrappedKey }).from(DataKeys)
    .where(and(eq(DataKeys.Id, KeyId), eq(DataKeys.TenantId, TenantId)))
  if (!Row) throw new AppError("DATA_DECRYPT_FAILED", 500)
  const Key = Open(MasterKey, Row.Wrapped, `DataKey|${TenantId}|${KeyId}`)
  KeyCache.set(CacheKey, { Key, At: Date.now() })
  return Key
}

export async function EncryptField(TenantId: string, Field: string, RowId: string, Plain: string) {
  const KeyId = await ActiveKeyId(TenantId)
  return `${KeyId}.${Seal(await DataKey(TenantId, KeyId), Buffer.from(Plain), `${TenantId}|${Field}|${RowId}`)}`
}

export async function DecryptField(TenantId: string, Field: string, RowId: string, Stored: string) {
  const Dot = Stored.indexOf(".")
  try {
    return Open(await DataKey(TenantId, Stored.slice(0, Dot)), Stored.slice(Dot + 1), `${TenantId}|${Field}|${RowId}`).toString()
  } catch {
    await LogSecurityEventSystem("Data.DecryptFailed", { TenantId, Field, RowId })
    throw new AppError("DATA_DECRYPT_FAILED", 500)
  }
}
```

`Field` is `"Table.Column"` (`"Employees.NationalIdEnc"`). The cache key includes the tenant, so a key id from another tenant is never served from memory; the 16-byte tag check stops truncated-tag forgeries, which `setAuthTag` alone accepts. The rotation job selects `Id` and the ciphertext where the key id prefix is old, decrypts, encrypts with the active key, and updates with `WHERE "Id" = $1 AND "TenantId" = $2 AND "NationalIdEnc" = $3`.

Other stacks: AWS Encryption SDK or Google Tink implement the same envelope and AAD pattern and are preferred where the team already uses that cloud; Laravel's `Crypt` has no AAD: add the row binding yourself or use Tink.

## Verify

- [ ] `[M]` Encrypting the same value twice gives different ciphertexts.
- [ ] `[M]` Copying an encrypted value to another row and reading it returns 500 and writes a security event.
- [ ] `[M]` `grep -rn "pgp_sym_encrypt\|encrypt(" migrations/ src/` shows no key inside SQL.
- [ ] `[S]` After rotation, `SELECT count(*) … WHERE "NationalIdEnc" LIKE '<old key id>.%'` is 0 before the key is retired.
- [ ] `[S]` Editing a row while the rotation job runs keeps the edit.
- [ ] `[A]` After offboarding, the tenant's rows in a restored backup do not decrypt.

## Pitfalls

- **No AAD** → ciphertexts swap between rows and tenants unnoticed → bind to tenant, column, row.
- **Fixed or counter nonce across restarts** → nonce reuse breaks GCM → random 12 bytes each time.
- **Retiring a key on a date, not on a count of zero** → unreadable rows → retire check.
- **Re-encrypting in one transaction** → hours of locks and a huge WAL → keyset batches.

## Related

`security/personal-data.md` · `security/secrets.md` · `devops/backups-restore.md` · `domains/saas/tenant-offboarding.md` · `backend/reliability/background-jobs.md`
