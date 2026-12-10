# Diagnostics and support bundle

- **Situation:** "the client says it's slow, we cannot see their server", "send us the logs", "what version are they on", a `/admin/system` health page, `<product>ctl doctor`, a support bundle, "debug logging on the client's box without leaving it on".
- **Skip when:** we host the system ourselves (use `devops/monitoring-logs.md` and `quality/observability/`); the client already ships logs to our stack.
- **Decision:** the vendor cannot see inside a client install, so the product diagnoses itself: an admin-only `/admin/system` page, `GET /api/v1/system/status` and `<product>ctl doctor` run the same checks, and `<product>ctl support-bundle` writes one tarball (redacted config, versions, doctor output, the last 50 MB of PII-scrubbed logs, upgrade logs, migration state, never business data) that the client reviews and sends themselves. Logs are structured JSON with a request id; debug level is temporary and reverts on its own.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any on-prem client: `doctor`, `/admin/system`, request ids in logs, support bundle without data |
| Standard | Paying client with a support contract: scrubbed logs, bundle manifest the client can inspect, auto-reverting debug level, last errors on the page |
| Advanced | Regulated or air-gapped client: bundle encrypted to a vendor support key, bundle contents allow-listed per client, every bundle and debug change in the audit log |

## Rules

### Minimum — always, never cut

- One check list, `Doctor`, used by `/admin/system`, `GET /api/v1/system/status` and `<product>ctl doctor` (which prints `OK`, `WARN`, `FAIL` and exits `1` on any `FAIL`); each check returns `{ Name, Status: "OK"|"WARN"|"FAIL", Detail }`. Three copies of the checks drift apart.
- The page shows: `Version`, build commit, enabled modules with versions, license state (`Valid`, `Expiring`, `Grace`, `Expired`, days left), database reachable plus migration state, free disk of data dir and backup target, job queue depth and oldest job age, last backup time and result, last 20 errors (message and request id only).
- `/admin/system` and `GET /api/v1/system/status` require the admin role. Anonymous `GET /healthz` returns only `{ "status": "ok" | "fail" }`, never versions or details; the same detail is in `<product>ctl status`.
- `support-bundle` reads no business data. It collects files, `pg_settings`/`pg_stat_*` aggregates, and metadata from an explicit allow-list of tables only: `SystemSettings` (secret rows redacted), `ModuleStates`, `ModuleMigrations` and `Licenses` (only `LicenseId`, `Type`, `Edition`, `ExpiresAt`, `SupportUntil`; no payload or signature). A test fails the build if the bundle code imports any other table from the Drizzle schema.
- Secrets are redacted by key name and by shape: any `SystemSettings` row marked secret, `secrets/*` files (never read), the database password, tokens, license private material. Output shows `"[REDACTED]"`, never a partial value.
- Every log line is JSON with `RequestId`, `Level`, `Module`, `Message`; the response carries `X-Request-Id`; an error page shows the id so the client can quote it (`quality/observability/logging.md`).
- The bundle is written to `/var/lib/<product>/support/` with mode `0600`; the CLI prints the path and a `sha256`. It is never uploaded by the product.

### Standard — adds

- Logs go through the scrubber of `security/log-scrubbing-pii.md` at bundle time as well (emails, phones, national ids, tokens in URLs), because old lines were written before a rule existed.
- The bundle holds `MANIFEST.txt` listing each file and size; the CLI says "review the contents, then send" and `--list` prints the manifest without writing anything.
- An admin sets debug for 30 minutes in the admin UI, which writes `SystemSettings.LogLevelUntil`; the app reads it on each log call and falls back to `info` after expiry, even after a restart. Maximum 4 hours; no permanent debug switch.
- Bundle size is capped (default 50 MB of logs, newest first, `--logs-mb` up to 200); it never contains core dumps, `.env`, key files or backup archives.
- Include upgrade logs from `/var/log/<product>/`, `doctor` output, `uname`, `systemctl status` of our units, `df`, `free`, Postgres version and extensions, `ModuleMigrations` applied versus shipped, and the release `manifest.json` hash check result.

### Advanced — adds

