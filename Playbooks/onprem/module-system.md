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

- One `Modules` registry (`Modules/Registry.ts`) is the only list of modules; no module is imported by name from core code outside it. Names match `^[a-z][a-z0-9_]{1,40}$` (canonical; every other file points here), validated at registry build and before any name reaches SQL or a path.
- A manifest has `Name`, `Version` (semver), `Requires` (core range), `DependsOn`, `Permissions`, `Routes`, `AlwaysAllowed` (the routes, as `"METHOD /path"`, that stay open when the subscription is `Expired`, e.g. `"GET /export"`), `Jobs`, `Menu`, `SettingsSchema`.
- Active = in the license `Modules[]` AND `ModuleStates.Status = 'Enabled'` (no `IsEnabled` column). Check at request time against one `ActiveSnapshot`: the verified `License` plus the `ModuleStates`, refreshed on license install, on a state change (`NOTIFY`) and at most every 60 s. The license state is never cached: it is computed per request with `StateOf(License, TrustedNow())` (`onprem/license-enforcement.md`).
- One `RequireModule` composes every gate: not in the license → `403 MODULE_NOT_LICENSED`; licensed but `Status` is not `Enabled` → `404 MODULE_NOT_ENABLED`; subscription `Expired` → `GET`/`HEAD`/`OPTIONS` (CORS preflight) pass, other methods `403 LICENSE_EXPIRED`, except routes in the manifest's `AlwaysAllowed` list (export always works; the exemption is a route flag, never an HTTP method). Order is fixed: unlicensed `403` and disabled `404` come before the expiry check, so an expired export of an unlicensed module is still `403`. No other guard checks modules.
- A module's tables live in schema `mod_<name>` (`mod_inventory`); core tables stay in `public`.
- No module reads or writes another module's or core's tables; it calls an exported service or listens to an event.
- Module settings live in `SystemSettings` under `Module.<Name>.*`, validated by the manifest's schema at save.

### Standard — adds

- Routes mount from the registry at boot under `/api/v1/<name>`; a guard middleware re-checks the active state on each request so enabling needs no restart.
- The UI menu comes from `GET /api/v1/modules/menu`: only active modules whose `Permissions` the user holds; the client never hard-codes module links.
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
| License lists HR but the admin never enabled it | `404 MODULE_NOT_ENABLED`, hidden from the menu, jobs idle |
| Module not in the license | `403 MODULE_NOT_LICENSED`, hidden from the menu |
| Admin enabled Accounting, then the subscription expired | After `Grace`, reads still pass, writes `403 LICENSE_EXPIRED`; data stays, `AlwaysAllowed` export routes work even if they are `POST` (`onprem/license-enforcement.md`) |
| Browser CORS preflight (`OPTIONS`) while `Expired` | Passes like a read; the real `POST` then gets `403 LICENSE_EXPIRED` |
| Module code needs a core table (e.g. users) | Calls `CoreApi.Users.GetByIds`; never selects from `public.Users` |
| Inventory needs a customer name from Sales | Sales exports `GetCustomerNames(Ids)`; Inventory lists `sales` in `DependsOn` |
| A module throws at boot | That module is marked `Failed` with the error; core and other modules start |
| Data at 100×: 50 modules, 5,000 routes | Registry built once at boot into a `Map`; the active check is one in-memory lookup in `ActiveSnapshot`, refreshed by `NOTIFY` and at most every 60 s |
| Twice / parallel: two admins enable the same module | Enable takes the global `pg_advisory_xact_lock(hashtext('modules'))`; the second waits, sees `Status = 'Enabled'`, returns the same final state, no double init |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type TModuleManifest = {
  Name: string
  Version: string
  Requires: string
  DependsOn: Record<string, string>
  Permissions: string[]
  AlwaysAllowed: string[]
  Menu: { Label: string; Path: string; Permission: string }[]
  SettingsSchema: z.ZodTypeAny
  Routes: () => Hono
}

