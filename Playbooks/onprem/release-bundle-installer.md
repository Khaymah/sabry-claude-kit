# Release bundle and installer

- **Situation:** "how do we ship to the client's server", building the release tarball in CI, `install.sh`, `<product>ctl install`, "the installer failed halfway and re-running broke it", uninstall that deleted the client's data, the client's admin asks "what exactly does it change on our server?".
- **Skip when:** the client runs containers (`onprem/client-container-platforms.md`); a SaaS deploy that we operate (`devops/deploy-zero-downtime.md`).
- **Decision:** CI produces an unsigned payload directory (a `bun build --compile` binary per app plus `<product>ctl`, static assets, `migrations/` per core and per module, `manifest.json` with the sha256 and size of every other file); the owner's sign step (`bun scripts/sign-release.ts`, offline) signs `manifest.json` (Ed25519) and writes the final `<product>-<version>-linux-x64.tar.gz` with `manifest.json` and `manifest.json.sig` as its first two entries; the client's admin checks the signature against our out-of-band public key, then runs `<product>ctl install` from the unpacked bundle, which verifies, creates the `<product>` system user, directories, tmpfiles entry, systemd units, Nginx site, both Postgres roles and the database, and can be re-run any number of times with the same result; `install --uninstall` removes the program and keeps data and config unless `--purge`. No Docker, no network, no package manager call at install. Names and paths are defaults when the project has none; verification before any change and keeping data on uninstall are absolute.

## Levels

| Level | Pick when |
|---|---|
| Minimum | First on-prem client: tarball with manifest and sha256, `install.sh`, system user, units, uninstall without purge |
| Standard | Several clients: Ed25519 signature, idempotent `<product>ctl install`, Nginx and Postgres provisioning, `doctor` after install, CI builds the unsigned bundle from a tag, the owner signs it |
| Advanced | Regulated or air-gapped client: reproducible build, SBOM in the bundle, signing key in an HSM or on the owner's offline machine, dry-run `--plan` output for the client's change board |

## Rules

### Minimum — always, never cut

- Layout: `/opt/<product>/releases/<version>/` (read-only, `root:root`), `/opt/<product>/current` symlink, `/etc/<product>/` (`0750 root:<product>`; `config.toml` `0640`; `secrets/` files `0600 <product>:<product>`), `/var/lib/<product>/` (data, `<product>:<product>` mode `750`), `/var/log/<product>/` only if not journald, and `/etc/tmpfiles.d/<product>.conf` with `d /run/<product> 0770 root <product> -`, created before the first lock. The only env var is `PRODUCT_CONFIG`.
- System user: `useradd --system --home-dir /var/lib/<product> --shell /usr/sbin/nologin <product>`, created only when `id <product>` fails; never root, never a login shell.
- `manifest.json` lists every file with sha256 and size, except itself and `manifest.json.sig` (the two exempt entries); install verifies the signature, then recomputes every hash, and aborts on one mismatch (`BUNDLE_HASH_MISMATCH`) or any other file not in the manifest before touching the system. There is no `SHA256SUMS`.
- One compiled binary per app and `<product>ctl` in `bin/` (`bun build --compile --minify --target=bun-linux-x64`); the installer makes `/usr/local/bin/<product>ctl` a symlink to `/opt/<product>/current/bin/<product>ctl`; the server needs no Bun, no `node_modules`, no npm. Assets and migrations are files in the bundle, never fetched.
- Secrets are generated on the target (`openssl rand`) into the `/etc/<product>/secrets/` files (`session.key`, `encryption.key`, `db.app.pass`, `db.migrator.pass`, `instance.key`) mode `0600`; the bundle contains no secret, no license, no database password.
- `install --uninstall` stops and disables units, removes `/opt/<product>`, `/usr/local/bin/<product>ctl`, the units and the Nginx site; `/var/lib`, `/etc` and the database stay. `--purge` requires typing the instance name and prints the backup path first.
- Output is one line per step (`ok  create user`, `skip user exists`, `fail ...`) and a non-zero exit on the first failure; no silent `|| true`.

### Standard — adds

