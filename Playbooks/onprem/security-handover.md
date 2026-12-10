# Security handover for an enterprise client

- **Situation:** "send us your security questionnaire answers", the client's security team asks for an SBOM, pentest, CVE policy, hardening guide, data flows, encryption keys, audit log export; a procurement checklist before go-live.
- **Skip when:** a consumer or SMB install where nobody reviews security (still do the Minimum); we host the system (`security/INDEX.md`, `practices/prelaunch-security-checklist.md`).
- **Decision:** every release ships a security pack: a CycloneDX SBOM, a CI dependency scan result, a hardening guide and a patch policy (critical CVE fixed in a PATCH release within 7 days). Questionnaire answers live in one reusable document updated per release, not written fresh each time. The client owns the encryption keys (installer-generated, client may rotate), no data leaves their infrastructure, and the audit log is theirs to export.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any on-prem client: hardening guide, no outbound data, client-owned keys, `npm audit`-style scan in CI |
| Standard | Enterprise client: CycloneDX SBOM per release, CVE SLA, questionnaire document, audit log export, pentest support clause |
| Advanced | Bank, government or regulated: signed SBOM and provenance, annual third-party pentest report shared under NDA, security contact and PGP key, vulnerability disclosure policy |

## Rules

### Minimum — always, never cut

- Data never leaves client infrastructure: no outbound calls except those the client configured (SMTP, LDAP, their S3). No analytics, error reporting or update check by default (`onprem/onsite-backup-monitoring.md` §Telemetry, `onprem/update-delivery-signing.md`). State it in the doc and prove it with a firewall rule list.
- The client owns the keys: database and file encryption keys, backup key and TLS keys are generated on the target by the installer (`onprem/config-first-run.md`), never by us and never copied to us; at Advanced the client rotates them or owns them in their own KMS (`security/encryption-at-rest-key-rotation.md`, `security/secrets.md`).
- The hardening guide ships in the bundle (`docs/hardening.md`) and states: only TLS 1.2+ with the TLS config of `devops/nginx-tls.md`, ports (below), the service user, file permissions, no default credentials, disabled debug endpoints, `/metrics` internal only.
- Ports: `443` inbound (app), `5432` bound to localhost or the DB host only, `22` from the admin network only; outbound only to the client's LDAP, SMTP, backup target. Nothing else opens.
- Service user: a dedicated `product` system user, no shell, no sudo, owns `/var/lib/<product>`; `/etc/<product>` is `0750 root:<product>`, `config.toml` `0640`, `secrets/` files `0600`, release dir read-only (`devops/process-manager-systemd.md`, systemd `ProtectSystem=strict` with `LogsDirectory=`/`StateDirectory=`, `NoNewPrivileges=yes`).
- CI fails the release build on a known high or critical vulnerability without a documented exception (`security/dependency-supply-chain.md`, `practices/dependency-management.md`); the scan output is stored with the release.
- No default admin password: the first-run wizard forces the client to create the admin (`onprem/config-first-run.md`).

### Standard — adds

- An SBOM in CycloneDX JSON per release: `bunx @cyclonedx/cyclonedx-npm --output-format JSON --output-file sbom.cdx.json`, generated before `manifest.json`, hashed in it and so covered by the owner's Ed25519 signature (`onprem/release-bundle-installer.md`). Regenerate from the lockfile, never by hand.
- CVE patch SLA, in the contract (`onprem/pricing-contracts-sla.md`): critical (CVSS 9.0+, or exploited) fixed in a PATCH release within 7 days of disclosure or our awareness; high within 30 days; medium and low in the next minor release. Clock stops when we ship; the client's install window is theirs.
- Every patch release ships a one-line advisory: affected versions, CVE ids, fixed version, workaround if any, whether the app is reachable by the issue (VEX statement in the SBOM when not affected).
- Pentest support: the client may test a staging copy at any time with notice; we supply a test environment bundle and seed data, answer findings within 5 business days, and track them in a findings table with severity and fix release. Testing production needs a written window.
- Questionnaire answers live in `docs/security-questionnaire.md`: standard sections (data flow, encryption, access control, logging, vulnerability management, backup, subprocessors = none), each answer linking to evidence. One owner, reviewed every release, dated; a new questionnaire is answered by copying from it.
- Audit log export: admin-only `GET /admin/audit/export?from&to&format=ndjson|csv` and `<product>ctl audit export`, plus syslog forwarding; the chain can be verified offline with `<product>ctl audit verify` (`security/tamper-evident-audit.md`).
- Authentication paths are the client's: LDAP or SSO and MFA enforced by policy (`onprem/identity-ldap-sso.md`); session timeout and password policy in `SystemSettings`.
- Support access follows `onprem/remote-support-access.md`; the questionnaire answer is "none by default".

