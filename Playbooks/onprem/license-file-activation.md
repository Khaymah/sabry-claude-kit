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
- Public keys are a build-time constant (`bun build --define BUILD_PUBLIC_KEYS=...`) exposed as an exported `Map` keyed by `KeyId`, so tests inject their own key; a `KeyId` not in the map (including `toString`, `__proto__`) is rejected so keys can rotate.
- Payload fields: `LicenseId`, `Type` (`Perpetual|Subscription`), `Customer`, `InstanceId`, `InstancePublicKey`, `Environment` (`Production|Staging`), `Edition` (`Standard|Enterprise`), `Modules[]`, `Seats`, `IssuedAt`, `ExpiresAt`, `SupportUntil`; parsed by a strict Zod schema, unknown fields rejected; timestamps are UTC ISO with `Z` and offsets (`+02:00`) are rejected. `ParseLicense` returns them as `Date`. `Perpetual` requires `ExpiresAt: null`; `Subscription` requires a date. `DeployMode` is a boot value and is not in the license.
- Perpetual never expires: `SupportUntil` only blocks bundles built after it (`SUPPORT_EXPIRED`) and support. Never set `ExpiresAt` = `SupportUntil` for a perpetual license.
- Module names in `Modules[]` match `^[a-z][a-z0-9_]{1,40}$` (`onprem/module-system.md`).
- `InstanceId`, `InstancePublicKey` or `Environment` differing from the local instance → `400 LICENSE_INSTANCE_MISMATCH`; bad signature, unknown `KeyId`, malformed JSON (outer file or payload) or schema → `400 LICENSE_INVALID`; the old license stays active on any failure. A leading BOM on the outer file is stripped before parsing.
- Upload requires an admin role and is written to the audit log (`security/tamper-evident-audit.md`).

### Standard — adds

- `InstanceId` and the `instance.key` pair are created once by `<product>ctl install`; `<product>ctl license request` prints `InstanceId` plus `InstancePublicKey` so the ledger holds the key that verifies usage reports (`onprem/seats-usage-reporting.md`). `InstanceId` is written to `SystemSettings` and to `/var/lib/<product>/instance.id` (mode 0640, owner the service user); on boot a mismatch between the two stops the licensed modules and raises a banner, never a crash.
- Restore on a new server keeps the `InstanceId` (it travels in the backup); a deliberate move or clone is a re-issue by us, free, logged in the ledger.
- `Licenses (Id, LicenseId, InstanceId, Payload, Signature, Type, IssuedAt, ExpiresAt, InstalledAt, InstalledBy, IsActive)` keeps every installed file; exactly one row is active (partial unique index on `IsActive`), and `LicenseId` has a unique index.
- A `LicenseId` already installed → `409 LICENSE_ALREADY_INSTALLED` (the active one) or `409 LICENSE_SUPERSEDED` (an older, inactive one). An `ExpiresAt` earlier than the active license's → `409 LICENSE_OLDER_EXPIRY` unless `--force` (UI: explicit confirm), audited.
- Renewal offline: client sends the `InstanceId` (from `ctl license request`) plus the usage report (`onprem/seats-usage-reporting.md`) by email, we return a new file; no connection from the client is needed at any step.
- Vendor tool `licensectl` (our machine only): `issue`, `list`, `revoke-note`, `reissue`; it emits UTC `Z` timestamps and a random UUID `LicenseId`; every issued license is appended to a ledger (`Ledger/Licenses.jsonl` plus the signed payload) committed to a private repo.
- Support asks for the `InstanceId`, never for the license file's signature or any key.

### Advanced — adds