- `--encrypt-to support.pub` encrypts the bundle with age to a vendor support key; the key lives in the vendor password manager, rotated yearly.
- A per-client allow-list (`SystemSettings.BundleFiles`) the security team approved; anything else is skipped and named in the manifest.
- Creating a bundle and changing the log level write to the audit log (`security/tamper-evident-audit.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| Database down | `/admin/system` cannot load; `doctor` still runs, DB check `FAIL`, bundle still produced from files and journal |
| Disk full | The bundle writer checks free space first; under 2x the planned size it fails with a clear message and writes nothing partial |
| Debug left on, process restarted | `LogLevelUntil` is read from `SystemSettings`; once expired the level is `info` on boot |
| A log line contains a card number or token | The scrubber masks it; if scrubbing throws, the file is dropped and named in the manifest, never included raw |
| Client edits the bundle before sending | Allowed; they own it. We ask for a new one if `MANIFEST.txt` hashes no longer match |
| Data at 100x: 20 GB of logs | Bundle reads the tail only (`journalctl --since`, bounded by `--logs-mb`), streams through the scrubber, memory stays flat |
| Twice / parallel: two admins run `support-bundle` | A lock file `/var/lib/<product>/support/.lock`; the second waits 10 s then exits `1` "bundle already running" |
| Bundle sent over email by mistake to a wrong address | Contains no data rows and no secrets, so the impact is versions and hostnames; the client is told to treat hostnames as sensitive |

## Example — Standard, Bun + Hono + Drizzle

```ts
export type CheckResult = { Name: string; Status: "OK" | "WARN" | "FAIL"; Detail: string };

export const RunDoctor = async (): Promise<CheckResult[]> => {
  const Checks = [CheckDatabase, CheckMigrations, CheckDisk, CheckQueue, CheckLicense, CheckLastBackup, CheckCertExpiry];
  return Promise.all(
    Checks.map(async (Check) => {
      try {
        return await Check();
      } catch (Err) {
        return { Name: Check.name, Status: "FAIL" as const, Detail: String(Err).slice(0, 200) };
      }
    }),
  );
};

export const EffectiveLogLevel = (Settings: { LogLevel: string; LogLevelUntil: Date | null }) =>
  Settings.LogLevel === "debug" && (!Settings.LogLevelUntil || Settings.LogLevelUntil < new Date())
    ? "info"
    : Settings.LogLevel;

AdminSystem.get("/api/v1/system/status", RequireRole("admin"), async (C) =>
  C.json({
    Version: Release.Version,
    Modules: ListModules().map((M) => ({ Name: M.Name, Version: M.Version, Enabled: M.Enabled })),
    License: await LicenseState(),
    Checks: await RunDoctor(),
    LastErrors: await RecentErrors(20),
  }),
);
```

```bash
#!/usr/bin/env bash
set -euo pipefail
umask 077
Out="/var/lib/product/support/bundle-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$Out"
productctl doctor --json > "$Out/doctor.json"
productctl status > "$Out/status.txt"
journalctl -u product --since "-24h" -o json | tail -c 50M | productctl scrub > "$Out/logs.jsonl"
tar -C "$(dirname "$Out")" -czf "$Out.tar.gz" "$(basename "$Out")" && rm -rf "$Out"
chmod 600 "$Out.tar.gz"
sha256sum "$Out.tar.gz"
```

Other stacks: any language works; the contract is one shared check list and a bundle that opens only the allow-listed metadata tables.

## Verify

- [ ] `[M]` `productctl doctor` and `/admin/system` show the same check names; anonymous `/healthz` returns only the status; `/api/v1/system/status` without admin returns 401.
- [ ] `[M]` Unpack a bundle and grep for a known test secret, a password and a customer email: zero hits.
- [ ] `[M]` The build fails when the bundle module imports a table outside the allow-list; `stat -c %a` of a bundle shows `600`.
- [ ] `[S]` Set debug for 1 minute in the UI, restart the service: level is `info` after the minute.
- [ ] `[S]` `support-bundle --list` prints the manifest and writes no file.
- [ ] `[A]` The encrypted bundle opens only with the support private key; an audit row exists for its creation.

## Pitfalls

- **Bundle collects a "sample of the failing row"** → client data leaves their infrastructure and the security review fails → files, allow-listed metadata tables and aggregates only.
- **Redaction by a fixed list of key names** → a new secret setting leaks → redact by the `IsSecret` column plus shape matching, and test with a canary value.
- **Debug level stored only in memory or an env var** → stays on forever after a restart, filling the disk and logging PII → expiry stored in `SystemSettings`.
- **`/healthz` returning version and module list** → fingerprinting for attackers → details only behind the admin role.
- **Bundle logic reading the whole journal** → minutes of CPU and GBs of RAM on a small server → tail by time and bytes, stream.

## Related

`onprem/remote-support-access.md` · `onprem/onsite-backup-monitoring.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/security-handover.md` · `security/log-scrubbing-pii.md` · `quality/observability/logging.md` · `devops/monitoring-logs.md`
