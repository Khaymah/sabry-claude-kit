# Module lifecycle and data

- **Situation:** "disable a module for a client", "remove a module we sold by mistake", "re-enable HR after the upgrade", "what happens to the data when a module is turned off".
- **Skip when:** the product has no optional modules; or the data is only core data.
- **Decision:** a module has the states `Installed`, `Enabled`, `Disabled`, `Uninstalled`; disable keeps all data and stops routes and jobs; uninstall is a separate destructive action that needs an export, an explicit typed confirmation and a backup kept on disk, and is blocked while other modules reference the data. Per-module migrations run ordered by the dependency graph, then version, and are recorded in `ModuleMigrations`. Names and retention are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Modules can be enabled and disabled; no uninstall (data is never dropped) |
| Standard | Uninstall exists; several modules depend on each other |
| Advanced | Regulated clients: signed uninstall record, restore of an uninstalled module |

## Rules

### Minimum — always, never cut

- States live in `ModuleStates.Status` with `Enabled` and `Disabled` only changed through one function `SetModuleState`; no direct `UPDATE`.
- Disable keeps the schema `mod_<name>` and every row; it stops routes (`404 MODULE_NOT_ENABLED`), jobs, and event handlers, and hides the menu.
- Disable and re-enable are idempotent: the second call returns the current state, never an error or a second init.
- Migrations are SQL files in `migrations/modules/<name>/NNNN_<what>.sql`, applied once, recorded in `ModuleMigrations (Module, Version, FileName, Sha256, AppliedAt)` unique on `(Module, FileName)`.
- A migration whose recorded `Sha256` differs from the file stops the upgrade (`MIGRATION_TAMPERED`); never edit an applied migration.
- No module migration touches core tables or another module's schema.

### Standard — adds

- Migration order: dependency graph first (dependencies migrate before dependents), then module version, then file number; core migrates before every module.
- Migrations of a module run for every `Installed` module, enabled or not, at upgrade time, so a disabled module is never left on an old schema; re-enabling after core upgrades checks `ModuleMigrations` and runs anything pending before it serves traffic.
- Uninstall steps: `POST /api/modules/<name>/uninstall-preview` lists row counts and dependents; the admin downloads the export (CSV/JSON per table); then `POST .../uninstall` with `{ Confirm: "<name>" }` typed; the module is disabled, `pg_dump --schema=mod_<name>` is written to `/var/lib/<product>/module-backups/<name>-<date>.sql.gz`, then `DROP SCHEMA mod_<name> CASCADE`.
- Uninstall is blocked with `409 MODULE_DATA_REFERENCED` while another module's rows reference this module's data (declared in the manifest as `ReferencedBy` or found via `pg_constraint`), and with `409 MODULE_HAS_DEPENDENTS` while a dependent is enabled.
- The uninstall backup is kept at least 90 days; `<product>ctl module restore <backup>` recreates the schema and rows.
- Every state change writes `AuditLog` (who, module, from, to) (`security/tamper-evident-audit.md`).

### Advanced — adds