- A staging install per client at a lower price: its own `InstanceId` and its own license with `Environment: "Staging"`; `Edition` stays `Standard|Enterprise`.
- Optional hardware binding only when the contract needs it: add `MachineHint` (hash of `/etc/machine-id` plus the first MAC), warn-only on mismatch, never a block (`onprem/license-enforcement.md`).
- Two public keys shipped (`v1`, `v2`) so a key rotation needs no emergency release; the offline machine signs with `v2` after the cut-over date.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client reinstalls from scratch on the same server | New `InstanceId`; old license rejected with `400 LICENSE_INSTANCE_MISMATCH`; we reissue against the new id |
| VM cloned for testing | Same `InstanceId` in two places; allowed technically, contract and ledger cover it; the clone never sees a second license |
| Server migrated by restore | `InstanceId` comes back with the DB; license keeps working |
| License file edited by hand (one digit of `Seats`) | Signature fails: `400 LICENSE_INVALID`, active license untouched |
| File uploaded with CRLF line endings or a BOM | The leading U+FEFF is stripped from the outer file before parsing; `Payload` is base64 and verified as bytes, so line endings never matter; works |
| `KeyId` is `toString` or `__proto__` | `400 LICENSE_INVALID`; the key lookup is a `Map`, never a plain object |
| Same file uploaded again, or an older file after a renewal | `409 LICENSE_ALREADY_INSTALLED` / `409 LICENSE_SUPERSEDED`; a renewal with an earlier `ExpiresAt` needs `--force` |
| Data at 100×: 500 installs, 4,000 licenses issued | Ledger is append-only JSONL, listed by `jq`; install side verifies one 1 KB file in under 1 ms |
| Twice / in parallel: two admins upload at once | The activation runs in one transaction under `pg_advisory_xact_lock(hashtext('license'))` (works on the first install, when no row exists); one wins, the other gets `409 LICENSE_ALREADY_INSTALLED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { createPublicKey, verify } from "node:crypto"
import { z } from "zod"

declare const BUILD_PUBLIC_KEYS: Record<string, string>

const SpkiPrefix = Buffer.from("302a300506032b6570032100", "hex")
export const PublicKeys = new Map<string, string>(Object.entries(BUILD_PUBLIC_KEYS))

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

type TWire = z.infer<typeof LicenseSchema>
export type TLicense = Omit<TWire, "IssuedAt" | "ExpiresAt" | "SupportUntil"> & { IssuedAt: Date; ExpiresAt: Date | null; SupportUntil: Date }
export type TLocalInstance = { InstanceId: string; InstancePublicKey: string; Environment: "Production" | "Staging" }

const SafeJson = (Text: string) => {
  try { return JSON.parse(Text) } catch { throw new AppError("LICENSE_INVALID", 400) }
}

const FileSchema = z.object({ Payload: z.string().max(20000), Signature: z.string().max(200), KeyId: z.string().max(10) }).strict()

export function ParseLicense(Raw: string, Local: TLocalInstance) {
  const File = FileSchema.safeParse(SafeJson(Raw.replace(/^\uFEFF/, "")))
  const Raw32 = File.success ? PublicKeys.get(File.data.KeyId) : undefined
  if (!File.success || !Raw32) throw new AppError("LICENSE_INVALID", 400)
  const Key = createPublicKey({ key: Buffer.concat([SpkiPrefix, Buffer.from(Raw32, "base64")]), format: "der", type: "spki" })
  const Ok = verify(null, Buffer.from(File.data.Payload, "base64"), Key, Buffer.from(File.data.Signature, "base64"))
  const Body = Ok ? LicenseSchema.safeParse(SafeJson(Buffer.from(File.data.Payload, "base64").toString("utf8"))) : null
  if (!Body?.success) throw new AppError("LICENSE_INVALID", 400)
  const W = Body.data
  if (W.InstanceId !== Local.InstanceId || W.InstancePublicKey !== Local.InstancePublicKey || W.Environment !== Local.Environment) throw new AppError("LICENSE_INSTANCE_MISMATCH", 400)
  const License: TLicense = { ...W, IssuedAt: new Date(W.IssuedAt), ExpiresAt: W.ExpiresAt ? new Date(W.ExpiresAt) : null, SupportUntil: new Date(W.SupportUntil) }
  return { License, File: File.data }
}

export async function InstallLicense(Raw: string, UserId: string, Force = false) {
  return db.transaction(async (Tx) => {
    const Local = await GetInstance(Tx)
    const { License, File } = ParseLicense(Raw, Local)
    await Tx.execute(sql`select pg_advisory_xact_lock(hashtext('license'))`)
    const [Seen] = await Tx.select().from(Licenses).where(eq(Licenses.LicenseId, License.LicenseId))
    if (Seen) throw new AppError(Seen.IsActive ? "LICENSE_ALREADY_INSTALLED" : "LICENSE_SUPERSEDED", 409)
    const [Active] = await Tx.select().from(Licenses).where(eq(Licenses.IsActive, true))
    if (!Force && Active?.ExpiresAt && License.ExpiresAt && License.ExpiresAt < Active.ExpiresAt) throw new AppError("LICENSE_OLDER_EXPIRY", 409)
    await Tx.update(Licenses).set({ IsActive: false }).where(eq(Licenses.IsActive, true))
    const [Row] = await Tx.insert(Licenses).values({ LicenseId: License.LicenseId, InstanceId: Local.InstanceId, Payload: File.Payload, Signature: File.Signature, Type: License.Type, IssuedAt: License.IssuedAt, ExpiresAt: License.ExpiresAt, InstalledBy: UserId, IsActive: true }).returning()
    return Row
  })
}
```

Vendor side signs with `sign(null, Buffer.from(PayloadBase64, "base64"), PrivateKey)` from the same module and appends to the ledger. Bun supports the same `node:crypto` Ed25519 calls.

## Verify

- [ ] `[M]` Changing one byte of `Payload` returns `400 LICENSE_INVALID` and the active license stays; `KeyId: "toString"` returns the same.
- [ ] `[M]` A file with a leading BOM installs; a timestamp with a `+02:00` offset returns `400 LICENSE_INVALID`.
- [ ] `[M]` `grep -rn "BEGIN PRIVATE KEY" release/ Src/` finds nothing; the binary contains only the public key.
- [ ] `[M]` A file that is not JSON, or a payload that is not JSON, returns `400 LICENSE_INVALID`, never `500`.
- [ ] `[M]` A `Perpetual` license with `ExpiresAt` set, or a `Subscription` with null, is rejected `400 LICENSE_INVALID`.
- [ ] `[S]` `ctl license request` prints `InstanceId` and `InstancePublicKey`; the first two parallel installs on an empty `Licenses` table leave one active row.
- [ ] `[S]` A license for another `InstanceId`, `InstancePublicKey` or `Environment` returns `400 LICENSE_INSTANCE_MISMATCH`.
- [ ] `[S]` Installing the active file again returns `409 LICENSE_ALREADY_INSTALLED`, an older one `409 LICENSE_SUPERSEDED`, an earlier `ExpiresAt` `409 LICENSE_OLDER_EXPIRY` (installs with `--force`).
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
