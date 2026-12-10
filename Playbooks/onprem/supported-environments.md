# Supported environments and preflight

- **Situation:** "what servers do we support", "the client's RHEL 7 box", "their DBA installed PostgreSQL 12", "will it run on Windows Server", "the install failed and nobody knows why", sizing a server for 200 users.
- **Skip when:** we host the product ourselves (SaaS); the client runs a container platform (`onprem/client-container-platforms.md`) where the image fixes the userland, though the sizing table still applies.
- **Decision:** a published support matrix is part of the contract, and `<product>ctl doctor --pre-install` enforces it before install and the installed-mode `doctor` of the new release before every upgrade, failing with explicit numeric check codes and one fix line each. Outside the matrix we sell a paid assessment, not a promise. Windows Server is not supported; the answer is a Linux VM (or our container) on their hypervisor. Versions and sizes below are defaults when the project has none.

## Levels

| Level | Pick when |
|---|---|
| Minimum | One on-prem client: one OS, one PostgreSQL major, a doctor with 8 checks |
| Standard | Several clients: full matrix in the contract, sizing table, doctor on install, upgrade and support bundle |
| Advanced | Regulated clients: FIPS or hardened-OS notes, doctor results exported to the fleet record, matrix reviewed twice a year |

## Rules

### Minimum — always, never cut

- Supported OS: Ubuntu Server 22.04 and 24.04 LTS, RHEL-family (RHEL, Rocky, AlmaLinux) 8 and 9. CPU `x86_64` (`linux-x64` release only). `aarch64` is unsupported until a release is built and tested for it.
- Supported PostgreSQL: 16 and 17 (the majors we test in CI). Nginx 1.22 or newer in front, TLS terminated there (`devops/nginx-tls.md`). A PostgreSQL major leaves the matrix 12 months after its community EOL.
- Minimum hardware per user count (concurrent users, one app server and the database on one host):

| Users | CPU | RAM | Disk (SSD) |
|---|---|---|---|
| up to 50 | 2 vCPU | 4 GB | 60 GB |
| up to 250 | 4 vCPU | 8 GB | 150 GB |
| up to 1,000 | 8 vCPU | 16 GB | 400 GB |
| above 1,000 | separate database host | sized in a paid assessment | |

- `<product>ctl doctor` runs before `install` (`doctor --pre-install`: OS, architecture, PostgreSQL version and reachability, disk, ports free) and before `upgrade` (default installed mode, run from the new release), never skipped by a flag in production, prints one line per check (`OK`, `WARN`, `FAIL`), runs every check, and exits `1` if any check is `FAIL`, else `0`. `WARN` never changes the exit code; a stale backup is `WARN`. The port-free check runs only pre-install, because after install the product owns its port. A command that finds `/run/<product>/ops.lock` held exits `75`, not `doctor` itself.
- Doctor makes no change to the system and sends nothing outside it.

### Standard — adds

- Check codes are stable, documented and printed on each line and in `doctor --json` (the process exit code stays `0`, `1` or `75`): 10 OS unsupported, 11 architecture, 12 CPU or RAM below the row, 13 disk rule failed, 20 PostgreSQL missing or major unsupported, 21 database unreachable or role lacks `CREATE`, 22 database encoding not `UTF8`, 30 Nginx missing or too old, 31 listen port busy (pre-install only), 40 clock skew above 5 s (`backend/reliability/clock-skew.md`), 41 systemd missing, 50 `/etc/<product>` or `/var/lib/<product>` not writable, 51 migration journal ahead of the release, 60 SELinux enforcing without the shipped policy, 70 installed version below the manifest's `MinCoreUpgradeFrom` (`UPGRADE_PATH_UNSUPPORTED`), 71 an enabled module missing from the bundle, 72 a file in `secrets/` not `0600 <product>:<product>`, 80 last backup older than 26 hours or never run (`WARN`).
- Disk rule, the single formula every on-prem file points to: free space on the filesystem holding `/var/lib/<product>` is at least 2 × the DB size + 2 × the bundle size, where bundle size is the sum of the file sizes in `manifest.json`, so it is known before extraction. Below it is `FAIL`.
- `doctor --json` returns every check with its code so the support bundle and the fleet record carry it.
- Unsupported means, in the contract: we do not diagnose faults on it, SLA response times do not apply, and an incident reproduced only there is billed at the day rate. It does not void the licence and never blocks data export.
- The matrix is a page in the handover pack (`onprem/handover-docs-training.md`) and a section of the contract; changes need 6 months' notice.
- Windows Server request: reply with the standard answer (Linux VM on Hyper-V or VMware, 2 vCPU/4 GB minimum for the smallest row); never start a Windows port without a funded ADR.

### Advanced — adds