- The uninstall record (admin, time, backup Sha256) is signed into the audit chain.
- Uninstalling a licensed module also needs the license to be valid for the restore window, so a restore is possible.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin disables Inventory during a running stock job | Job finishes its current batch, no new runs; routes return `404` at once |
| Core upgrade while HR is disabled | HR migrations still apply; re-enable finds nothing pending |
| Module migration fails halfway | The transaction rolls back; the module is `MigrationFailed`, the upgrade aborts and auto-rolls back (`onprem/upgrade-migrations-rollback.md`) |
| Uninstall Sales while Accounting rows reference its invoices | `409 MODULE_DATA_REFERENCED` listing Accounting and the count; nothing dropped |
| Uninstall without the export step | `409 EXPORT_REQUIRED`; no confirm accepted |
| Wrong confirmation text | `400 CONFIRMATION_MISMATCH` |
| Client asks to restore an uninstalled module 2 months later | `<product>ctl module restore` from the kept backup, then re-enable |
| Data at 100×: `mod_inventory` has 200 M rows | Uninstall dump runs with `pg_dump -Fc --jobs=4` in a job with progress, not in the request; `DROP SCHEMA` is a single fast statement |
| Twice / parallel: two admins click uninstall | Advisory lock `pg_advisory_xact_lock(hashtext('module:<name>'))`; the second sees `Uninstalled` and gets `409 MODULE_ALREADY_UNINSTALLED` |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const SetModuleState = async (Name: string, To: "Enabled" | "Disabled", ActorId: string) =>
  Db.transaction(async (Tx) => {
    await Tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"module:" + Name}))`)
    const [Row] = await Tx.select().from(ModuleStates).where(eq(ModuleStates.Name, Name))
    if (!Row || Row.Status === "Uninstalled") throw new AppError(404, "MODULE_NOT_FOUND", Name)
    if (Row.Status === To) return Row
    if (To === "Enabled") {
      await AssertDependenciesEnabled(Tx, Name)
      await RunPendingMigrations(Tx, Name)
    } else {
      await AssertNoEnabledDependents(Tx, Name)
    }
    await Tx.update(ModuleStates).set({ Status: To, IsEnabled: To === "Enabled" }).where(eq(ModuleStates.Name, Name))
    await WriteAudit(Tx, ActorId, "Module.StateChanged", { Name, From: Row.Status, To })
    return { ...Row, Status: To }
  })

export const Uninstall = async (Name: string, Confirm: string, ActorId: string) => {
  if (Confirm !== Name) throw new AppError(400, "CONFIRMATION_MISMATCH", "Type the module name")
  await AssertExported(Name)
  await AssertNotReferenced(Name)
  await SetModuleState(Name, "Disabled", ActorId)
  const File = `/var/lib/${Product}/module-backups/${Name}-${new Date().toISOString().slice(0, 10)}.sql.gz`
  await Run(["pg_dump", `--schema=mod_${Name}`, "-Z", "6", "-f", File, DatabaseUrl])
  await Db.execute(sql.raw(`drop schema "mod_${Name}" cascade`))
  await Db.update(ModuleStates).set({ Status: "Uninstalled" }).where(eq(ModuleStates.Name, Name))
}
```

Other stacks: Flyway or Liquibase per-module locations with the same ordering; the `ModuleMigrations` record and uninstall gates are unchanged.

## Verify

- [ ] `[M]` Disable then query the module's route: `404 MODULE_NOT_ENABLED`; the row count of `mod_<name>` tables is unchanged.
- [ ] `[M]` Editing an applied migration file stops the next upgrade with `MIGRATION_TAMPERED`.
- [ ] `[S]` Uninstall with a referencing module returns `409 MODULE_DATA_REFERENCED` and drops nothing.
- [ ] `[S]` After uninstall, the `.sql.gz` backup exists and `module restore` brings the rows back.
- [ ] `[S]` Disabled module is migrated by a core upgrade; enabling it later applies nothing extra.
- [ ] `[A]` The uninstall record verifies in the audit chain.

## Pitfalls

- **Disable drops the schema** → client loses data when they only paused a trial → disable never deletes.
- **Skipping migrations of disabled modules** → re-enable hits an old schema → migrate all installed modules at upgrade.
- **Uninstall as `DROP` in one click** → irreversible mistake → export, typed confirm, kept backup.
- **Migrations ordered by file name across modules** → a dependent migrates before its dependency → graph order first.
- **Editing an applied migration** → clients diverge silently → checksum check.

## Related

`onprem/module-system.md` · `onprem/module-compatibility.md` · `onprem/upgrade-migrations-rollback.md` · `devops/migrations-in-deploy.md` · `devops/backups-restore.md` · `devops/postgres-ops.md` · `security/tamper-evident-audit.md`
