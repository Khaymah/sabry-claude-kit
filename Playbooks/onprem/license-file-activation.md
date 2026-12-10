# License file and activation

- **Situation:** "how do we license an on-prem install", "client installed it, how do they activate", "offline license", "bind the license to one server", "renew the license without internet", "tool to issue licenses".
- **Skip when:** SaaS only (the plan lives in our database); the product is unlicensed and sold as a one-off custom build (the contract is the control).
- **Decision:** a license is a JSON payload signed with Ed25519; the private key lives only on the vendor's offline licensing machine and the public key is compiled into the binary, so verification needs no network. The license is bound to an `InstanceId` (random UUID generated at install, stored in the database and the data dir), not to a hardware fingerprint. Activation is: `<product>ctl license request` prints the `InstanceId` and the `InstancePublicKey` (the key pair `secrets/instance.key` is generated at install) → we record both in the vendor ledger and issue a license → the admin uploads it in the UI or runs `<product>ctl license install`. A license is `Perpetual` (`ExpiresAt` null, never expires; `SupportUntil` only gates updates and support) or `Subscription` (`ExpiresAt` drives `Valid`, `Expiring`, `Grace`, `Expired`). Enforcement behaviour is in `onprem/license-enforcement.md`.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One or two clients, issued by hand with a script, one license per install |
| Standard | Several clients, modules sold separately, yearly renewals: issuing CLI with a ledger, `Licenses` history table, upload in UI and `ctl` |
| Advanced | Dozens of installs, resellers, or hardware binding: ADR first (a second environment is just a second license with `Environment: Staging`) |

## Rules

### Minimum — always, never cut

- Signed bytes are the exact `Payload` string (base64 of the JSON), never a re-serialised object; the file is `{ "Payload": "...", "Signature": "...", "KeyId": "v1" }`.
- Private key never in the repo, the release bundle, CI or the client machine; it sits on an offline machine with an encrypted backup (`security/secrets.md`).
- The public key is a constant in the binary with a `KeyId`; a license with an unknown `KeyId` is rejected so keys can rotate.
- Payload fields: `LicenseId`, `Type` (`Perpetual|Subscription`), `Customer`, `InstanceId`, `InstancePublicKey`, `Environment` (`Production|Staging`), `Edition` (`Standard|Enterprise`), `Modules[]`, `Seats`, `IssuedAt`, `ExpiresAt`, `SupportUntil`; parsed by a strict Zod schema, unknown fields rejected. `Perpetual` requires `ExpiresAt: null`; `Subscription` requires a date. `DeployMode` is a boot value and is not in the license.
- Perpetual never expires: `SupportUntil` only blocks bundles built after it (`SUPPORT_EXPIRED`) and support. Never set `ExpiresAt` = `SupportUntil` for a perpetual license.
- Module names in `Modules[]` match `^[a-z][a-z0-9_]{1,40}$` (`onprem/module-system.md`).
- `InstanceId` mismatch → `409 LICENSE_INSTANCE_MISMATCH`; bad signature, malformed JSON (outer file or payload) or schema → `400 LICENSE_INVALID`; the old license stays active on any failure.
- Upload requires an admin role and is written to the audit log (`security/tamper-evident-audit.md`).

### Standard — adds

- `InstanceId` and the `instance.key` pair are created once by `<product>ctl install`; `<product>ctl license request` prints `InstanceId` plus `InstancePublicKey` so the ledger holds the key that verifies usage reports (`onprem/seats-usage-reporting.md`). `InstanceId` is written to `SystemSettings` and to `/var/lib/<product>/instance.id` (mode 0640, owner the service user); on boot a mismatch between the two stops the licensed modules and raises a banner, never a crash.
- Restore on a new server keeps the `InstanceId` (it travels in the backup); a deliberate move or clone is a re-issue by us, free, logged in the ledger.
- `Licenses (Id, LicenseId, InstanceId, Payload, Signature, Type, IssuedAt, ExpiresAt, InstalledAt, InstalledBy, IsActive)` keeps every installed file; exactly one row is active (partial unique index on `IsActive`).
- Installing a subscription license with `ExpiresAt` earlier than the active one needs `--force` and is audited; installing the same `LicenseId` twice is a no-op.
- Renewal offline: client sends the `InstanceId` (from `ctl license request`) plus the usage report (`onprem/seats-usage-reporting.md`) by email, we return a new file; no connection from the client is needed at any step.
- Vendor tool `licensectl` (our machine only): `issue`, `list`, `revoke-note`, `reissue`; every issued license is appended to a ledger (`Ledger/Licenses.jsonl` plus the signed payload) committed to a private repo.
- Support asks for the `InstanceId`, never for the license file's signature or any key.

