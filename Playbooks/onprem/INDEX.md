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
| Version numbers, LTS vs current, support window, changelog and deprecation | `versioning-release-channels.md` |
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
