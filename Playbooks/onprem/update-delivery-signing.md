# Update delivery and signing

- **Situation:** "how does the client get the new version", "can the server check for updates", "someone could swap the bundle", rotating our signing key, a client on an air-gapped network, "auto-update at night", a downgrade to an old vulnerable version.
- **Skip when:** the license file's own signature (`onprem/license-file-activation.md`); building the tarball (`onprem/release-bundle-installer.md`); a hosted product that deploys itself (`devops/deploy-zero-downtime.md`).
- **Decision:** the offline signed bundle is the only way code arrives; an optional, opt-in online check only returns metadata (`GET updates.<vendor>/v1/latest`), and the download is still the same signed bundle, fetched through the portal or by the admin. `manifest.json` carries the sha256 of every file and is signed with Ed25519; the **installed** `<product>ctl` verifies before extracting anything and refuses unsigned, tampered and older bundles. The first install has no installed ctl, so its trust is out-of-band: the admin checks the signature against our public key published outside the bundle. Nothing is ever applied automatically by default. Key names, URLs and windows are defaults when the project has none; verify-before-extract and no silent apply are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Bundle delivered by hand (portal download, email link, USB); signature and checksum verified; no phone-home |
| Standard | Several clients: optional update check, per-license portal, key rotation with two trusted keys, scheduled apply by the admin |
| Advanced | Regulated clients or many installs: HSM or offline signing machine, signed release metadata with expiry, mirror inside the client network |

## Rules

### Minimum — always, never cut

- The private signing key is never in CI secrets, the repo or the bundle; it lives on the owner's machine or hardware key. CI produces an unsigned payload; the manual sign step signs `manifest.json` and produces the final `<product>-<version>-linux-x64.tar.gz` with `manifest.json` and `manifest.json.sig` as its first two entries (`security/secrets.md`).
- `manifest.json` lists every file with its sha256 and size; `manifest.json.sig` is the Ed25519 signature over the exact bytes of `manifest.json`. Files not listed in the manifest are an error, except `manifest.json` and `manifest.json.sig` themselves. The manifest key is `MinCoreUpgradeFrom` (PascalCase).
- Upgrades are verified by the installed `<product>ctl` (the one `current` points at), never by the binary inside the new bundle. Order: read the first two tar entries (`manifest.json`, `.sig`), verify with a trusted public key, check the disk rule from the manifest sizes, stream the tarball to a staging directory, hash each file against the manifest, and only then touch `/opt/<product>/releases/`. A failure deletes the staging directory and exits non-zero with the reason.
- First install: the installer comes from the bundle, so the admin first verifies `manifest.json.sig` against our public key published out of band (fingerprint in the handover docs, `onprem/release-bundle-installer.md`). We state plainly that first-install trust is out-of-band; the compiled-in keys protect every later upgrade.
- The public keys are compiled into `<product>ctl`, never read from the bundle or from a config file the admin edits.
- Refuse an unsigned bundle, a bad signature (`BUNDLE_SIGNATURE_INVALID`), an unlisted or altered file (`BUNDLE_HASH_MISMATCH`), a manifest `product` that is not this product, and a version lower than the one `current` points at, or equal to it without `--reinstall` (`409 DOWNGRADE_REFUSED`; `--reinstall` re-applies the same version and never allows a lower one); a bundle built after the license `SupportUntil` (`SUPPORT_EXPIRED`); a rollback uses the already-installed previous release (`onprem/upgrade-migrations-rollback.md`), not an older bundle.
- No update is applied without an admin running the command or approving a scheduled run; the server never installs by itself.
- The tarball is never extracted with paths from the archive trusted blindly: reject `..`, absolute paths and symlinks pointing outside the staging directory.

### Standard — adds

- Two trusted public keys in the binary (`Current`, `Next`); rotation: ship a release signed with `Current` that adds `Next` as trusted, wait until supported lines carry both, then sign with `Next` and drop the old key in the following MAJOR. A compromised key is replaced by an out-of-band hotfix bundle and a notice to every client.
- The optional online check is off by default; an admin turns it on in `SystemSettings` (`Updates.CheckEnabled`, `Updates.Channel`). The check is `GET https://updates.<vendor>/v1/latest?channel=lts&license=<LicenseId>` once a day with a 10 s timeout, sending only `LicenseId`, `InstanceId`, channel and current version; the answer is `{ Version, ReleasedAt, Notes, Sha256, DownloadUrl }`. A failed check is logged at `info` and never blocks anything.
- The check shows "version 4.2.1 available" in the admin console; it never downloads without a click. `DownloadUrl` is a signed, expiring (15 minutes) portal link bound to the license and returns the same bundle everyone gets, so the signature check does not depend on the channel.
- The portal shows each customer only the lines their license and contract allow (`Edition`, `SupportUntil`); after `SupportUntil` there are no updates and no fixes, and a bundle built after it is refused with `SUPPORT_EXPIRED`; a lapsed client gets one notice per critical CVE and the product keeps running.
- Scheduling: `<product>ctl upgrade <bundle> --at "2026-12-18 02:00"` stages and verifies now and applies at that time through a systemd timer; the admin can cancel it, and a preflight failure at that time aborts instead of continuing.
- Every verify, apply and refusal writes a row to the audit log (`security/tamper-evident-audit.md`) with the version, key id and outcome.

### Advanced — adds

