# Profiling a Bun server

- **Situation:** "the API is slow but the database looks fine", CPU at 100% on the VPS, memory climbing until systemd restarts the service, "which function is slow", taking a CPU profile or heap snapshot of a Bun process, flame graphs, `--inspect` on a server.
- **Skip when:** the time is inside Postgres (`quality/performance/slow-query-triage.md` first: rank by `pg_stat_statements`), or waiting on a provider (`quality/observability/tracing.md`). The rules for what may run on the request thread are `quality/performance/event-loop-cpu.md`; memory limits are `quality/performance/memory.md`. This file is how to find the cause, not how to fix it.
- **Decision:** profile a reproduction, not a guess: drive the slow path with real-sized data and load on staging (or one production instance taken out of rotation), record with Bun's built-in `--cpu-prof` / `--heap-prof` or `Bun.generateHeapSnapshot("v8")`, read the profile in Chrome DevTools (or the `--cpu-prof-md` summary), change one thing, and record before/after numbers. Profile files, heap snapshots and the inspector are secrets: never public, never in the repo, deleted after the investigation. Paths, flags and thresholds are defaults when the project has none.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | One slow endpoint: reproduce locally with production-sized data and `--cpu-prof` |
| Standard | Production service: event-loop delay metric always on, profiling runbook on staging under k6 load |
| Advanced | Several instances or recurring memory growth: out-of-rotation profiling of a live instance, heap snapshot diffs, profiles attached to the release record |

## Rules

### Minimum — always, never cut

- Measure the build that runs in production (`NODE_ENV=production`, same Bun version, same flags); never conclude from `bun --watch` or a debug build.
- Rule out the database and outbound calls first: if `pg_stat_statements` or the trace shows the time there, a CPU profile of Bun will only show idle waiting.
- `--inspect` binds to `127.0.0.1` only (`--inspect=127.0.0.1:6499`) and is reached through an SSH tunnel; it is never started on a public interface and never left on after the session. The inspector can run arbitrary code in the process.
- Heap snapshots contain every live string: tokens, password reset links, customer phones, API keys from `SystemSettings`. Write them to a `0700` directory on the server, copy them only over SSH to the engineer's machine, delete both copies when done, and never attach them to tickets, chats or the repository.
- No profiling endpoint on the public API. If an on-demand snapshot is needed, it is a Unix signal handler (`SIGUSR2`) enabled by an environment variable, not an HTTP route.
- `--cpu-prof` and `--heap-prof` write their file only when the process exits normally: the service must exit through its `SIGTERM` handler with `process.exit` (`quality/reliability/graceful-shutdown.md`); a process killed by an unhandled signal or `SIGKILL` leaves no profile.

### Standard — adds

- Event-loop delay is a metric on every instance: `monitorEventLoopDelay` from `node:perf_hooks`, p99 and max reported each minute; p99 above 100 ms for 5 minutes is the trigger to profile (`quality/observability/metrics.md`).
- The profiling runbook: seed staging to production volume, start one instance with `bun --cpu-prof --cpu-prof-dir=/var/tmp/prof`, run the k6 scenario of the slow journey for 2–5 minutes (`quality/testability/load-tests.md`), stop the service, read the profile.
- Read self time first (the function that burns CPU itself), then total time (who calls it). A top entry in `JSON.parse`, `JSON.stringify`, regex, `Array.prototype.sort`, crypto or a serializer points to data size, not to code style.
- Every finding is recorded as: endpoint, data size, p95 before, cause, change, p95 after. A change without an after-number is not merged as a performance fix.
- Memory growth: take a heap snapshot after warm-up and another after 30 minutes of load; compare by constructor in DevTools ("Comparison" view). Growing `Map`, closures holding request objects and listener arrays are the usual causes.

### Advanced — adds

- Live production profiling only on an instance removed from the Nginx upstream (or drained), so the snapshot pause and profiler overhead hit no user.
- `--cpu-prof-md` (recent Bun versions; check `bun --help`) produces a text summary of hot functions that can be diffed between releases.
- Sampling interval raised (`--cpu-prof-interval`) for runs longer than 10 minutes, to keep the profile file small.

## Edge cases

