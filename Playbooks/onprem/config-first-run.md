# Bootstrap config and first-run setup

- **Situation:** "where does the client edit settings", "installer must create the first admin", "default admin/admin password", generating secrets at install, "change the SMTP server without restarting", config in env vars vs the database.
- **Skip when:** SaaS only (`architecture/configuration-strategy.md` covers the split); the project has a settled on-prem config layout, then apply only the Minimum rules.
- **Decision:** two homes only. Bootstrap values the process needs before it can reach the database live in `/etc/<product>/config.toml` (database URL, data dir, listen address, secrets path, `DeployMode`). Everything else (SMTP, branding, retention, LDAP, limits) lives in the `SystemSettings` table, edited in the admin UI and applied without restart. The installer generates secrets, never ships defaults, and prints a one-time setup token; the first-run wizard consumes it to create the first admin and then locks forever. Paths and sizes are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One install, config file plus generated secrets, first admin by token |
| Standard | Several installs: precedence rules, settings reload, wizard steps (SMTP test, licence, backup target), audit of changes |
| Advanced | Regulated clients: secrets split from config with a root-only mount, settings changes need two admins, config drift report in support bundle |

## Rules

### Minimum — always, never cut

- `/etc/<product>/` is `0750 root:<product>`; `config.toml` inside it holds only bootstrap keys, mode `0640`. Secrets are never in it. The path comes from `PRODUCT_CONFIG`, the only env var.
- Secrets live in `/etc/<product>/secrets/` as separate files, directory `0700`, files `0600`, owned `<product>:<product>`: `session.key` (32 random bytes), `encryption.key` (32 random bytes), `db.app.pass` (app role), `db.migrator.pass` (migrator role), `instance.key`. `install` generates them from `/dev/urandom` and refuses to overwrite existing files; losing `encryption.key` makes encrypted settings unreadable, so the backup includes it (`onprem/onsite-backup-monitoring.md`).
- No default credentials in code, seed or docs. A fresh database has zero users.
- The installer prints the setup token once to the terminal, stores only its SHA-256 and a 24-hour `ExpiresAt` in `SystemSettings` (`SetupToken`), and never writes it to a log. An expired token is rejected like a wrong one.
- The setup endpoint works only while `SetupCompletedAt` is null and only with a valid token; after the first admin is created the endpoint returns `404 NOT_FOUND` forever (it behaves as if it does not exist), and the token row is deleted in the same transaction.
- Secret values in `SystemSettings` (SMTP password, LDAP bind password) are encrypted with `encryption.key` and write-only through the API (`security/secrets.md`).

### Standard — adds

- Precedence, highest first: `<product>ctl` flag for one command, environment variable (only for the bootstrap keys, prefix `PRODUCT_`), `config.toml`, built-in default. `SystemSettings` is a separate layer for settings registered with a schema; a setting is never both a bootstrap key and a `SystemSettings` key.
- Settings are declared in a registry (key, Zod schema, default, bounds, `RequiresRestart`). Unknown keys and out-of-bounds values return `400 VALIDATION_FAILED`.
- Changes apply without restart: each write bumps `SettingsVersion` and sends `NOTIFY settings_changed`; every process reloads on the notification and also every 60 s as a fallback. Keys flagged `RequiresRestart` (listen port) show "restart pending" in the UI; `systemctl restart <product>.target` applies them.
- The wizard after the first admin: SMTP test send, licence file upload (`onprem/license-file-activation.md`), backup target, then "complete". Each step is skippable except admin and licence.
- Every settings change writes an audit row with who, key, old and new value (secrets masked) (`security/tamper-evident-audit.md`).

### Advanced — adds

