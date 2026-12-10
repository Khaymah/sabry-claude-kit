# Module system for on-prem products

- **Situation:** "the product has Inventory, HR and Accounting and each client buys different ones", "enable a module per client", "how do we structure modules inside one release".
- **Skip when:** every client gets every feature (use plain folders from `architecture/modular-monolith.md`); the need is one client's special behaviour (`onprem/client-customizations.md`).
- **Decision:** one release holds the core plus our own modules, each declared in a typed `Modules` registry with a manifest; a module is active only when the license lists it AND an admin enabled it. A module owns its Postgres schema `mod_<name>`, talks to the core and other modules only through exported services and events, and its routes are mounted from the registry. Names and limits are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Two or three modules, one developer, modules never depend on each other |
| Standard | Modules depend on each other, several clients with different bundles, license-gated |
| Advanced | Several developers own modules; boundaries enforced at the database role and in CI |

## Rules

### Minimum — always, never cut

- One `Modules` registry (`Modules/Registry.ts`) is the only list of modules; no module is imported by name from core code outside it.
- A manifest has `Name`, `Version` (semver), `Requires` (core range), `DependsOn`, `Permissions`, `Routes`, `Jobs`, `Menu`, `SettingsSchema`.
- Active = in the license `Modules[]` AND `IsEnabled` in `ModuleStates`; either missing → inactive. Check at request time, never cache past 60 s.
- A request to an inactive module returns `404 MODULE_NOT_ENABLED`; the body names the module, never says "license".
- A module's tables live in schema `mod_<name>` (`mod_inventory`); core tables stay in `public`.
- No module reads or writes another module's or core's tables; it calls an exported service or listens to an event.
- Module settings live in `SystemSettings` under `Module.<Name>.*`, validated by the manifest's schema at save.

### Standard — adds

- Routes mount from the registry at boot under `/api/<name>`; a guard middleware re-checks the active state on each request so enabling needs no restart.
- The UI menu comes from `GET /api/modules/menu`: only active modules whose `Permissions` the user holds; the client never hard-codes module links.
- Jobs register through the manifest; the scheduler skips jobs of inactive modules (`onprem/module-lifecycle-data.md`).
- Cross-module calls use the other module's `index.ts` service; the importer must list it in `DependsOn`, enforced by lint (`no-restricted-imports`).
- Module permissions are namespaced `inventory.items.write` and merged into the core role editor.
- Events cross modules through the `Outbox` (`architecture/events-side-effects.md`); a handler for an inactive module is skipped, not failed.

### Advanced — adds

- One database role per module with grants only on its `mod_<name>` schema plus the core service functions it needs; a forbidden join fails in Postgres.
- A CI check rebuilds the module graph from imports and fails when it differs from the manifests.
- Contract tests per exported service (`onprem/module-compatibility.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| License lists HR but the admin never enabled it | Inactive: `404 MODULE_NOT_ENABLED`, hidden from the menu, jobs idle |
| Admin enabled Accounting, then the license expired | Inactive after the grace period; data stays, export still works (`onprem/license-enforcement.md`) |
| Module code needs a core table (e.g. users) | Calls `CoreApi.Users.GetByIds`; never selects from `public.Users` |
| Inventory needs a customer name from Sales | Sales exports `GetCustomerNames(Ids)`; Inventory lists `sales` in `DependsOn` |
| A module throws at boot | That module is marked `Failed` with the error; core and other modules start |
| Data at 100×: 50 modules, 5,000 routes | Registry built once at boot into a `Map`; the active check is one in-memory lookup refreshed by `NOTIFY`, no query per request |
| Twice / parallel: two admins enable the same module | Unique `ModuleStates.Name`; one `UPDATE ... WHERE IsEnabled = false` wins, the other gets the same final state, no double init |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TModuleManifest = {
  Name: string
  Version: string
  Requires: string
  DependsOn: Record<string, string>
  Permissions: string[]
  Menu: { Label: string; Path: string; Permission: string }[]
  SettingsSchema: z.ZodTypeAny
  Routes: () => Hono
}

export const Modules: Record<string, TModuleManifest> = {
  inventory: InventoryManifest,
  hr: HrManifest,
  accounting: AccountingManifest,
}

export const IsActive = (Name: string) =>
  ActiveSnapshot.Licensed.has(Name) && ActiveSnapshot.Enabled.has(Name)

export const RequireModule = (Name: string): MiddlewareHandler => async (C, Next) => {
  if (!IsActive(Name)) {
    throw new AppError(404, "MODULE_NOT_ENABLED", `Module ${Name} is not enabled`)
  }
  await Next()
}

export const MountModules = (App: Hono) => {
  for (const [Name, Manifest] of Object.entries(Modules)) {
    if (ModuleHealth.get(Name) === "Failed") continue
    const Router = new Hono()
    Router.use("*", RequireModule(Name))
    Router.route("/", Manifest.Routes())
    App.route(`/api/${Name}`, Router)
  }
}
```

```ts
export const ModuleStates = pgTable("ModuleStates", {
  Name: text("Name").primaryKey(),
  IsEnabled: boolean("IsEnabled").notNull().default(false),
  Status: text("Status").notNull().default("Disabled"),
  InstalledVersion: text("InstalledVersion").notNull(),
  UpdatedAt: timestamp("UpdatedAt").notNull().defaultNow(),
})
```

Other stacks: NestJS dynamic modules with a guard on the module token; Laravel service providers registered from a config list; same rule, one registry and a request-time active check.

## Verify

- [ ] `[M]` A module in the license but not enabled returns `404 MODULE_NOT_ENABLED` on its routes.
- [ ] `[M]` `grep -rn "mod_" src/Modules/*/` shows each module touching only its own schema.
- [ ] `[S]` Enabling a module shows its menu entry without a restart.
- [ ] `[S]` Importing another module's inner file fails lint.
- [ ] `[A]` Connecting as the `mod_hr` role and selecting from `mod_inventory` is denied.

## Pitfalls

- **Enabled flag without the license check** → a client unlocks paid modules from the database → active = licensed AND enabled, every request.
- **Routes mounted only when active at boot** → enabling needs a restart → mount all, guard per request.
- **Menu hard-coded in the frontend** → disabled modules leak links → serve the menu from the registry.
- **Module joins a core table "just once"** → core migrations break the module → use `CoreApi`.
- **One failing module aborts boot** → the whole client is down → isolate and mark `Failed`.

## Related

`architecture/modular-monolith.md` · `architecture/extension-points-plugins.md` · `onprem/module-compatibility.md` · `onprem/module-lifecycle-data.md` · `onprem/license-enforcement.md` · `onprem/client-customizations.md`