export const Modules: Record<string, TModuleManifest> = {
  inventory: InventoryManifest,
  hr: HrManifest,
  accounting: AccountingManifest,
}

export const ModuleNameRe = /^[a-z][a-z0-9_]{1,40}$/

export type TStatus = "Enabled" | "Disabled" | "Uninstalling" | "Uninstalled"

export const ActiveSnapshot = {
  License: null as TLicense | null,
  Status: new Map<string, TStatus>(),
  Refresh(License: TLicense | null, Status: Map<string, TStatus>) {
    this.License = License
    this.Status = new Map(Status)
  },
}

export const RequireModule = (Name: string, AlwaysAllowed: readonly string[] = []): MiddlewareHandler => async (C, Next) => {
  const Snap = ActiveSnapshot
  if (!Snap.License?.Modules.includes(Name)) {
    throw new AppError("MODULE_NOT_LICENSED", 403, { Module: Name })
  }
  if (Snap.Status.get(Name) !== "Enabled") {
    throw new AppError("MODULE_NOT_ENABLED", 404, { Module: Name })
  }
  const IsRead = ["GET", "HEAD", "OPTIONS"].includes(C.req.method)
  const Route = `${C.req.method} ${C.req.path.slice(`/api/v1/${Name}`.length)}`
  if (!IsRead && !AlwaysAllowed.includes(Route)) {
    const { Now } = await TrustedNow()
    if (StateOf(Snap.License, Now) === "Expired") throw new AppError("LICENSE_EXPIRED", 403, { Module: Name })
  }
  await Next()
}

export const MountModules = (App: Hono) => {
  for (const [Name, Manifest] of Object.entries(Modules)) {
    if (ModuleHealth.get(Name) === "Failed") continue
    const Router = new Hono()
    Router.use("*", RequireModule(Name, Manifest.AlwaysAllowed))
    Router.route("/", Manifest.Routes())
    App.route(`/api/v1/${Name}`, Router)
  }
}
```

```ts
export const ModuleStates = pgTable("ModuleStates", {
  Name: text("Name").primaryKey(),
  Status: text("Status", { enum: ["Enabled", "Disabled", "Uninstalling", "Uninstalled"] }).notNull().default("Disabled"),
  InstalledVersion: text("InstalledVersion").notNull(),
  UpdatedAt: timestamp("UpdatedAt").notNull().defaultNow(),
})
```

Other stacks: NestJS dynamic modules with a guard on the module token; Laravel service providers registered from a config list; same rule, one registry and a request-time active check.

## Verify

- [ ] `[M]` A module in the license but not enabled returns `404 MODULE_NOT_ENABLED`; one not in the license returns `403 MODULE_NOT_LICENSED`.
- [ ] `[M]` With an `Expired` subscription a `GET` and an `OPTIONS` on a module route pass and a `POST` returns `403 LICENSE_EXPIRED`; a route listed in `AlwaysAllowed` passes with any method; an unlicensed module still returns `403 MODULE_NOT_LICENSED`.
- [ ] `[M]` `grep -rn "mod_" src/Modules/*/` shows each module touching only its own schema.
- [ ] `[S]` Enabling a module shows its menu entry without a restart.
- [ ] `[S]` Importing another module's inner file fails lint.
- [ ] `[A]` Connecting as the `mod_hr` role and selecting from `mod_inventory` is denied.

## Pitfalls

- **Enabled status without the license check** → a client unlocks paid modules from the database → active = licensed AND enabled, every request.
- **Routes mounted only when active at boot** → enabling needs a restart → mount all, guard per request.
- **Menu hard-coded in the frontend** → disabled modules leak links → serve the menu from the registry.
- **Module joins a core table "just once"** → core migrations break the module → use `CoreApi`.
- **One failing module aborts boot** → the whole client is down → isolate and mark `Failed`.

## Related

`architecture/modular-monolith.md` · `architecture/extension-points-plugins.md` · `onprem/module-compatibility.md` · `onprem/module-lifecycle-data.md` · `onprem/license-enforcement.md` · `onprem/client-customizations.md`
