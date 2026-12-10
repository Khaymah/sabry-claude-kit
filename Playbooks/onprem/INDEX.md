# On-prem playbooks

A product the client installs on their own servers (on-prem, self-hosted, air-gapped), with our own modules enabled per client by a signed license. Pick 1–3 files whose situation matches the task. Paths in this table are relative to this folder; paths inside playbooks are relative to `Playbooks/`. Server basics (VPS, systemd, Nginx, Postgres, backups) live in `devops/` and are linked, not repeated. Plugins written by tenants of a SaaS: `architecture/extension-points-plugins.md`.

## Decision and architecture

| Situation | File |
|---|---|
| A client asks to install the product on their servers; SaaS, on-prem or hybrid; is it worth it | `when-onprem.md` |
| One codebase for SaaS and on-prem; differences behind ports; never a fork or branch per client | `single-codebase-deploy-modes.md` |
| Which OS, Postgres and hardware we support; preflight `doctor`; Windows Server requests | `supported-environments.md` |
| Bootstrap config vs SystemSettings, secrets generated at install, first-run wizard and first admin | `config-first-run.md` |
| Enterprise client wants login with their Active Directory / LDAP / SAML / OIDC IdP | `identity-ldap-sso.md` |

## Packaging and install

| Situation | File |
|---|---|
| Building the release tarball and the installer: binary, migrations, manifest, systemd, Nginx, uninstall | `release-bundle-installer.md` |
| The client's network has no internet: vendored everything, no CDN, bundles moved on USB | `air-gapped-offline.md` |
| Client IT requires Kubernetes / OpenShift / Helm: image and chart from the same release | `client-container-platforms.md` |

## Modules (plugins)

| Situation | File |
|---|---|
| Core plus modules enabled per license; registry, manifest, boundaries, schema per module | `module-system.md` |
| Module versions, core API version, dependencies between modules, refusing an incompatible one | `module-compatibility.md` |
| Enable, disable, uninstall a module; per-module migrations; what happens to its data | `module-lifecycle-data.md` |
| One client wants special behaviour without a fork, and it must survive upgrades | `client-customizations.md` |
| The client or partners want to write their own plugins; SDK, isolation, signing | `third-party-plugin-sdk.md` |

## Updates

| Situation | File |
|---|---|
| Version numbers, which versions we still patch (last two minors), changelog and deprecation | `versioning-release-channels.md` |
| Getting updates to clients: offline bundle, optional update server, signatures, refusing downgrades | `update-delivery-signing.md` |
| Running an upgrade at the client: preflight, backup, migrations, health check, automatic rollback | `upgrade-migrations-rollback.md` |
| Which client runs which version; backports, hotfixes across installs, end of life | `fleet-version-tracking.md` |

## Licensing

| Situation | File |
|---|---|
| License key / file, offline activation, instance binding, renewal, issuing licenses | `license-file-activation.md` |
| License expired, grace period, read-only mode, clock rollback, tampering | `license-enforcement.md` |
| Counting seats / named users, usage reports, annual true-up | `seats-usage-reporting.md` |

## Support and operations at the client

| Situation | File |
|---|---|
| Health page, support bundle with redacted config and logs, debugging without access | `diagnostics-support-bundle.md` |
| Remote support: time-boxed access granted by the client, audit, no backdoor | `remote-support-access.md` |
| Built-in backup and restore, metrics for the client's Zabbix/Prometheus, opt-in telemetry | `onsite-backup-monitoring.md` |
| The client's security team: SBOM, CVE patch SLA, pentest, hardening guide, questionnaire | `security-handover.md` |

## Commercial and handover

| Situation | File |
|---|---|
| Pricing on-prem: license, annual maintenance (AMC), implementation fee, SLA tiers, escrow | `pricing-contracts-sla.md` |
| What ships with every install: install, admin and upgrade guides, runbooks, acceptance, training | `handover-docs-training.md` |

## Shared conventions

Every file in this folder follows these. A file that needs something else says why.