- Signing is done on an offline machine or a hardware key; the release metadata also carries `ExpiresAt` so a stale manifest is refused.
- A client-side mirror (an Nginx directory the client controls) serves the same signed bundles to several installations; the signature, not the mirror, is the trust.
- The check answer is signed too, so an intercepted metadata response cannot announce a fake version.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Same version bundle with `--reinstall` | Allowed after full verification; without the flag, `DOWNGRADE_REFUSED` |
| `releases/<version>` exists and differs from the bundle, no `--reinstall` | `RELEASE_DIR_CONFLICT`; nothing changed |
| First install of a bundle swapped in transit | Its own check passes (it carries its key); the admin's out-of-band signature check against our published key fails it |
| Air-gapped client | Bundle carried by USB; verify works fully offline; the update check is never needed |
| One file flipped in the tarball | Hash mismatch at staging; nothing in `/opt/<product>/releases/`, error names the file |
| Bundle signed with the old key after rotation | Accepted while that key is trusted; refused once removed, with a message to fetch the new bundle |
| Client asks for auto-update | Offer the scheduled apply with a maintenance window; never an unattended install without a backup step |
| Update server unreachable | Check logs `info`, the product runs normally; no retry storm (once a day plus jitter of 60 minutes) |
| Data at 100× (2,000 installations checking daily) | The `latest` endpoint is a static JSON per channel behind a CDN or Nginx cache (60 s); the server never queries a DB per check, and license validity is checked at download only |
| Twice / parallel: two admins run `upgrade` at once | `flock -n -E 75 /run/<product>/ops.lock`; the second exits `75` (`UPGRADE_IN_PROGRESS`) |

## Example — Standard, Bun

```ts
import { createPublicKey, verify, createHash } from "node:crypto"

import { TrustedPublicKeys } from "./trusted-keys.generated"

const TrustedKeys = TrustedPublicKeys.map((K) => createPublicKey(K))

export async function VerifyBundleManifest(ManifestBytes: Uint8Array, Signature: Uint8Array, CurrentVersion: string, Reinstall = false) {
  const Ok = TrustedKeys.some((Key) => verify(null, ManifestBytes, Key, Signature))
  if (!Ok) throw new AppError("BUNDLE_SIGNATURE_INVALID", 400)
  const Manifest = JSON.parse(new TextDecoder().decode(ManifestBytes)) as TManifest
  if (Manifest.Product !== ProductName) throw new AppError("BUNDLE_WRONG_PRODUCT", 400)
  const Cmp = CompareVersions(Manifest.Version, CurrentVersion)
  if (Cmp < 0 || (Cmp === 0 && !Reinstall)) throw new AppError("DOWNGRADE_REFUSED", 409)
  return Manifest
}

export async function VerifyFile(Path: string, Entry: { Sha256: string; Size: number }) {
  const File = Bun.file(Path)
  if (File.size !== Entry.Size) throw new AppError("BUNDLE_HASH_MISMATCH", 400, [{ Field: Path, Code: "size" }])
  const Hash = createHash("sha256").update(new Uint8Array(await File.arrayBuffer())).digest("hex")
  if (Hash !== Entry.Sha256) throw new AppError("BUNDLE_HASH_MISMATCH", 400, [{ Field: Path, Code: "sha256" }])
}
```

`CurrentVersion` is `basename(realpath("/opt/<product>/current"))`, not the running binary's `BuildInfo`. Signing is `bun sign-release.ts` on the owner's machine: `crypto.sign(null, ManifestBytes, PrivateKey)` written to `manifest.json.sig`, then the tarball is written with those two files first. Large files are hashed by streaming in the real command; the snippet shows the check, not the buffering.

## Verify

- [ ] `[M]` Flip one byte in any bundle file: `<product>ctl upgrade` fails before `/opt/<product>/releases/` changes.
- [ ] `[M]` Remove `manifest.json.sig`, or sign with a different key: refused with `BUNDLE_SIGNATURE_INVALID`.
- [ ] `[M]` Upgrade to an older version returns `DOWNGRADE_REFUSED`; the installed version needs `--reinstall`.
- [ ] `[S]` With `Next` only trusted and a bundle signed by `Current`, the result matches the rotation plan; both keys work during the overlap.
- [ ] `[S]` With `Updates.CheckEnabled` false, `ss -tnp` shows no connection to `updates.<vendor>`.
- [ ] `[A]` A manifest past `ExpiresAt` is refused.

## Pitfalls

- **Signing key in CI secrets** → a leaked pipeline signs a backdoor for every client → manual signing on the owner's machine.
- **Verifying after extracting** → a tampered file already ran or overwrote a path → stage, hash, then move.
- **Verifying an upgrade with the new bundle's own binary** → a forged bundle vouches for itself → the installed ctl verifies.
- **Trusting a key shipped inside the bundle** → the attacker ships their own → keys compiled into `<product>ctl`.
- **Update check that sends data or blocks start** → client security review fails, outages follow → minimal fields, opt-in, failure ignored.
- **Auto-apply at night** → a failed migration on a Friday with nobody around → admin-scheduled windows only.

## Related

`onprem/versioning-release-channels.md` · `onprem/release-bundle-installer.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/air-gapped-offline.md` · `onprem/license-file-activation.md` · `onprem/fleet-version-tracking.md` · `security/secrets.md` · `security/dependency-supply-chain.md` · `security/tamper-evident-audit.md`
