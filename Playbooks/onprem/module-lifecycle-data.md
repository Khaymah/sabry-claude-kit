# Module lifecycle and data

- **Situation:** "disable a module for a client", "remove a module we sold by mistake", "re-enable HR after the upgrade", "what happens to the data when a module is turned off".
- **Skip when:** the product has no optional modules; or the data is only core data.
- **Decision:** a module has the `ModuleStates.Status` values `Enabled`, `Disabled`, `Uninstalling`, `Uninstalled`; disable keeps all data and stops routes and jobs; uninstall is a separate destructive action that needs an export, an explicit typed confirmation and a backup kept on disk, and is blocked while other modules reference the data. Per-module migrations run ordered by the dependency graph, then version, and are recorded in `ModuleMigrations`. Names and retention are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Modules can be enabled and disabled; no uninstall (data is never dropped) |
| Standard | Uninstall exists; several modules depend on each other |
| Advanced | Regulated clients: signed uninstall record, restore of an uninstalled module |

## Rules

### Minimum — always, never cut

- `ModuleStates.Status` (`Enabled|Disabled|Uninstalling|Uninstalled`) is the only source of truth; there is no `IsEnabled`. Enable and disable go through one function `SetModuleState`, under the global `pg_advisory_xact_lock(hashtext('modules'))`; no direct `UPDATE`. `ModuleStates` has a row for every registered module from boot (`Disabled`). `SetModuleState` and the uninstall transaction call `pg_notify('module_state', Name)`. Enabling an `Uninstalled` module → `409 MODULE_UNINSTALLED` (restore first); one not in the license → `403 MODULE_NOT_LICENSED`; one whose `ModuleHealth` is not `Started` (`MigrationFailed`, `Incompatible`, `CycleDetected`, `DependencyFailed` are health values, not Status) → `409 MODULE_NOT_STARTABLE`.
- DDL runs only on the `<product>_migrator` connection, used by the module lifecycle service and `ctl`: schema creation, module migrations and `DROP SCHEMA`. The app pool is DML-only. At schema creation: `GRANT USAGE ON SCHEMA mod_<name> TO <product>_app`, `ALTER DEFAULT PRIVILEGES IN SCHEMA mod_<name> GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES` (and `USAGE, SELECT ON SEQUENCES`) `TO <product>_app`.
- Disable keeps the schema `mod_<name>` and every row; it stops routes (`404 MODULE_NOT_ENABLED`), jobs, and event handlers, and hides the menu.
- Disable and re-enable are idempotent: the second call returns the current state, never an error or a second init.
- Migrations are SQL files in `migrations/modules/<name>/NNNN_<what>.sql`, applied once, recorded in `ModuleMigrations (Module, Version, FileName, Sha256, AppliedAt)` unique on `(Module, FileName)`.
- A migration whose recorded `Sha256` differs from the file stops the upgrade (`MIGRATION_TAMPERED`); never edit an applied migration.
- No module migration touches core tables or another module's schema.

### Standard — adds

- Migration order: dependency graph first (dependencies migrate before dependents), then module version, then file number; core migrates before every module.
- Migrations of a module run for every module not `Uninstalled`, enabled or not, at upgrade time, so a disabled module is never left on an old schema; re-enabling after core upgrades checks `ModuleMigrations` and runs anything pending before it serves traffic.
- Uninstall preview (`POST /api/v1/modules/<name>/uninstall-preview`) lists dependents and approximate row counts from `pg_class.reltuples`, labelled approximate, never `count(*)`. The admin downloads the export (CSV/JSON per table); that writes a `ModuleExports (Module, ExportedAt, By, RowCounts)` row. Then `POST .../uninstall` with `{ Confirm: "<name>" }`.
- Uninstall order: name regex → `AssertExported` → `AssertNotReferenced` → under the global lock require `Status = Disabled` (else `409 MODULE_MUST_BE_DISABLED`) and no enabled dependents, set `Uninstalling` → take the ops lock; if held, restore `Disabled` and return `409 OPS_LOCK_HELD` (CLI: exit `75`) → `pg_dump -Fc --schema=mod_<name>` to `/var/lib/<product>/module-backups/<name>-<UTC yyyyMMddTHHmmssZ>.dump` inside a try (on failure delete the partial file, restore `Disabled`, drop nothing) → one transaction: `DROP SCHEMA`, delete the module's `ModuleMigrations` rows, `Status = Uninstalled`, audit row, `pg_notify`. The dump connection is `PgEnvFromConfig` (`secrets/db.migrator.pass`), never argv (`devops/backups-restore.md`).
- Helpers, one line each: `AssertExported` needs a `ModuleExports` row within 24 h whose `ExportedAt` is not older than `ModuleStates.UpdatedAt` (bumped only by `SetModuleState`), so with `Disabled` checked under the lock the module has been `Disabled` since before the export (`Uninstalling`/`Uninstalled` pass through, `BeginUninstall` reports them); `AssertNotReferenced` throws `MODULE_DATA_REFERENCED` for foreign keys into the schema from outside it (`pg_constraint`) or `ReferencedBy`; `AssertDependenciesEnabled` throws `MODULE_DEPENDENCY_DISABLED` unless every `DependsOn` module is `Enabled`; `AssertNoEnabledDependents` throws `MODULE_HAS_DEPENDENTS` while a dependent is `Enabled`; `RunPendingMigrations` begins with `CREATE SCHEMA IF NOT EXISTS` and the grants above, then runs each unapplied file in order after checking recorded `Sha256`; `WithOpsLock` takes `/run/<product>/ops.lock` non-blocking and throws `OPS_LOCK_HELD` if held; `PgEnvFromConfig(Fn)` writes a `0600` temp passfile, sets `PGDATABASE`, runs `Fn(Env)` and deletes the file.
- The uninstall dump is kept at least 90 days with a sidecar `<file>.json` holding the module's `ModuleMigrations` rows. `<product>ctl module restore <name> <dump>` (under the ops lock, migrator connection) runs only while `Status = Uninstalled`: `pg_restore`, re-apply the schema grants, re-insert the journal rows, set `Disabled`. Re-enabling is a separate step.
- Every state change writes `AuditLog` (who, module, from, to) (`security/tamper-evident-audit.md`).