| Topic | Convention |
|---|---|
| Layout | Releases in `/opt/<product>/releases/<version>/` with a `current` symlink · data in `/var/lib/<product>/` · logs in `/var/log/<product>/` · `/etc/<product>/` is `0750 root:<product>`, `config.toml` is `0640`, `secrets/` holds `session.key`, `encryption.key`, `db.pass` and `instance.key` at `0600 <product>:<product>`. The only env var is `PRODUCT_CONFIG` (path to `config.toml`). The DB connection is built from `config.toml` plus `secrets/db.pass` and is never passed on argv |
| Postgres roles | The installer creates `<product>_migrator` (owns the schemas, runs migrations) and `<product>_app` (DML only) |
| Units | `<product>-api.service` and `<product>-worker.service` under `<product>.target`; `ctl` starts and stops the target |
| CLI | `<product>ctl`, compiled in the release under `bin/` and symlinked to `/usr/local/bin`. Commands: `install` · `upgrade` · `rollback` · `backup` · `restore` · `doctor` · `status` · `support-bundle` · `license request\|install\|show` · `module enable\|disable\|uninstall` · `version` |
| Operation lock | `install`, `upgrade`, `rollback`, `backup`, `restore` and `module uninstall` take `flock /run/<product>/ops.lock`; if another one holds it they exit `75`. Other exit codes: `0` OK, `1` a failed check or error |
| `doctor` | Prints one line per check (`OK` / `WARN` / `FAIL`), runs every check, and exits `1` if any `FAIL`. The upgrade runs it as preflight. Disk rule (the only formula): free space on the `/var/lib` volume is ≥ 2 × the DB size + 2 × the bundle size |
| Bundle integrity | CI builds an **unsigned** bundle. `manifest.json` lists the sha256 of every file, including the SBOM, which is generated before the manifest. The owner signs `manifest.json` on their own machine (`bun scripts/sign-release.ts`); the private key is never in CI. Trusted public keys are compiled into the binary. Verify the signature, then every hash, and reject any file not in the manifest. There is no `SHA256SUMS` |
| Versions | semver. A client-specific build uses build metadata: `4.2.1+acme.1`. Patches go to the **last two minor lines** only; there is no LTS |
| License | Signed JSON (Ed25519 over the raw payload bytes): `LicenseId`, `Type` (`Perpetual\|Subscription`), `Customer`, `InstanceId`, `InstancePublicKey`, `Environment` (`Production\|Staging`; staging gets its own license), `Edition` (`Standard\|Enterprise`), `Modules[]`, `Seats`, `IssuedAt`, `ExpiresAt` (null for Perpetual), `SupportUntil`. Stored in the `Licenses` table, installed through the UI or `ctl license install` |
| License states | `Valid` · `Expiring` (30 days) · `Grace` (14 days) · `Expired`, written exactly so in the API, the UI and logs. **Perpetual never expires**: `SupportUntil` only blocks bundles built after it (`SUPPORT_EXPIRED`) and support. Subscription `Expired` makes licensed modules read-only (writes `403 LICENSE_EXPIRED`); login, export and backup always work |
| Lapsed AMC | The product keeps running. No updates and no fixes; one notice per critical CVE; renewing after a lapse carries a reinstatement fee |
| Modules | Name `^[a-z][a-z0-9_]{1,40}$`, schema `mod_<name>`, client modules `client_<code>`. One `ModuleStates.Status` column (`Enabled\|Disabled\|Uninstalling\|Uninstalled`); there is no `IsEnabled`. Enable, disable and uninstall take `pg_advisory_xact_lock(hashtext('modules'))` and re-check dependencies inside it. One `RequireModule` (in `module-system.md`): not in the license → `403 MODULE_NOT_LICENSED`; licensed but not enabled → `404 MODULE_NOT_ENABLED`; subscription expired → `GET`/`HEAD`/`OPTIONS` pass, writes `403 LICENSE_EXPIRED`, except routes on the manifest's `AlwaysAllowed` list (exports). Unlicensed and disabled are checked before expiry |
| Errors | `AppError("CODE", status, details?)`, defined once as in the snippet below; body shape from `backend/api/error-format.md`. Bundle errors: `BUNDLE_SIGNATURE_INVALID` · `BUNDLE_HASH_MISMATCH` · `DOWNGRADE_REFUSED` (the same version needs `--reinstall`) · `UPGRADE_PATH_UNSUPPORTED` · `UPGRADE_IN_PROGRESS` · `SUPPORT_EXPIRED` |
| HTTP | The API lives under `/api/v1/…` (`/api/v1/system/…`, `/api/v1/modules`, `/api/v1/<module>/…`); admin screens are under `/admin/…`. Anonymous `GET /healthz` returns `{ "status": "ok" \| "fail" }` only; the detail is at `GET /api/v1/system/status` (admin) and in `ctl status` |
| Network | `DeployMode` (`Saas\|OnPrem`) is a boot value. `SystemSettings` key `Network.Mode` is `Online` or `AirGapped`. No outbound call by default. **Hybrid** (our control plane) is opt-in by contract and the `Hybrid.Enabled` setting; license, upgrades and support still work fully offline |
| Upgrade order | verify → extract → `doctor` → maintenance on → stop → backup (`pg_dump -Fc` after stop; a failed backup aborts) → migrate (core, then modules by dependency) → switch `current` → start → `/healthz` plus a version check → on failure: stop, switch `current` back, restore into a recreated database, start |
| Vendor side | Tables `Installations` and `Releases` |
| `pg_dump` | `-Fc` with no `-j`; parallel dumps only with `-Fd` |
| AppError | Snippet below; unknown errors become `500 INTERNAL` with no detail |

```ts
export class AppError extends Error {
  constructor(public Code: string, public Status: number, public Details?: unknown) { super(Code) }
}

App.onError((Err, C) => {
  const E = Err instanceof AppError ? Err : new AppError("INTERNAL", 500)
  return C.json({ Success: false, Error: { Code: E.Code, Message: E.Code, Details: E.Details } }, E.Status as ContentfulStatusCode)
})
```