### Advanced — adds

- SBOM and the release signature are verifiable with a published public key; SLSA-style provenance statement for the build (`security/dependency-supply-chain.md`).
- Annual independent pentest, summary report under NDA, remediation status shared.
- A `security.txt`-style disclosure policy and a monitored security contact with a PGP key; a 90-day coordinated disclosure window.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Critical CVE in a transitive dependency we do not call | Ship the patch release anyway within 7 days, or publish a VEX "not affected" with the reason; do not stay silent |
| Client's scanner flags a library version we already patched in a backport | Answer from the SBOM and advisory; no argument without evidence |
| Client asks for source code review | Escrow or supervised review under NDA; never a standing repository grant |
| Client asks "does any data leave?" | Show the outbound allow-list and the firewall rule test; telemetry off |
| Data at 100x: audit log of 500 million rows | Export streams in time-bounded chunks, indexed on `At`; verification reads chain checkpoints, not the whole table |
| Twice / parallel: two audit exports run at once | Allowed up to 2 per instance; the third gets `429`; each streams from its own cursor |
| Client revokes our access after a breach elsewhere | Nothing to revoke: no standing access (`onprem/remote-support-access.md`) |
| Questionnaire asks for something we do not do (e.g. FIPS crypto) | Answer "no" plainly with the compensating control; never claim a certification we lack |

## Example — Standard, bash and systemd

```bash
#!/usr/bin/env bash
set -euo pipefail
bun install --frozen-lockfile
bunx @cyclonedx/cyclonedx-npm --output-format JSON --output-file dist/sbom.cdx.json
bun audit --audit-level=high
bun run scripts/make-manifest.ts dist
```

```ini
[Service]
User=product
Group=product
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
StateDirectory=product
LogsDirectory=product
CapabilityBoundingSet=
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
```

Other stacks: replace the SBOM generator (`cyclonedx-py`, `cyclonedx-gomod`); the CycloneDX output and the SLA stay.

## Verify

- [ ] `[M]` With outbound traffic blocked except configured hosts, the app runs and passes `doctor`.
- [ ] `[M]` `systemd-analyze security product.service` score is below 5.0 (OK to MEDIUM); service user has no shell.
- [ ] `[M]` CI fails when a high-severity advisory is introduced without an exception.
- [ ] `[S]` Every release has `sbom.cdx.json` in `manifest.json`; the signature verifies with the embedded public key.
- [ ] `[S]` `audit export` for last month matches `audit verify` on the same range.
- [ ] `[S]` `docs/security-questionnaire.md` carries the current release version and date.
- [ ] `[A]` The latest pentest summary and remediation status are in the client folder.

## Pitfalls

- **Answering each questionnaire from memory** → contradictory answers across clients → one maintained document.
- **SBOM generated from `package.json`, not the lockfile** → missing transitive versions → generate from the lockfile after install.
- **Patching in the next minor release** → misses the 7 day SLA → critical fixes go in a PATCH release on the supported line.
- **Keys kept in our vault** → the client does not own them, a review fails → generated on the target by the installer, never copied back; the client may rotate them or move them to their KMS.
- **Claiming "SOC 2" or "ISO 27001" by association** → legal exposure → state only what we hold.
- **`ProtectSystem` skipped for convenience** → a compromised app can write anywhere → fix `StateDirectory=` and `LogsDirectory=` instead.

## Related

`onprem/release-bundle-installer.md` · `onprem/update-delivery-signing.md` · `onprem/remote-support-access.md` · `onprem/onsite-backup-monitoring.md` · `onprem/pricing-contracts-sla.md` · `onprem/handover-docs-training.md` · `security/dependency-supply-chain.md` · `security/encryption-at-rest-key-rotation.md` · `security/tamper-evident-audit.md` · `security/secrets.md` · `security/threat-modelling.md` · `practices/prelaunch-security-checklist.md`
