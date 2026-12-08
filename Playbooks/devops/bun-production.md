# Bun in production

- **Situation:** running a Bun (Hono) API on a VPS, "which Bun version on the server", upgrading Bun, `Illegal instruction` at start, a native module that works in CI but not on the server, SSE or long requests cut after 10 seconds, a 500 MB upload reaching the app, "bun --watch in production?", memory flags that do nothing.
- **Skip when:** the process supervision and unit hardening (`devops/process-manager-systemd.md`), the release switch (`devops/deploy-zero-downtime.md`) and the shutdown sequence (`quality/reliability/graceful-shutdown.md`) are the question; a platform runs Bun for you (keep the server options below).
- **Decision:** one pinned Bun version, the same in CI, staging and production, installed root-owned as `/usr/local/bin/bun` from a checksum-verified release; the app runs the CI-built `dist/` (never TypeScript sources, never `--watch`) through an explicit `Bun.serve` bound to `127.0.0.1` with `maxRequestBodySize` and `idleTimeout` set on purpose; memory is capped by systemd, and an upgrade of Bun is a normal release that goes through staging and can be rolled back.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Any Bun server: pinned version, built output, explicit server options, `127.0.0.1`, unhandled rejection → exit |
| Standard | Paying client: checksum-verified install, Bun upgrades through staging with a rollback symlink, source maps to error tracking only, matching CPU architecture in CI |
| Advanced | Heavy traffic: one process per core, `--smol` workers on small boxes, startup and memory baselines tracked per Bun version |

## Rules

### Minimum — always, never cut

- The Bun version is written once in the repo (e.g. `ops/bun-version`, `1.2.0`) and used by CI (`bun-version`), the provisioning script and staging. Never `curl … | bash` the latest on a production server.
- The binary is `root:root` `755` under `/usr/local/bin`, not `~/.bun/bin` of a user; the unit's `ExecStart` uses the absolute path.
- Production runs the artifact CI built (`bun build --target=bun`, `dist/server.js`) with production dependencies from `bun install --frozen-lockfile --production`. No `bun --watch`, no `--hot`, no building on the server.
- `Bun.serve` is called explicitly with `hostname: "127.0.0.1"` (its default is all interfaces), the port from `PORT`, `maxRequestBodySize` equal to the largest route limit (Nginx `client_max_body_size`, default 128 MB in Bun is far too high) and `idleTimeout` above the SSE heartbeat (`backend/api/realtime-sse.md`; default 10 s, maximum 255 s).
- `process.on("unhandledRejection")` and `uncaughtException` log the error (no request bodies, no secrets) and exit 1, so systemd restarts a clean process instead of one in an unknown state.
- Memory is limited by `MemoryMax` in the unit. Node flags such as `--max-old-space-size` do not apply to Bun's JavaScriptCore engine.
- Every outgoing `fetch` has `signal: AbortSignal.timeout(…)`; Bun's `fetch` has no short default timeout (`quality/reliability/timeouts-retries.md`).

### Standard — adds

- Install from the GitHub release zip for the exact version, checked against its `SHASUMS256.txt`, into `/usr/local/lib/bun/<version>/bun`; `/usr/local/bin/bun` is a symlink switched atomically (`ln -sfn` + `mv -Tf`). Upgrade = switch the symlink on staging, deploy, run the checks, then the same on production through a normal blue/green deploy; rollback = switch back and deploy again.
- Read Bun's release notes for every minor upgrade; run the full test suite and a 10-minute load test on staging before production.
- CI builds `node_modules` on the server's architecture (`ubuntu-24.04-arm` runner for ARM VPSs), because native addons are compiled per platform.
- Source maps are built as external files, uploaded to error tracking with the release, and never shipped in the public web root.
- `NODE_ENV=production` set in the unit, for libraries that read it.

### Advanced — adds

- One instance per core (`app@3000..300N`, `devops/process-manager-systemd.md`); CPU-heavy work moves to the worker (`quality/performance/event-loop-cpu.md`).
- `bun --smol` for workers on 1–2 GB boxes (smaller heap, more frequent GC); measured, not assumed.
- Startup time and idle RSS recorded per Bun version; a jump of more than 20% blocks the upgrade until explained.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Server CPU lacks AVX2 (some older VPS hosts), Bun exits with `Illegal instruction` | Install the `bun-linux-x64-baseline` build for that host; the provisioning script checks `grep -q avx2 /proc/cpuinfo` and picks the right zip |
| ARM VPS, `node_modules` built on an x64 runner | Native addon fails to load at boot, the idle slot fails its health check, the deploy aborts; CI builds on the matching architecture |
| 500 MB body sent to an upload route | Nginx answers `413` at its limit; if Nginx config is wrong, Bun's `maxRequestBodySize` (20 MB here) rejects it with `413` before the handler reads it |
| SSE stream idle for 15 s | Kept open: `idleTimeout: 60` plus a 20 s heartbeat; with the default 10 s every stream would reconnect in a loop |
| `ufw` disabled by mistake | Bun listens on `127.0.0.1` only, so the app port is still unreachable from outside |
| A promise rejection nobody awaited in a background branch | Logged with its stack, process exits 1, systemd restarts it within 2 s; error tracking groups it |
| Bun upgrade breaks a dependency on staging | Production never got it; on production the rollback is the previous symlink plus a deploy, under 5 minutes |
| Data at 100×: 100× requests per second on one Bun process | One JS thread per process saturates one core; run one instance per core behind Nginx `least_conn`, move CPU work to the worker, keep pool size × instances under `max_connections` |
| Memory grows 50 MB/hour | `MemoryHigh` then `MemoryMax` stop it, the unit restarts, the OOM alert fires (`devops/monitoring-logs.md`); find the leak (`quality/performance/memory.md`) |
| Twice / parallel: a Bun upgrade and an app deploy started together | The install script takes the deploy's `flock /var/lock/app-deploy.lock`, so the second exits "deploy already running"; the symlink switch is atomic, so a starting process sees the old or the new binary, never a missing one |

