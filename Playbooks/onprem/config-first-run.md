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

- `/etc/<product>/config.toml` holds only bootstrap keys, mode `0640`, owner `root`, group `<product>`. Secrets are never in it.
- Secrets live in `/etc/<product>/secrets/` as separate files, directory `0700`, files `0600`, owned by the service user: `session.key` (32 random bytes), `encryption.key` (32 random bytes), `db.pass`. `install` generates them from `/dev/urandom` and refuses to overwrite existing files; losing `encryption.key` makes encrypted settings unreadable, so the backup includes it (`onprem/onsite-backup-monitoring.md`).
- No default credentials in code, seed or docs. A fresh database has zero users.
- The installer prints the setup token once to the terminal, stores only its SHA-256 in `SystemSettings` (`SetupTokenHash`) with a 24-hour expiry, and never writes it to a log.
- The setup endpoint works only while `SetupCompletedAt` is null and only with a valid token; after the first admin is created it returns `404` forever, and the token hash is deleted in the same transaction.
- Secret values in `SystemSettings` (SMTP password, LDAP bind password) are encrypted with `encryption.key` and write-only through the API (`security/secrets.md`).

### Standard — adds

- Precedence, highest first: `<product>ctl` flag for one command, environment variable (only for the bootstrap keys, prefix `PRODUCT_`), `config.toml`, built-in default. `SystemSettings` is a separate layer for settings registered with a schema; a setting is never both a bootstrap key and a `SystemSettings` key.
- Settings are declared in a registry (key, Zod schema, default, bounds, `RequiresRestart`). Unknown keys and out-of-bounds values return `400 VALIDATION_FAILED`.
- Changes apply without restart: each write bumps `SettingsVersion` and sends `NOTIFY settings_changed`; every process reloads on the notification and also every 60 s as a fallback. Keys flagged `RequiresRestart` (listen port) show "restart pending" in the UI; `<product>ctl restart` applies them.
- The wizard after the first admin: SMTP test send, licence file upload (`onprem/license-file-activation.md`), backup target, then "complete". Each step is skippable except admin and licence.
- Every settings change writes an audit row with who, key, old and new value (secrets masked) (`security/tamper-evident-audit.md`).

### Advanced — adds

- Two-admin approval for changes to authentication and backup settings.
- `<product>ctl config check` validates the file and the secrets permissions and reports drift in the support bundle.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Installer re-run on an installed host | Detects `config.toml`, keeps secrets, regenerates nothing; token only if `SetupCompletedAt` is null |
| Setup token lost before first admin | `<product>ctl setup-token --reset` (root only, local) issues a new token and invalidates the old hash |
| Setup token used twice, or two browsers submit at once | One transaction locks the `SystemSettings` row; the first creates the admin, the second gets `409 SETUP_ALREADY_COMPLETED` |
| Wrong token | `401 INVALID_SETUP_TOKEN`; 5 failures in 10 minutes lock the setup endpoint for 15 minutes |
| `secrets` file mode is `0644` | Service refuses to start, exit 78 with the exact `chmod` to run |
| Setup endpoint reached from the internet | Bound to the same listener; additionally allowed only from private ranges until completed, otherwise `403` |
| Data at 100× (settings table with per-tenant overrides, 5,000 tenants) | Global keys cached in memory and read by key; reload re-reads only rows with `SettingsVersion` above the cached one |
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
    const [Row] = await Tx.select().from(SystemSettings).where(eq(SystemSettings.Key, "SetupTokenHash")).for("update")
    if (!Row) throw new AppError("SETUP_ALREADY_COMPLETED", 409)
    const Given = createHash("sha256").update(Token).digest()
    const Stored = Buffer.from(String(Row.Value), "hex")
    if (Stored.length !== Given.length || !timingSafeEqual(Stored, Given)) throw new AppError("INVALID_SETUP_TOKEN", 401)
    await Tx.insert(Users).values({ TenantId: await DefaultTenantId(Tx), Email: Admin.Email, PasswordHash: Admin.PasswordHash, Role: "Owner" })
    await Tx.delete(SystemSettings).where(eq(SystemSettings.Key, "SetupTokenHash"))
    await Tx.insert(SystemSettings).values({ Key: "SetupCompletedAt", Value: new Date().toISOString() })
  })
}
```

Bootstrap file, minimal: `DeployMode = "OnPrem"`, `DatabaseUrl = "postgres://app@127.0.0.1:5432/app"`, `DataDir = "/var/lib/<product>"`, `Listen = "127.0.0.1:3000"`, `SecretsDir = "/etc/<product>/secrets"`. Install script creates secrets with `umask 077` and `head -c 32 /dev/urandom`.

## Verify

- [ ] `[M]` After install, `stat -c %a /etc/<product>/secrets /etc/<product>/secrets/*` shows `700` and `600`.
- [ ] `[M]` Fresh database has no users; the setup endpoint with no token returns 401; after setup it returns 404.
- [ ] `[M]` `grep -r "SetupToken" /var/log/<product>` finds no token value.
- [ ] `[S]` Two parallel setup requests produce one admin and one `409`.
- [ ] `[S]` Changing SMTP in the UI takes effect on a second running process within 60 s without restart.
- [ ] `[A]` A change to LDAP settings stays pending until a second admin approves.

## Pitfalls

- **Default `admin / admin` "to change later"** → every install is compromised → token-gated first admin.
- **Everything in env or `config.toml`** → clients edit files as root and restart for every change → `SystemSettings`.
- **Secrets inside the config file** → readable by backups and tickets → separate 0600 files, masked in bundles.
- **Setup route left open** → anyone takes the first admin → locked and 404 after completion.
- **Regenerating `encryption.key` on re-install** → all stored secrets lost → refuse overwrite.

## Related

`architecture/configuration-strategy.md` · `devops/env-config-management.md` · `security/secrets.md` · `security/encryption-at-rest-key-rotation.md` · `devops/break-glass-access.md` · `onprem/release-bundle-installer.md` · `onprem/license-file-activation.md` · `onprem/identity-ldap-sso.md`