### Advanced — adds

- The uninstall record (admin, time, backup Sha256) is signed into the audit chain.
- Uninstalling a licensed module also needs the license to be valid for the restore window, so a restore is possible.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Admin disables Inventory during a running stock job | Job finishes its current batch, no new runs; routes return `404` at once |
| Core upgrade while HR is disabled | HR migrations still apply; re-enable finds nothing pending |
| Module migration fails halfway | The transaction rolls back; the module's health is `MigrationFailed`, the upgrade aborts and auto-rolls back (`onprem/upgrade-migrations-rollback.md`) |
| Uninstall Sales while Accounting rows reference its invoices | `409 MODULE_DATA_REFERENCED` listing Accounting and the count; nothing dropped |
| Uninstall with no export, one older than 24 h, or a state change after it | `409 EXPORT_REQUIRED`; an `Enabled` module with a fresh export gets `409 MODULE_MUST_BE_DISABLED`; nothing changes |
| Wrong confirmation text | `400 CONFIRMATION_MISMATCH` |
| Client asks to restore an uninstalled module 2 months later | `<product>ctl module restore <name> <dump>` from the kept dump and sidecar (status `Disabled`), then a separate enable; enabling before the restore is `409 MODULE_UNINSTALLED` |
| Data at 100×: `mod_inventory` has 200 M rows | Uninstall dump runs with `pg_dump -Fc` (no `-j`) in a job with progress, not in the request; `DROP SCHEMA` is a single fast statement; the preview reads `reltuples`, no table scan |
| Twice / parallel: two admins click uninstall | The first sets `Uninstalling` under `pg_advisory_xact_lock(hashtext('modules'))`; the second gets `409 MODULE_UNINSTALL_IN_PROGRESS`; after completion `409 MODULE_ALREADY_UNINSTALLED` |
| Uninstall while an upgrade or backup runs | The ops lock is held: `409 OPS_LOCK_HELD` (CLI exit `75`), `Status` back to `Disabled`, nothing dumped |
| Dump fails | The partial dump and sidecar are deleted, `Status` returns to `Disabled`, nothing dropped |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const AssertModuleName = (Name: string) => {
  if (!ModuleNameRe.test(Name) || !Modules.has(Name)) throw new AppError("MODULE_NOT_FOUND", 404, { Name })
}
const LockModules = (Tx: TTx) => Tx.execute(sql`select pg_advisory_xact_lock(hashtext('modules'))`)
const NotifyState = (Tx: TTx, Name: string) => Tx.execute(sql`select pg_notify('module_state', ${Name})`)

