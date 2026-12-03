# Server env files: change, check, apply

- **Situation:** "add a new env var on the server", "I changed `.env` and nothing happened", the app crashed after editing the env file, a value with `$` or quotes broken, `export` lines copied from a laptop `.env`, staging and production env drift, a `.env` that ended up inside the release, "which keys does the server actually have".
- **Skip when:** deciding whether a value belongs in env at all (`architecture/configuration-strategy.md`: most settings belong in `SystemSettings`); secret generation, rotation and redaction (`security/secrets.md`); CI-held secrets (`devops/ci-secrets.md`); a platform with its own env UI (keep the check and apply rules).
- **Decision:** each environment has one env file, `/etc/app/app.env` (`root:root`, mode `600`, read by systemd `EnvironmentFile=`), holding only boot values, with its key names listed in the repo's `.env.example`; a change is written to a copy, validated by the app's own schema as the `app` user without starting a service, swapped in atomically with the previous file kept, and applied by redeploying the live release through the blue/green script, never by editing in place and restarting the live instance.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any server: one root-only env file, `.env.example` in the repo, no `.env` in releases, validate before restart |
| Standard | Paying client: apply script (copy, check, swap, redeploy), previous file kept, key-name drift check per release |
| Advanced | Several servers or a team: env encrypted in the ops repo (sops + age) or `systemd-creds`, decrypted only on the host |

## Rules

### Minimum — always, never cut