- Two-admin approval for changes to authentication and backup settings.
- `<product>ctl doctor` validates the file and the secrets permissions (check 72 in `onprem/supported-environments.md`), and the support bundle reports drift.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Installer re-run on an installed host | Prints `skip` lines, keeps `config.toml` and secrets, regenerates nothing; re-issues the setup token only while `SetupCompletedAt` is null |
| Setup token lost before first admin | re-running `<product>ctl install` as root (while `SetupCompletedAt` is null) issues a new token and replaces the old row |
| Setup token used twice, or two browsers submit at once | One transaction locks the `SystemSettings` row; the first creates the admin and deletes the row, the second finds no row and gets `404 NOT_FOUND` |
| Token older than 24 hours | `401 INVALID_SETUP_TOKEN`; re-run `<product>ctl install` for a new one |
| Wrong token | `401 INVALID_SETUP_TOKEN`; 5 failures in 10 minutes lock the setup endpoint for 15 minutes |
| A file in `secrets/` is not `0600 <product>:<product>` | `doctor` reports `FAIL 72`; the service refuses to start, exit 78, and prints the exact `chmod` to run |
| Setup endpoint reached from the internet | Behind Nginx the peer is always `127.0.0.1`, so no IP rule is used; the one-time token, its 24-hour expiry and the lockout above are the control, and the endpoint is `404` after setup |
| Data at 100× (5,000 settings keys and 100 install retries) | Settings cached in memory and read by key; reload re-reads only rows changed since the cached `SettingsVersion`; re-runs keep secrets and create no new token once `SetupCompletedAt` is set |
| Admin edits SMTP while another admin edits it | Row-level `Version` check; the later save gets `409 SETTING_CONFLICT` and sees the new value |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SystemSettings = pgTable("SystemSettings", {
  Key: text("Key").primaryKey(),
  Value: jsonb("Value").notNull(),
  IsSecret: boolean("IsSecret").notNull().default(false),
  Version: integer("Version").notNull().default(1),
  UpdatedAt: timestamp("UpdatedAt", { withTimezone: true }).notNull().defaultNow(),
})

export async function CompleteSetup(Token: string, Admin: { Email: string; PasswordHash: string }) {
  return db.transaction(async (Tx) => {
    const [Row] = await Tx.select().from(SystemSettings).where(eq(SystemSettings.Key, "SetupToken")).for("update")
    if (!Row) throw new AppError("NOT_FOUND", 404)
    const { Hash, ExpiresAt } = Row.Value as { Hash: string; ExpiresAt: string }
    const Given = createHash("sha256").update(Token).digest()
    const Stored = Buffer.from(Hash, "hex")
    const Valid = Stored.length === Given.length && timingSafeEqual(Stored, Given)
    if (!Valid || new Date(ExpiresAt) < new Date()) throw new AppError("INVALID_SETUP_TOKEN", 401)
    await Tx.insert(Users).values({ TenantId: await DefaultTenantId(Tx), Email: Admin.Email, PasswordHash: Admin.PasswordHash, Role: "Owner" })
    await Tx.delete(SystemSettings).where(eq(SystemSettings.Key, "SetupToken"))
    await Tx.insert(SystemSettings).values({ Key: "SetupCompletedAt", Value: new Date().toISOString() })
  })
}
```

Bootstrap file, minimal: `DeployMode = "OnPrem"`, `DatabaseUrl = "postgres://<product>_app@127.0.0.1:5432/<product>"` (password read from `secrets/db.app.pass`, never in the URL), `DataDir = "/var/lib/<product>"`, `Listen = "127.0.0.1:3000"`, `SecretsDir = "/etc/<product>/secrets"`. Install script creates secrets with `umask 077` and `head -c 32 /dev/urandom`, then `chown <product>:<product>`.

## Verify

- [ ] `[M]` After install, `stat -c %a /etc/<product>/secrets /etc/<product>/secrets/*` shows `700` and `600`.
- [ ] `[M]` Fresh database has no users; the setup endpoint with no token returns 401; after setup it returns 404 for any request; a token older than 24 hours returns 401.
- [ ] `[M]` `grep -r "SetupToken" /var/log/<product>` finds no token value.
- [ ] `[S]` Two parallel setup requests produce one admin and one `404`.
- [ ] `[S]` Changing SMTP in the UI takes effect on a second running process within 60 s without restart.
- [ ] `[A]` A change to LDAP settings stays pending until a second admin approves.

## Pitfalls

- **Default `admin / admin` "to change later"** → every install is compromised → token-gated first admin.
- **Everything in env or `config.toml`** → clients edit files as root and restart for every change → `SystemSettings`.
- **Secrets inside the config file** → readable by backups and tickets → separate 0600 files, masked in bundles.
- **Setup route left open** → anyone takes the first admin → 404 after completion.
- **Regenerating `encryption.key` on re-install** → all stored secrets lost → refuse overwrite.

## Related

`architecture/configuration-strategy.md` · `devops/env-config-management.md` · `security/secrets.md` · `security/encryption-at-rest-key-rotation.md` · `devops/break-glass-access.md` · `onprem/release-bundle-installer.md` · `onprem/license-file-activation.md` · `onprem/identity-ldap-sso.md`