## Example — Standard, server entry and install

```ts
import { App } from "./App"
import { Env } from "./Config/Env"
import { Logger } from "./Logger"

const Server = Bun.serve({
  hostname: "127.0.0.1",
  port: Env.PORT,
  fetch: App.fetch,
  maxRequestBodySize: 20 * 1024 * 1024,
  idleTimeout: 60,
})

process.on("unhandledRejection", (Reason) => {
  Logger.fatal(ErrFields(Reason), "unhandled rejection")
  process.exit(1)
})
process.on("uncaughtException", (Err) => {
  Logger.fatal(ErrFields(Err), "uncaught exception")
  process.exit(1)
})

Logger.info({ Port: Server.port, Bun: Bun.version }, "listening")
```

```bash
set -euo pipefail
exec 9>/var/lock/app-deploy.lock
flock -n 9 || { echo "deploy already running"; exit 1; }
Version=$(cat ops/bun-version)
[[ "$Version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "bad version"; exit 1; }
Arch=x64; [ "$(uname -m)" = "aarch64" ] && Arch=aarch64
Build="bun-linux-$Arch"; [ "$Arch" = x64 ] && ! grep -q avx2 /proc/cpuinfo && Build="bun-linux-x64-baseline"
Dir=$(mktemp -d); trap 'rm -rf "$Dir"' EXIT
Base="https://github.com/oven-sh/bun/releases/download/bun-v$Version"
curl -fsSL -o "$Dir/$Build.zip" "$Base/$Build.zip"
curl -fsSL -o "$Dir/SHASUMS256.txt" "$Base/SHASUMS256.txt"
(cd "$Dir" && grep " $Build.zip\$" SHASUMS256.txt | sha256sum -c -)
unzip -q "$Dir/$Build.zip" -d "$Dir"
install -D -m 755 -o root -g root "$Dir/$Build/bun" "/usr/local/lib/bun/$Version/bun"
ln -sfn "/usr/local/lib/bun/$Version/bun" /usr/local/bin/bun.tmp
mv -Tf /usr/local/bin/bun.tmp /usr/local/bin/bun
/usr/local/bin/bun --version
```

The shutdown handlers (`SIGTERM` → `Server.stop()` → close the pool) are in `quality/reliability/graceful-shutdown.md`; they need the `Server` handle, which is why the entry calls `Bun.serve` instead of `export default`. The `grep " $Build.zip$"` line makes `sha256sum -c` check exactly the downloaded file and fail if it is missing from the list. Other stacks: Node uses the same layout with a pinned Node from NodeSource or the official tarball and `--max-old-space-size` set below `MemoryMax`. `ErrFields` is the logger helper of `quality/observability/logging.md` (a Drizzle error is logged as SQLSTATE, table and constraint, never with its SQL and parameters).

## Verify

- [ ] `[M]` `bun --version` on the server equals `ops/bun-version` and CI's `bun-version`; `ls -l /usr/local/bin/bun` is root-owned.
- [ ] `[M]` `ss -ltnp | grep bun` shows `127.0.0.1:` only.
- [ ] `[M]` A 30 MB POST straight to `127.0.0.1:<port>` gets `413`; an SSE stream stays open 60 s.
- [ ] `[S]` Switching the symlink back to the previous version and redeploying works on staging in under 5 minutes.
- [ ] `[S]` `find node_modules -name '*.node' -exec file {} +` in the artifact matches the server architecture.
- [ ] `[A]` Idle RSS and startup time per Bun version are in the release notes.

## Pitfalls

- **`export default { fetch }` with no options** → listens on all interfaces, 128 MB bodies, 10 s idle cut → explicit `Bun.serve` options.
- **`bun upgrade` on the production box** → untested runtime, differs from CI → pinned version, staged upgrade.
- **Running `src/*.ts` with `bun run` in production** → transpiles at every start, ships sources and dev files → CI-built `dist/`.
- **`--max-old-space-size` in `ExecStart`** → ignored by Bun, no limit at all → `MemoryMax`.

## Related

`devops/process-manager-systemd.md` · `devops/deploy-zero-downtime.md` · `quality/reliability/graceful-shutdown.md` · `backend/api/realtime-sse.md` · `quality/performance/memory.md` · `Stacks/Bun-Hono.md`
