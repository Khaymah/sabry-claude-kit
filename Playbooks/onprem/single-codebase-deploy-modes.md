# One codebase, SaaS and on-prem

- **Situation:** "the same product for SaaS and for the bank's server", "on-prem has no Stripe and no S3", "should we branch for this client", `if (Client === "x")` appearing, a feature that works on our cloud but not on theirs.
- **Skip when:** the product will never be installed outside our infrastructure; or a client truly needs a different product (that is a new project, not a mode).
- **Decision:** one repository and one release pipeline produce both editions. A `DeployMode` (`Saas | OnPrem`) is read once at boot from the bootstrap config, and every difference lives behind a port with one adapter per mode (billing, email, storage, auth, telemetry), chosen in one composition file. No fork, no branch, no `if (DeployMode === ...)` outside that file. Single-tenant on-prem keeps `TenantId` on every table and filter, with exactly one tenant row.

## Levels

| Level | Pick when |
|---|---|
| Minimum | First on-prem client; two or three differences (billing off, local storage, no telemetry) |
| Standard | Several on-prem clients; all five ports with adapters per mode and tests running in both modes |
| Advanced | Air-gapped or regulated clients: `Network.Mode = AirGapped` and `Hybrid.Enabled` as settings (never a third deploy flag), CI matrix over every port combination |

## Rules

### Minimum — always, never cut

- `DeployMode` is parsed with Zod from `/etc/<product>/config.toml` at boot, frozen, and the process exits with code 78 if it is missing or unknown. It is never changed at runtime and never read from a request.
- Mode-specific behaviour exists only as a port implementation selected in `Composition.ts`. A grep for `DeployMode` outside that file and the config loader finds nothing.
- Never create a branch, tag or repository per client. A client-only need becomes a licence module, a setting or a port adapter available to all (`architecture/extension-points-plugins.md`).
- Keep `TenantId` columns, filters and tests unchanged in on-prem; the install seeds one tenant. Removing them blocks a later merge into SaaS and breaks every shared query.
- On-prem adapters never call a host outside the client network unless the setting for it is on and the client allowed the host. Offline behaviour is the `SystemSettings` key `Network.Mode` (`Online|AirGapped`) and the opt-in `Hybrid.Enabled`; there are only two deploy values (`Saas|OnPrem`) and no third mode flag.

### Standard — adds

- Ports and their on-prem adapter: `Billing` (none: the signed licence stored in the `Licenses` table instead of Stripe), `Email` (client SMTP relay), `Storage` (local disk under `/var/lib/<product>/files`, `devops/local-disk-file-storage.md`), `Auth` (local plus LDAP and SSO, `onprem/identity-ldap-sso.md`), `Telemetry` (off by default, opt-in support bundle).
- CI runs the whole test suite twice, `DeployMode=Saas` and `DeployMode=OnPrem`, against the same migrations. A test that passes in one mode only fails the build.
- Features unavailable in a mode return `404 FEATURE_NOT_AVAILABLE`, hidden in the UI through the capabilities endpoint, never a half-working screen.
- The web build is identical in both modes; the UI asks `GET /api/v1/capabilities` at load instead of baking a mode at build time.
- Background jobs that need our cloud (usage push, release check) are registered only when their adapter is enabled.

### Advanced — adds

- Contract tests run against every adapter of a port (`Fake`, `Saas`, `OnPrem`) so a new adapter cannot drift from the port type.
- A schema parity check fails CI if the SaaS and on-prem migration sets differ.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client asks for a feature only they want | Built as a licence module or setting, merged to main, off for everyone else |
| On-prem calls a Stripe webhook route | Route not mounted in `OnPrem`; `404`, nothing parsed |
| Config says `DeployMode = "onprem"` (wrong case) | Boot fails with a clear message and exit code 78; no default guessed |
| Single-tenant install later joins our SaaS | Its data imports under a new `TenantId`; works because every row already had one |
| Data at 100× (client has 100× the rows of a SaaS tenant) | Same indexes and queries; the on-prem sizing row in the matrix decides hardware (`onprem/supported-environments.md`) |
| Twice / in parallel: two requests during boot before the mode is read | Server starts listening only after `Composition` resolves; no request sees a half-built port set |
| A developer adds `if (DeployMode === "OnPrem")` in a service | Lint rule `no-restricted-syntax` on the identifier fails CI |

## Example — Standard, Bun + Hono + Drizzle

```ts
export const DeployMode = z.enum(["Saas", "OnPrem"])
export type TDeployMode = z.infer<typeof DeployMode>

export type TBillingPort = {
  CanUse(Feature: string, TenantId: string): Promise<boolean>
}
export type TStoragePort = {
  Put(Key: string, Body: Uint8Array): Promise<void>
  Get(Key: string): Promise<Uint8Array | null>
}

export function Compose(Mode: TDeployMode, Config: TBootConfig) {
  if (Mode === "Saas") {
    return {
      Billing: new StripeBilling(Config.Stripe),
      Storage: new S3Storage(Config.S3),
      Telemetry: new SentryTelemetry(Config.Sentry),
    }
  }
  return {
    Billing: new LicenseBilling(LicenseRepository),
    Storage: new LocalDiskStorage(Config.DataDir),
    Telemetry: new NoTelemetry(),
  }
}

export const Capabilities = (Ports: ReturnType<typeof Compose>) => ({
  Billing: !(Ports.Billing instanceof LicenseBilling),
  Telemetry: !(Ports.Telemetry instanceof NoTelemetry),
})
```

`LicenseRepository` reads the active row of the `Licenses` table (`onprem/license-file-activation.md`); `Network.Mode` is read from `SystemSettings` by the adapters that could call out, not by `Compose`. Boot calls `DeployMode.parse(Config.DeployMode)` then `Compose` once and passes the result to Hono through `c.var`. Lint rule: `no-restricted-syntax` selecting `Identifier[name="DeployMode"]` outside `Composition.ts` and `Config/Boot.ts`.

## Verify

- [ ] `[M]` `grep -rn "DeployMode" Src/ | grep -v "Composition.ts\|Boot.ts"` finds nothing.
- [ ] `[M]` Starting with an unknown mode exits 78 and prints the allowed values.
- [ ] `[M]` On-prem install has a tenant row and every query filters by `TenantId`.
- [ ] `[S]` CI runs the suite under both modes and both pass.
- [ ] `[S]` `GET /api/v1/capabilities` in `OnPrem` shows billing and telemetry as false.
- [ ] `[A]` Adapter contract tests pass for every adapter of every port.

## Pitfalls

- **A client branch "just for this deal"** → upgrades stop merging, bugs fixed twice → licence module or setting in main.
- **Scattering `if (OnPrem)` through services** → untestable mode matrix → ports and one composition file.
- **Dropping `TenantId` in single-tenant installs** → two schemas to maintain, no path back to SaaS → keep columns, seed one tenant.
- **Baking the mode into the web build** → two frontend artifacts → capabilities endpoint at runtime.

## Related

`architecture/ports-adapters.md` · `architecture/modular-monolith.md` · `architecture/extension-points-plugins.md` · `architecture/configuration-strategy.md` · `onprem/config-first-run.md` · `onprem/module-system.md` · `onprem/client-customizations.md` · `onprem/when-onprem.md`
