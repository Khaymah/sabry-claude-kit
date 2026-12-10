# Module compatibility and versions

- **Situation:** "will this module work with that core", "module B needs module A", "we changed an internal API and Accounting broke", "refuse to start a broken module".
- **Skip when:** the product has no modules, or modules never call each other or `CoreApi`.
- **Decision:** every module has a semver `Version` and declares `Requires` (a range of the core's `CoreApi` version) and `DependsOn` (module → range). At boot the registry validates the whole graph; a module with a missing dependency, a cycle or a version mismatch is not started and shows an explicit error, while the core and healthy modules start. Names and ranges are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Modules share one release version and never depend on each other |
| Standard | Modules depend on each other or on `CoreApi`; the boot validation below |
| Advanced | Client-specific modules ship in the same release (`onprem/client-customizations.md`) or partners build on `CoreApi` |

## Rules

### Minimum — always, never cut

- The core exports a constant `CoreApiVersion` (semver, separate from the product version); it changes only with the rules below.
- Each manifest has `Requires: ">=3.2 <4"`; at boot a module whose range excludes `CoreApiVersion` has health `Incompatible` and is not started. Health (`TModuleHealth`, owned by `onprem/module-system.md`) is separate from `Status`: `Started`, `Failed`, `Incompatible`, `DependencyFailed`, `CycleDetected`, `MigrationFailed`.
- A module version bump follows semver: removed or changed exported service = major, new export = minor, fix = patch.
- A refused module never stops the core; the error is logged once and shown in the admin console.

### Standard — adds

- `DependsOn: { inventory: ">=2.0 <3" }`: `ValidateGraph` runs in this order: core range (`CORE_VERSION_MISMATCH` → `Incompatible`, the module's dependencies are then skipped); per dependency, missing module (`DEPENDENCY_MISSING`) or version mismatch (`DEPENDENCY_VERSION_MISMATCH`) → `DependencyFailed`; cycles (`CYCLE_DETECTED` → `CycleDetected`); finally `DEPENDENCY_FAILED` is propagated to every dependent of a failed module until nothing changes. A module keeps one error, the last one set. The cycle path starts at the lexicographically smallest node on the cycle, so it is the same on every boot.
- A module is started only after all its dependencies are `Started`, in topological order; a failed dependency marks its dependents `DependencyFailed`. Routes mount only for health `Started`.
- Enabling a module whose health is not `Started` → `409 MODULE_NOT_STARTABLE`; whose dependency is disabled → `409 MODULE_DEPENDENCY_DISABLED` with the list; disabling a module others depend on while they are enabled → `409 MODULE_HAS_DEPENDENTS`.
- Cross-module imports are limited to the dependency's `index.ts`; undeclared imports fail lint.
- Contract tests per exported service and per `CoreApi` function run in CI against every module in the release.
- Breaking `CoreApi` change rules: deprecate in a minor release (keep the old function, log a `Deprecated` warning once per module), remove only in the next major; a removal in a minor fails the contract tests.
- `GET /api/v1/modules` returns `{ Name, Version, Status, Health, Error }` per module for support (`onprem/diagnostics-support-bundle.md`).

### Advanced — adds

- `CoreApi` has a snapshot file (`CoreApi.snapshot.json`) generated from exported types; CI fails on a diff that is not accompanied by the matching version bump.
- A compatibility matrix (module versions × core versions) is generated at release and shipped in `manifest.json`.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Accounting needs `inventory >=2.0 <3`, release has 3.0 | Accounting `DependencyFailed` with `DEPENDENCY_VERSION_MISMATCH: inventory 3.0.0 not in >=2.0 <3`; core starts |
| HR depends on `payroll`, which is not in the release | `DEPENDENCY_MISSING: payroll`, health `DependencyFailed`; HR not started |
| A needs B, B needs A | Both `CycleDetected` with the path `a -> b -> a` (starts at the smallest name, whatever the manifest order); neither starts. A module that only leads into a cycle is `DependencyFailed`, not cyclic |
| Admin enables Accounting while Inventory is disabled | `409 MODULE_DEPENDENCY_DISABLED`, body lists `inventory` |
| Core removes `CoreApi.Users.GetById` in 3.3 | Contract test fails; keep it deprecated until 4.0 |
| Data at 100×: 100 modules, 400 dependency edges | One topological sort at boot, O(modules + edges); result cached, no per-request graph work |
| Twice / parallel: two admins enable A and B (B needs A) at once | Enable and disable both take the global `pg_advisory_xact_lock(hashtext('modules'))` and re-check dependencies and dependents inside it; the orders serialise, so enable B / disable A cannot both pass; the loser gets `409` |

## Example — Standard, Bun + Hono + Drizzle

```ts
import { satisfies } from "semver"

export type TModuleError = { Code: string; Detail: string }

export const ValidateGraph = (Manifests: TModuleManifest[], CoreApiVersion: string) => {
  const Errors = new Map<string, TModuleError>()
  const ByName = new Map(Manifests.map((M) => [M.Name, M]))

  for (const M of Manifests) {
    if (!satisfies(CoreApiVersion, M.Requires)) {
      Errors.set(M.Name, { Code: "CORE_VERSION_MISMATCH", Detail: `${M.Requires} vs core ${CoreApiVersion}` })
      continue
    }
    for (const [Dep, Range] of Object.entries(M.DependsOn)) {
      const D = ByName.get(Dep)
      if (!D) Errors.set(M.Name, { Code: "DEPENDENCY_MISSING", Detail: Dep })
      else if (!satisfies(D.Version, Range)) {
        Errors.set(M.Name, { Code: "DEPENDENCY_VERSION_MISMATCH", Detail: `${Dep} ${D.Version} not in ${Range}` })
      }
    }
  }

  const State = new Map<string, number>()
  const Visit = (Name: string, Path: string[]): void => {
    if (State.get(Name) === 2) return
    if (State.get(Name) === 1) {
      const Cycle = Path.slice(Path.indexOf(Name))
      const First = [...Cycle].sort()[0] ?? Name
      const At = Cycle.indexOf(First)
      const Detail = [...Cycle.slice(At), ...Cycle.slice(0, At), First].join(" -> ")
      for (const N of Cycle) Errors.set(N, { Code: "CYCLE_DETECTED", Detail })
      return
    }
    State.set(Name, 1)
    for (const Dep of Object.keys(ByName.get(Name)?.DependsOn ?? {}).sort()) {
      if (ByName.has(Dep)) Visit(Dep, [...Path, Name])
    }
    State.set(Name, 2)
  }
  for (const Name of [...ByName.keys()].sort()) Visit(Name, [])

  let Changed = true
  while (Changed) {
    Changed = false
    for (const M of Manifests) {
      if (Errors.has(M.Name)) continue
      const Bad = Object.keys(M.DependsOn).find((D) => Errors.has(D))
      if (Bad) {
        Errors.set(M.Name, { Code: "DEPENDENCY_FAILED", Detail: Bad })
        Changed = true
      }
    }
  }
  return Errors
}

const HealthOf = (Code: string): TModuleHealth =>
  Code === "CORE_VERSION_MISMATCH" ? "Incompatible" : Code === "CYCLE_DETECTED" ? "CycleDetected" : "DependencyFailed"

export const BootModules = (Manifests: TModuleManifest[], Core: string) => {
  const Errors = ValidateGraph(Manifests, Core)
  ModuleHealth.clear()
  for (const M of Manifests) {
    const E = Errors.get(M.Name)
    ModuleHealth.set(M.Name, E ? HealthOf(E.Code) : "Started")
    if (E) console.error(JSON.stringify({ Level: "error", Module: M.Name, ...E }))
  }
  return Errors
}
```

Other stacks: Gradle or npm-style resolution for the same ranges; the boot check and codes stay identical.

## Verify

- [ ] `[M]` A module with `Requires: ">=9"` is `Incompatible` and the core still serves `/healthz`.
- [ ] `[S]` A fixture with a cycle and one with a missing dependency each produce their own error code at boot.
- [ ] `[S]` Enabling a module with a disabled dependency returns `409`.
- [ ] `[S]` CI contract tests fail when a `CoreApi` function is removed in a minor.
- [ ] `[A]` The snapshot diff check fails without a version bump.

## Pitfalls

- **Comparing the product version to `Requires`** → every release breaks modules → compare against `CoreApiVersion`.
- **Refusing to start the whole app on a bad module** → one module takes the client down → isolate per module.
- **Silent skip of a failed module** → support sees an empty menu with no cause → store and show the error code.
- **Removing a core function in a minor** → modules break at the client → deprecate one minor, remove at the next major.
- **Range checked only at install** → a core upgrade breaks it later → validate at every boot.

## Related

`onprem/module-system.md` · `onprem/module-lifecycle-data.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/versioning-release-channels.md` · `quality/maintainability/module-boundaries.md`