- Doctor also records kernel, filesystem, `vm.overcommit_memory`, `ulimit -n` of the service user and a 10-second disk write test (at least 100 MB/s).
- A per-release CI job installs and upgrades on each supported OS image before the release is signed.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Client's RHEL 7 server | `FAIL 10` with the supported list, exit `1`; offer a new VM or a paid assessment |
| PostgreSQL 15 managed by their DBA | `FAIL 20` naming 16 and 17; upgrading the database is their task, guided by `devops/postgres-major-upgrade.md` |
| Disk has 30 GB free, database is 25 GB, bundle 1 GB | `FAIL 13` (needs 52 GB), exit `1`; the other checks still print |
| Twice / parallel: doctor run twice at once, or `upgrade` started while another holds the lock | Doctor is read-only, so both runs complete independently; the second `upgrade` or `install` exits `75` on the ops lock |
| Data at 100× (1,000 users now, 100,000 rows become 10 M) | Doctor row for the user band is a floor; sizing review at each licence renewal, `FAIL 12` raised only for new installs |
| New release's `doctor` fails during an upgrade | The upgrade stops before maintenance mode, deletes the new release directory, and the running site is untouched |
| Client's admin sets `--force` on a failed check | Not offered in production; the only override is a signed waiver file from us, recorded in the support bundle |

## Example — Standard, Bun + Hono + Drizzle

```ts
type TCheck = { Code: number; Name: string; Run: () => Promise<{ Ok: boolean; Fix?: string }> }

const OsRelease = async () => {
  const Text = await Bun.file("/etc/os-release").text()
  const Id = /^ID="?([^"\n]+)/m.exec(Text)?.[1] ?? ""
  const Ver = /^VERSION_ID="?([^"\n]+)/m.exec(Text)?.[1] ?? ""
  return { Id, Ver }
}

export const Checks: TCheck[] = [
  {
    Code: 10, Name: "OsSupported",
    Run: async () => {
      const { Id, Ver } = await OsRelease()
      const Ok = (Id === "ubuntu" && ["22.04", "24.04"].includes(Ver)) ||
        (["rhel", "rocky", "almalinux"].includes(Id) && ["8", "9"].includes(Ver.split(".")[0]))
      return { Ok, Fix: "Use Ubuntu 22.04/24.04 or RHEL-family 8/9" }
    },
  },
  {
    Code: 20, Name: "PostgresMajor",
    Run: async () => {
      const [R] = await Db.execute(sql`SHOW server_version_num`)
      const Major = Math.floor(Number(R.server_version_num) / 10000)
      return { Ok: [16, 17].includes(Major), Fix: "PostgreSQL 16 or 17 required" }
    },
  },
]

export async function RunDoctor() {
  let Failed = 0
  for (const C of Checks) {
    const R = await C.Run().catch(() => ({ Ok: false, Fix: "check could not run" }))
    console.log(`${R.Ok ? "OK  " : "FAIL"} ${C.Code} ${C.Name}${R.Ok ? "" : ` - ${R.Fix}`}`)
    if (!R.Ok) Failed++
  }
  process.exit(Failed > 0 ? 1 : 0)
}
```

## Verify

- [ ] `[M]` On an unsupported OS image, `<product>ctl doctor` prints `FAIL 10`, exits `1` and `install` refuses to continue.
- [ ] `[M]` With two failing checks, doctor prints both lines and exits `1` once; on a healthy host it exits 0 and changes nothing (`find /etc /var/lib -newer` shows no writes).
- [ ] `[S]` `doctor --pre-install` on a host with port 3100 busy prints `FAIL 31`; installed-mode `doctor` on the running product does not check the port; a 30-hour-old backup prints `WARN 80` and exit `0`.
- [ ] `[S]` Each documented check code is produced by a test fixture; `doctor --json` lists all checks.
- [ ] `[S]` The contract's matrix and the doctor's list are generated from one file.
- [ ] `[A]` The release CI job installs and upgrades on every supported OS image.

## Pitfalls

- **Matrix in a PDF, checks not in code** → drift; clients "supported" on paper only → one source file feeds both.
- **Doctor that "fixes" things** → surprises on a client server → read-only, print the fix.
- **Saying "probably works on Windows"** → an unpaid port → fixed answer, Linux VM.
- **Vague errors ("environment check failed")** → support calls → one code, one line, one fix.

## Related

`onprem/release-bundle-installer.md` · `onprem/upgrade-migrations-rollback.md` · `onprem/diagnostics-support-bundle.md` · `onprem/pricing-contracts-sla.md` · `devops/vps-setup.md` · `devops/postgres-ops.md` · `devops/nginx-tls.md` · `devops/postgres-major-upgrade.md`