### Advanced — adds

- A staging install per client at a lower price: its own `InstanceId` and its own license with `Environment: "Staging"`; `Edition` stays `Standard|Enterprise`.
- Optional hardware binding only when the contract needs it: add `MachineHint` (hash of `/etc/machine-id` plus the first MAC), warn-only on mismatch, never a block (`onprem/license-enforcement.md`).
- Two public keys shipped (`v1`, `v2`) so a key rotation needs no emergency release; the offline machine signs with `v2` after the cut-over date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client reinstalls from scratch on the same server | New `InstanceId`; old license rejected with `LICENSE_INSTANCE_MISMATCH`; we reissue against the new id |
| VM cloned for testing | Same `InstanceId` in two places; allowed technically, contract and ledger cover it; the clone never sees a second license |
| Server migrated by restore | `InstanceId` comes back with the DB; license keeps working |
| License file edited by hand (one digit of `Seats`) | Signature fails: `400 LICENSE_INVALID`, active license untouched |
| File uploaded with wrong line endings or a BOM | Payload is compared as bytes after base64, not text; works |
| Data at 100×: 500 installs, 4,000 licenses issued | Ledger is append-only JSONL, listed by `jq`; install side verifies one 1 KB file in under 1 ms |
| Twice / in parallel: two admins upload at once | The activation runs in one transaction under `pg_advisory_xact_lock(hashtext('license'))` (works on the first install, when no row exists); one wins, the other sees the same `LicenseId` and no-ops |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"

const SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex")
const PublicKeys: Record<string, string> = { v1: "<base64 raw 32-byte public key>" }

export const LicenseSchema = z.object({
  LicenseId: z.string().uuid(),
  Customer: z.string().min(1).max(200),
  InstanceId: z.string().uuid(),
  InstancePublicKey: z.string().max(100),
  Environment: z.enum(["Production", "Staging"]),
  Type: z.enum(["Perpetual", "Subscription"]),
  Modules: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,40}$/)).max(50),
  Seats: z.number().int().min(1).max(100000),
  IssuedAt: z.string().datetime(),
  ExpiresAt: z.string().datetime().nullable(),
  SupportUntil: z.string().datetime(),
  Edition: z.enum(["Standard", "Enterprise"]),
}).strict().refine((L) => (L.Type === "Perpetual") === (L.ExpiresAt === null))

const SafeJson = (Text: string) => {
  try { return JSON.parse(Text) } catch { throw new AppError("LICENSE_INVALID", 400) }
}

const FileSchema = z.object({ Payload: z.string().max(20000), Signature: z.string().max(200), KeyId: z.string().max(10) }).strict()

export function ParseLicense(Raw: string, InstanceId: string) {
  const File = FileSchema.safeParse(SafeJson(Raw))
  const Raw32 = File.success ? PublicKeys[File.data.KeyId] : undefined
  if (!File.success || !Raw32) throw new AppError("LICENSE_INVALID", 400)
  const Key = createPublicKey({ key: Buffer.concat([SpkiPrefix, Buffer.from(Raw32, "base64")]), format: "der", type: "spki" })
  const Ok = verify(null, Buffer.from(File.data.Payload, "base64"), Key, Buffer.from(File.data.Signature, "base64"))
  const Body = Ok ? LicenseSchema.safeParse(SafeJson(Buffer.from(File.data.Payload, "base64").toString("utf8"))) : null
  if (!Body?.success) throw new AppError("LICENSE_INVALID", 400)
  if (Body.data.InstanceId !== InstanceId) throw new AppError("LICENSE_INSTANCE_MISMATCH", 409)
  return { License: Body.data, File: File.data }
}