export const SetModuleState = async (Name: string, To: "Enabled" | "Disabled", ActorId: string) =>
  Db.transaction(async (Tx) => {
    AssertModuleName(Name)
    await LockModules(Tx)
    const [Row] = await Tx.select().from(ModuleStates).where(eq(ModuleStates.Name, Name))
    if (!Row) throw new AppError("MODULE_NOT_FOUND", 404, { Name })
    if (Row.Status === "Uninstalled") throw new AppError("MODULE_UNINSTALLED", 409, { Name })
    if (Row.Status === "Uninstalling") throw new AppError("MODULE_UNINSTALL_IN_PROGRESS", 409, { Name })
    if (Row.Status === To) return Row
    if (To === "Enabled") {
      if (!ActiveSnapshot.License?.Modules.includes(Name)) throw new AppError("MODULE_NOT_LICENSED", 403, { Name })
      if (ModuleHealth.get(Name) !== "Started") throw new AppError("MODULE_NOT_STARTABLE", 409, { Name, Health: ModuleHealth.get(Name) })
      await AssertDependenciesEnabled(Tx, Name)
      await RunPendingMigrations(Tx, Name)
    } else {
      await AssertNoEnabledDependents(Tx, Name)
    }
    await Tx.update(ModuleStates).set({ Status: To, UpdatedAt: new Date() }).where(eq(ModuleStates.Name, Name))
    await WriteAudit(Tx, ActorId, "Module.StateChanged", { Name, From: Row.Status, To })
    await NotifyState(Tx, Name)
    return { ...Row, Status: To }
  })
const BeginUninstall = (Name: string) =>
  Db.transaction(async (Tx) => {
    await LockModules(Tx)
    const [Row] = await Tx.select().from(ModuleStates).where(eq(ModuleStates.Name, Name))
    if (!Row) throw new AppError("MODULE_NOT_FOUND", 404, { Name })
    if (Row.Status === "Uninstalling") throw new AppError("MODULE_UNINSTALL_IN_PROGRESS", 409, { Name })
    if (Row.Status === "Uninstalled") throw new AppError("MODULE_ALREADY_UNINSTALLED", 409, { Name })
    if (Row.Status !== "Disabled") throw new AppError("MODULE_MUST_BE_DISABLED", 409, { Name })
    await AssertNoEnabledDependents(Tx, Name)
    await Tx.update(ModuleStates).set({ Status: "Uninstalling" }).where(eq(ModuleStates.Name, Name))
    await NotifyState(Tx, Name)
  })
const RestoreDisabled = (Name: string) =>
  Db.transaction(async (Tx) => {
    await LockModules(Tx)
    await Tx.update(ModuleStates).set({ Status: "Disabled" }).where(and(eq(ModuleStates.Name, Name), eq(ModuleStates.Status, "Uninstalling")))
    await NotifyState(Tx, Name)
  })
export const Uninstall = async (Name: string, Confirm: string, ActorId: string) => {
  AssertModuleName(Name)
  if (Confirm !== Name) throw new AppError("CONFIRMATION_MISMATCH", 400, "Type the module name")
  await AssertExported(Name)
  await AssertNotReferenced(Name)
  await BeginUninstall(Name)
  const Stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, "")
  const File = `${Config.ModuleBackups}/${Name}-${Stamp}.dump`
  try {
    await WithOpsLock(async () => {
      await PgEnvFromConfig((Env) => Run(["pg_dump", "-Fc", `--schema=mod_${Name}`, "-f", File], { Env }))
      const Journal = await Db.select().from(ModuleMigrations).where(eq(ModuleMigrations.Module, Name))
      await Bun.write(`${File}.json`, JSON.stringify(Journal))
      await Db.transaction(async (Tx) => {
        await LockModules(Tx)
        await Tx.execute(sql.raw(`drop schema "mod_${Name}" cascade`))
        await Tx.delete(ModuleMigrations).where(eq(ModuleMigrations.Module, Name))
        await Tx.update(ModuleStates).set({ Status: "Uninstalled" }).where(eq(ModuleStates.Name, Name))
        await WriteAudit(Tx, ActorId, "Module.Uninstalled", { Name, File })
        await NotifyState(Tx, Name)
      })
    })
  } catch (E) {
    rmSync(File, { force: true })
    rmSync(`${File}.json`, { force: true })
    await RestoreDisabled(Name)
    throw E
  }
}
```

Other stacks: Flyway or Liquibase per-module locations with the same ordering; the `ModuleMigrations` record and uninstall gates are unchanged.

## Verify

- [ ] `[M]` Disable then query the module's route: `404 MODULE_NOT_ENABLED`; the row count of `mod_<name>` tables is unchanged.
- [ ] `[M]` Editing an applied migration file stops the next upgrade with `MIGRATION_TAMPERED`.
- [ ] `[S]` Uninstall with a referencing module returns `409 MODULE_DATA_REFERENCED` and drops nothing.
- [ ] `[S]` After uninstall, the `.dump` and `.json` sidecar exist and `module restore <name> <dump>` brings the rows and journal back with `Status = Disabled`.
- [ ] `[S]` With the ops lock held, uninstall returns `409 OPS_LOCK_HELD`, the module is `Disabled` again and the schema is intact.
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