- `manifest.json.sig` is verified with the public keys compiled into `<product>ctl`; a bundle whose signature fails stops with `BUNDLE_SIGNATURE_INVALID` and changes nothing (`onprem/update-delivery-signing.md`). On a first install the binary comes from the bundle itself, so its own check proves nothing: the admin first verifies `manifest.json` and `.sig` with `openssl` against our public key published out of band (fingerprint in the handover docs). First-install trust is out-of-band; later upgrades are verified by the installed ctl.
- CI builds on a tag only, from a clean checkout, with `bun install --frozen-lockfile`; the private signing key is never in CI or the repo: the owner signs `manifest.json` on their own machine (`bun scripts/sign-release.ts`). The manifest carries `MinCoreUpgradeFrom`.
- Every step is check-then-act: units and Nginx site are written to a temp file and replaced only when the content differs; `systemctl daemon-reload` and `nginx -s reload` run only after a change, and `nginx -t` runs first.
- Units are `<product>-api` and `<product>-worker` under `<product>.target`. Postgres: role `<product>_migrator` with `CREATEDB` (owns the database and schemas, runs migrations), role `<product>_app` (`CONNECT`, DML grants, `ALTER DEFAULT PRIVILEGES` for the migrator's objects, no DDL) with generated passwords, and database `<product>` owned by the migrator with `CONNECT` revoked from `PUBLIC`, each created only when absent (`least-privilege` per `security/least-privilege-db-roles.md`); the installer connects as the client's `postgres` superuser through the local socket, or takes a pre-made DSN when the DB is external (`onprem/supported-environments.md`).
- Units follow `devops/process-manager-systemd.md` (sandboxing, `MemoryMax`, restart limit); Nginx and TLS follow `devops/nginx-tls.md`, with the client's own certificate paths supplied at install.
- First run hands over to `onprem/config-first-run.md`; install ends with `<product>ctl doctor` and prints the URL and where the first-admin setup token is.
- Re-running install on an installed instance prints `skip` lines, never regenerates secrets, never recreates the database, and never changes `current`; it re-issues the setup token only while the first-run setup is incomplete (`onprem/config-first-run.md`); moving versions is `<product>ctl upgrade` (`onprem/upgrade-migrations-rollback.md`).

### Advanced — adds

- Reproducible build: pinned Bun, fixed file order and mtimes in the tar (`--sort=name --mtime=@$SOURCE_DATE_EPOCH --owner=0 --group=0`); two CI runs give the same tarball hash.
- `sbom.json` generated before the manifest, inside the bundle and hashed in it (`security/dependency-supply-chain.md`).
- `<product>ctl install --plan` prints every file, user, unit, port and database change without making any.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Installer killed after the user and dirs exist, before the units | Re-run prints `skip` for the done steps and completes the rest; same final state |
| `releases/<version>` exists and differs from the bundle, no `--reinstall` | `RELEASE_DIR_CONFLICT`, nothing changed; with `--reinstall` the old directory is renamed aside |
| One byte of the binary changed in transfer | sha256 mismatch, abort before any change, message names the file |
| Bundle has an extra `rc.local` file not in the manifest | Rejected as an unlisted file (only `manifest.json` and `manifest.json.sig` are exempt) |
| Port 443 already used by the client's other site | Nginx site added alongside by `server_name`; if the name collides, abort with `NGINX_NAME_CONFLICT`, existing site untouched |
| Uninstall run by mistake on production | Program removed, data and database intact; reinstalling the same version restores service |
| Data at 100×: 200 modules' migrations and a 400 MB bundle | Hashing streams file by file against the manifest, install is O(files); free space is checked first from the manifest sizes by the single disk formula in `onprem/INDEX.md` (see `onprem/supported-environments.md`) |
| Twice / parallel: two admins run install at once | `flock -n -E 75 /run/<product>/ops.lock`; the second exits `75` |
| Disk 95% full | `doctor --pre-install` fails with the needed and free MB before extraction |
| Client runs SELinux enforcing | Preflight reports it; the install guide lists the `semanage fcontext` lines, we do not disable SELinux |

## Example — Standard, bash

```bash
#!/usr/bin/env bash
set -euo pipefail
P=acme
V=${1:?version}
B=dist/$P-$V
mkdir -p $B/bin $B/assets $B/migrations
bun build --compile --minify --target=bun-linux-x64 apps/api/src/main.ts --outfile $B/bin/${P}-api
bun build --compile --minify --target=bun-linux-x64 apps/worker/src/main.ts --outfile $B/bin/${P}-worker
cp -r apps/web/out/. $B/assets/
cp -r packages/core/migrations $B/migrations/core
for M in packages/modules/*/; do cp -r $M/migrations $B/migrations/$(basename $M); done
bun build --compile --minify --target=bun-linux-x64 apps/ctl/src/main.ts --outfile $B/bin/${P}ctl
bun run scripts/make-sbom.ts $B > $B/sbom.json
bun run scripts/make-manifest.ts $B $V > $B/manifest.json
```

```bash
bun scripts/sign-release.ts dist/$P-$V/manifest.json
cd dist
{ echo $P-$V/manifest.json; echo $P-$V/manifest.json.sig; find $P-$V -type f ! -name manifest.json ! -name manifest.json.sig | LC_ALL=C sort; } |
  tar --no-recursion --owner=0 --group=0 --mtime=@"${SOURCE_DATE_EPOCH:-0}" -czf $P-$V-linux-x64.tar.gz -T -
```

```bash
openssl pkeyutl -verify -pubin -inkey release-key.pub.pem -rawin -in $P-$V/manifest.json -sigfile $P-$V/manifest.json.sig
```

```bash
SU() { runuser -u postgres -- "$@"; }
ensure_user() { id "$P" >/dev/null 2>&1 && { echo "skip user"; return; }; useradd --system --home-dir /var/lib/$P --shell /usr/sbin/nologin "$P"; echo "ok   user"; }
install_file() { cmp -s "$1" "$2" && { echo "skip $2"; return; }; install -m "$3" "$1" "$2"; CHANGED=1; echo "ok   $2"; }
ensure_tmpfiles() { printf 'd /run/%s 0770 root %s -\n' "$P" "$P" > /etc/tmpfiles.d/$P.conf; systemd-tmpfiles --create /etc/tmpfiles.d/$P.conf; }
ensure_role() { SU psql -tAc "select 1 from pg_roles where rolname='$1'" | grep -q 1 && { echo "skip role $1"; return; }; printf "CREATE ROLE %s LOGIN %s PASSWORD '%s';\n" "$1" "$3" "$(cat /etc/$P/secrets/$2)" | SU psql -q -v ON_ERROR_STOP=1; echo "ok   role $1"; }
ensure_db() {
  SU psql -tAc "select 1 from pg_database where datname='$P'" | grep -q 1 && { echo "skip db"; return; }
  SU createdb -O "${P}_migrator" "$P"
  printf 'REVOKE CONNECT ON DATABASE %s FROM PUBLIC;\nGRANT CONNECT ON DATABASE %s TO %s_app;\n' "$P" "$P" "$P" | SU psql -q -v ON_ERROR_STOP=1
  printf 'ALTER DEFAULT PRIVILEGES FOR ROLE %s_migrator IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %s_app;\n' "$P" "$P" | SU psql -q -v ON_ERROR_STOP=1 -d "$P"
  echo "ok   db"
}
ensure_tmpfiles
[ "${1:-}" = --locked ] && shift || exec flock -n -E 75 /run/$P/ops.lock "$0" --locked "$@"
ensure_role ${P}_migrator db.migrator.pass CREATEDB
ensure_role ${P}_app db.app.pass ""
ensure_db
ln -sfn /opt/$P/current/bin/${P}ctl /usr/local/bin/${P}ctl
```

Other stacks: none; the installer is shell plus the `<product>ctl` binary.

## Verify

- [ ] `[M]` install on a clean VM, run it again: the second run prints only `skip` lines and the service stays up.
- [ ] `[M]` run the `openssl pkeyutl -verify` line with the published key before the first install; a wrong key fails it.
- [ ] `[M]` flip one byte in `bin/<product>-api`: `BUNDLE_HASH_MISMATCH`, install aborts before creating the user.
- [ ] `[M]` uninstall then `ls /var/lib/<product>` and `psql -l`: data and database remain; `--purge` removes them only after the typed name.
- [ ] `[S]` change one byte of `manifest.json`: `BUNDLE_SIGNATURE_INVALID`, no change on the system.
- [ ] `[S]` run two installs at once: one exits `75`; `tar -tzf` lists `manifest.json` and `manifest.json.sig` first.
- [ ] `[A]` build twice from the same tag: identical tarball sha256.

## Pitfalls

- **`useradd` without a check, or `createdb` unconditionally** → second run fails and leaves a half state → check-then-act for every step.
- **Installer calls `apt` or `npm`** → fails on the client's offline server → OS package list delivered separately (`onprem/air-gapped-offline.md`), the bundle needs none.
- **`createdb -O <product>`** → the owner role does not exist, or the app role owns the schema → the database is owned by `<product>_migrator`.
- **Generating secrets on every run** → the database password no longer matches after a re-run → generate only when the file is absent.
- **Uninstall that `rm -rf /var/lib/<product>`** → the client loses its data → purge is a separate, typed, backed-up action.
- **Verifying the signature after extraction to `/opt`** → a bad bundle is already on disk → verify in the temp directory first.

## Related

`onprem/air-gapped-offline.md` · `onprem/update-delivery-signing.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/config-first-run.md` · `onprem/supported-environments.md` · `devops/process-manager-systemd.md` · `devops/nginx-tls.md` · `devops/bun-production.md` · `devops/postgres-ops.md`