export async function InstallLicense(Raw: string, UserId: string) {
  return db.transaction(async (Tx) => {
    const { InstanceId } = await GetInstance(Tx)
    const { License, File } = ParseLicense(Raw, InstanceId)
    await Tx.execute(sql`select pg_advisory_xact_lock(hashtext('license'))`)
    const [Active] = await Tx.select().from(Licenses).where(eq(Licenses.IsActive, true))
    if (Active?.LicenseId === License.LicenseId) return Active
    await Tx.update(Licenses).set({ IsActive: false }).where(eq(Licenses.IsActive, true))
    const [Row] = await Tx.insert(Licenses).values({ LicenseId: License.LicenseId, InstanceId, Payload: File.Payload, Signature: File.Signature, Type: License.Type, IssuedAt: new Date(License.IssuedAt), ExpiresAt: License.ExpiresAt ? new Date(License.ExpiresAt) : null, InstalledBy: UserId, IsActive: true }).returning()
    return Row
  })
}
```

Vendor side signs with `sign(null, Buffer.from(PayloadBase64, "base64"), PrivateKey)` from the same module and appends to the ledger. Bun supports the same `node:crypto` Ed25519 calls.

## Verify

- [ ] `[M]` Changing one byte of `Payload` returns `400 LICENSE_INVALID` and the active license stays.
- [ ] `[M]` `grep -rn "BEGIN PRIVATE KEY" release/ Src/` finds nothing; the binary contains only the public key.
- [ ] `[M]` A file that is not JSON, or a payload that is not JSON, returns `400 LICENSE_INVALID`, never `500`.
- [ ] `[M]` A `Perpetual` license with `ExpiresAt` set, or a `Subscription` with null, is rejected `400 LICENSE_INVALID`.
- [ ] `[S]` `ctl license request` prints `InstanceId` and `InstancePublicKey`; the first two parallel installs on an empty `Licenses` table leave one active row.
- [ ] `[S]` A license for another `InstanceId` returns `409 LICENSE_INSTANCE_MISMATCH`.
- [ ] `[S]` Restoring a backup on a new server keeps the license valid; `Licenses` has one active row.
- [ ] `[S]` `licensectl issue` adds a ledger line; re-running with the same input does not duplicate it.
- [ ] `[A]` A license signed with `KeyId: "v2"` verifies after the second key ships; unknown `KeyId` is rejected.

## Pitfalls

- **Signing `JSON.stringify(obj)` and verifying a re-serialised object** → key order or spacing breaks valid licenses → sign and verify the stored base64 bytes.
- **Hardware fingerprint as the default binding** → a NIC or VM change locks a paying client out → random `InstanceId`, hardware only as a warning.
- **Private key on the build server "for convenience"** → one CI leak lets anyone mint licenses → offline machine only.
- **Overwriting the license row on renewal** → no history for disputes → insert a new row, flip `IsActive`.
- **Setting `ExpiresAt` = `SupportUntil` for a perpetual license** → the modules go read-only when the AMC lapses, against the contract → `Type: Perpetual`, `ExpiresAt: null`; `SupportUntil` gates updates only.
- **`SELECT ... FOR UPDATE` on the active row** → no row on the first install, so two uploads race → advisory transaction lock.
- **Skipping the Zod schema because the signature passed** → a signed but malformed file crashes boot → parse strictly after verifying.

## Related

`onprem/license-enforcement.md` · `onprem/seats-usage-reporting.md` · `onprem/config-first-run.md` · `onprem/release-bundle-installer.md` · `onprem/air-gapped-offline.md` · `security/secrets.md` · `security/tamper-evident-audit.md` · `devops/backups-restore.md`