- Only boot values live here (`DATABASE_URL`, `SETTINGS_ENCRYPTION_KEY`, `APP_ENV`, error-tracking DSN). Provider keys and business settings go to `SystemSettings`; `PORT` comes from the unit (`Environment=PORT=%i`).
- The file is `root:root` `600`; systemd reads it before dropping to `app`. `deploy` and `app` cannot read or write it; edits are made by `admin` through `sudo`.
- systemd syntax, not shell: `KEY=value` per line, no `export`, no `${OTHER}` expansion, `#` only at the start of a line, values unquoted (systemd keeps interior spaces; Docker's `--env-file` would pass quotes literally). An unquoted `\` is an escape in systemd but literal in Docker, so generated secrets use hex or base64url. Never `source` this file in a bash script: a `$` in a password expands there.
- No `.env*` file inside a release or the build artifact: Bun loads `.env`, `.env.production` and `.env.local` from the working directory by itself, so a stray file silently changes config. CI fails if `tar tzf release.tgz` lists one.
- `.env.example` in the repo lists every key with a fake placeholder, one line per key; it is the contract the check compares against.
- The env schema accepts unknown keys (no `.strict()`), so a key added for release N+1 does not break release N still running.
- Real values live in the owner's password manager; the server file is a copy, rebuilt from there in a disaster (`devops/disaster-recovery-drill.md`).
- Change logs record who, when and which key names changed, never values.

### Standard — adds

- One script, `app-env-apply`, does every change: copy to `app.env.new`, open it in the editor, reject `\r` and `export ` lines, check key names against the live release's `.env.example`, run the app's `check-env` as `app` against the new file, keep `app.env.prev`, swap, then redeploy the live release with `/usr/local/bin/deploy <sha>` (`devops/deploy-zero-downtime.md`).
- `APP_ENV` in the new file must equal the old one: a staging file pasted onto production is refused before any restart (`devops/staging-environment.md`).
- Rollback of an env change is `app.env.prev` back into place plus the same redeploy.
- A new key needed by a release is added to every environment before that release deploys; if it is missing the idle instance fails its health check and the deploy aborts with the live slot untouched.
- Each release's deploy log prints keys missing from the server and keys on the server not in `.env.example` (names only), so drift is seen on every deploy.

### Advanced — adds

- Values encrypted in the ops repo with sops + age; the host's age key is root-only; provisioning decrypts to `/etc/app/app.env`.
- Or `systemd-creds encrypt` with `LoadCredentialEncrypted=`; the app then reads secrets from `$CREDENTIALS_DIRECTORY` files instead of env vars.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Line `export SMTP_HOST=mail.example.com` pasted from a laptop | systemd ignores the line and logs it; `app-env-apply` rejects `export ` lines before the swap, naming the line number |
| Password `pa$$w0rd#1` | Literal in `EnvironmentFile` (no `$` expansion; `#` mid-line is part of the value); validated by `check-env`; breaks only if a script `source`s the file, which is forbidden. A `\` in a value would be eaten by systemd, hence hex or base64url secrets |
| File saved from a Windows editor (CRLF) | systemd trims a trailing `\r`, but Docker's `--env-file` and any `grep`-based reader keep it in the value; the script rejects the file before the swap |
| Edited in place and the live instance restarts after an unrelated crash | Avoided: the live file changes only by atomic swap after `check-env` passed, so a crash-restart reads a valid file |
| Staging `app.env` copied onto production | `APP_ENV` differs from the current file: refused, nothing restarted |
| A local attacker as `app` reads `/etc/app/app.env` | Permission denied (`root` `600`); `systemctl show app@3000` shows only the file path; the process's own environment is readable only by `app` and root, which is why only boot values live here |
| `check-env` fails on `DATABASE_URL` | It prints the key path and the Zod issue code (for example `DATABASE_URL` and the format code), never the value; the old file stays live |
| Data at 100×: 30 client servers, one release adds a key | The deploy log on each host lists the missing key name before the switch; hosts without it abort their deploy and keep serving |
| Twice / parallel: two admins run `app-env-apply` at once | `flock /var/lock/app-env.lock`: the second exits "env change in progress"; the redeploy also holds the deploy lock |
| A `.env` committed into the release by mistake | CI's artifact check fails the build; the server never sees it |

## Example — Standard, apply script

```bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
exec 9>/var/lock/app-env.lock
flock -n 9 || { echo "env change in progress"; exit 1; }
Env=/etc/app/app.env
Release=$(readlink -e /srv/app/current)
Sha=$(basename "$Release")
[[ "$Sha" =~ ^[0-9a-f]{40}$ ]] || { echo "current release is not a sha"; exit 1; }
install -m 600 -o root -g root "$Env" "$Env.new"
"${EDITOR:-nano}" "$Env.new"
grep -n $'\r' "$Env.new" && { echo "CRLF line endings"; exit 1; }
grep -nE '^[[:space:]]*export[[:space:]]' "$Env.new" && { echo "remove export"; exit 1; }
Keys() { grep -oE '^[A-Z][A-Z0-9_]*=' "$1" | tr -d '=' | sort -u; }
Missing=$(comm -23 <(Keys "$Release/.env.example") <(Keys "$Env.new"))
[ -z "$Missing" ] || { echo "missing keys: $Missing"; exit 1; }
[ "$(grep -E '^APP_ENV=' "$Env")" = "$(grep -E '^APP_ENV=' "$Env.new")" ] || { echo "APP_ENV changed"; exit 1; }
systemd-run --quiet --wait --pipe -p User=app -p EnvironmentFile="$Env.new" \
  -p WorkingDirectory="$Release" /usr/local/bin/bun run dist/check-env.js
cp -p "$Env" "$Env.prev"
mv -f "$Env.new" "$Env"
sudo -u deploy /usr/local/bin/deploy "$Sha"
```

```ts
import { ZodError } from "zod"

try {
  await import("./Config/Env")
} catch (Err) {
  if (Err instanceof ZodError) for (const Issue of Err.issues) console.error(`${Issue.path.join(".")}: ${Issue.code}`)
  else console.error("env check failed")
  process.exit(1)
}
```

`check-env.ts` (built to `dist/check-env.js`) loads `Config/Env.ts`, which parses the env with its schema at import (`security/secrets.md`) and runs the staging guard; it prints the key path and the Zod issue code only, because some Zod messages quote the received value. The release must ship `.env.example` (add it to the `tar` list in `devops/ci-cd.md`). `/usr/local/bin/deploy <sha>` with the live SHA starts the idle slot with the new file, health-checks, switches Nginx and restarts `app-worker`, so the change reaches every process with no dropped request. Other stacks: Node and PM2 use the same file through the systemd unit; Docker Compose uses `env_file:` with the same check before `docker compose up -d`.

## Verify

- [ ] `[M]` `stat -c '%U %G %a' /etc/app/app.env` prints `root root 600`; `sudo -u deploy cat /etc/app/app.env` is denied.
- [ ] `[M]` `tar tzf release.tgz | grep -E '(^|/)\.env'` prints only `.env.example`.
- [ ] `[S]` Apply a file with an invalid `DATABASE_URL`: the script stops at `check-env`, the site keeps serving, `app.env` is unchanged.
- [ ] `[S]` Apply a valid change during a `curl` loop: no failed request; `app.env.prev` holds the old file.
- [ ] `[A]` The ops repo contains only sops-encrypted env files; `git grep -I DATABASE_URL=postgres` finds no plaintext value.

## Pitfalls

- **`sudo nano /etc/app/app.env` then `systemctl restart app@3000`** → a typo takes the live site down → `app-env-apply`.
- **`.strict()` env schema** → adding a key for the next release crashes the current one → accept unknown keys.
- **Secrets passed as `Environment=` in the unit** → readable via `systemctl show` → `EnvironmentFile` (`devops/process-manager-systemd.md`).
- **`source /etc/app/app.env` in a backup script** → `$` in values expands, secrets land in `set -x` traces → read the one key needed with `grep`.

## Related

`architecture/configuration-strategy.md` · `security/secrets.md` · `devops/deploy-zero-downtime.md` · `devops/staging-environment.md` · `devops/ci-secrets.md` · `devops/process-manager-systemd.md`