| Case | Expected behaviour |
|---|---|
| Service started with `--cpu-prof`, stopped with `systemctl stop`, no `SIGTERM` handler | No profile is written; add the shutdown handler that calls `process.exit(0)` and rerun |
| Engineer asks to open `--inspect` on `0.0.0.0` "just for an hour" | Refused: bind `127.0.0.1` and tunnel with `ssh -L 6499:127.0.0.1:6499`; port 6499 stays closed in the firewall |
| Heap snapshot of a 1.5 GB heap on a 2 GB VPS | Generation pauses the process for seconds and needs extra memory: take it on an out-of-rotation instance or reproduce on staging with the same data |
| Attacker finds `/debug/heap` left from an investigation | Must not exist: snapshots come only from a signal handler gated by `PROFILING_ENABLED`; a test asserts the route list has no `/debug` path |
| Heap snapshot needs to go to an outside consultant | Reproduce on staging with masked data (`backend/data/data-masking-nonprod.md`) and send that one; production snapshots never leave the server and the engineer's machine |
| Profile shows 60% in `(program)` or idle, p95 still 2 s | The time is waiting, not CPU: go to tracing and `pg_stat_statements`; a pool wait shows as `timeout acquiring connection` (`quality/performance/connection-pooling.md`) |
| Profile top entry is `JSON.stringify` on `/orders` | The response is too big: page size cap and list DTO (`quality/performance/payload-size-compression.md`), not a faster serializer |
| Data at 100×: profile taken on a laptop with 1,000 orders while production has 2M | Not valid; staging is seeded to production volume, otherwise an O(n²) merge at 2M rows never shows up |
| Twice / parallel: two engineers profile the same instance | One profiling session per instance at a time (agreed in the incident channel); a second `--inspect` client or overlapping snapshots double the pause |
| Snapshot directory fills the disk | Files go to `/var/tmp/prof` with a size check before writing (skip when free space is under 2× the heap size) and are deleted after the investigation (`devops/disk-full-runbook.md`) |

## Example — Standard, Bun

```ts
import { monitorEventLoopDelay } from "node:perf_hooks"
import { mkdir, statfs } from "node:fs/promises"

const LoopDelay = monitorEventLoopDelay({ resolution: 20 })
LoopDelay.enable()

setInterval(() => {
  Metrics.Gauge("event_loop_delay_p99_ms", LoopDelay.percentile(99) / 1e6)
  Metrics.Gauge("event_loop_delay_max_ms", LoopDelay.max / 1e6)
  LoopDelay.reset()
}, 60_000).unref()

if (Env.PROFILING_ENABLED === "true") {
  process.on("SIGUSR2", async () => {
    const Dir = "/var/tmp/prof"
    await mkdir(Dir, { recursive: true, mode: 0o700 })
    const Fs = await statfs(Dir)
    const Free = Fs.bavail * Fs.bsize
    if (Free < process.memoryUsage().rss * 2) return Logger.warn({ Free }, "heap snapshot skipped: low disk")
    const File = `${Dir}/heap-${process.pid}-${Date.now()}.heapsnapshot`
    await Bun.write(File, Bun.generateHeapSnapshot("v8"))
    Logger.info({ File }, "heap snapshot written")
  })
}
```

```bash
sudo systemd-run --unit=api-profile --uid=app --working-directory=/srv/app/current -p EnvironmentFile=/srv/app/.env \
  /usr/local/bin/bun --cpu-prof --cpu-prof-md --cpu-prof-dir=/var/tmp/prof Src/Server.ts
k6 run -e BASE_URL=https://staging.example.com orders-list.js
sudo systemctl stop api-profile
scp staging:/var/tmp/prof/CPU.*.cpuprofile ./ && ssh staging 'rm -f /var/tmp/prof/*'
```

`Metrics.Gauge` is the project's metrics client; the log line carries the file name, never contents. Open `.cpuprofile` and `.heapsnapshot` files in Chrome DevTools (Performance and Memory panels). `systemd-run` starts a one-off profiling unit on staging with the same user and env file; stop the normal staging service first so the two do not fight over the port.

Other stacks: Node uses `node --cpu-prof` and `--heapsnapshot-signal=SIGUSR2`; `clinic flame` or `0x` for flame graphs; on Bun the same profiles open in the same DevTools panels.

## Verify

- [ ] `[M]` `ss -ltnp | grep 6499` on the server shows nothing, or only `127.0.0.1`.
- [ ] `[M]` `git ls-files | grep -E "\.(heapsnapshot|cpuprofile|heapprofile)$"` returns nothing; `.gitignore` lists them.
- [ ] `[M]` Stopping a `--cpu-prof` run with `systemctl stop` produces a `.cpuprofile` file.
- [ ] `[S]` `event_loop_delay_p99_ms` is on the dashboard for every instance.
- [ ] `[S]` The last performance fix in the changelog has before and after p95 at a stated data size.
- [ ] `[A]` Live profiling steps start by removing the instance from the upstream and end by adding it back.

## Pitfalls

- **Optimising the function you suspect without a profile** → hours on code that is 2% of the time → profile the reproduction first.
- **Profiling a small dataset** → the O(n²) path stays invisible → staging at production volume.
- **Heap snapshot copied into a ticket** → customer data and keys leak → keep it on the server and the engineer's machine, then delete.
- **`--inspect` with no host** → depends on the default bind; always write `127.0.0.1` explicitly.

## Related

`quality/performance/event-loop-cpu.md` · `quality/performance/memory.md` · `quality/performance/slow-query-triage.md` · `quality/observability/tracing.md` · `quality/testability/load-tests.md` · `quality/reliability/graceful-shutdown.md` · `devops/process-manager-systemd.md`
