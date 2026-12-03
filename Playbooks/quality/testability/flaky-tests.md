# Flaky tests

- **Situation:** "the test passes locally and fails in CI", "just rerun the pipeline", random red builds, tests that fail only in parallel, at night, or on the first run of the day, retries hiding failures, a suite nobody trusts anymore.
- **Skip when:** the failure is reproducible every time; that is a plain bug. Races in the product itself are proven with `quality/testability/concurrency-tests.md`.
- **Decision:** a flaky test is a bug with an owner, never noise: CI retries at most once and records every pass-on-retry as flaky; a flaky test is fixed the same week or moved to a quarantine folder that runs in a non-blocking job with an owner, an issue and an expiry date that fails the build when passed; tests guarding money, authentication or tenant isolation are never quarantined, they block until fixed. Every new or changed test file is run 20 times in the PR before merge. The project's CI tooling and the owner's deadlines win over the defaults here.

## Levels

| Level | Pick when (this topic's own triggers, on top of `INDEX.md`) |
|---|---|
| Minimum | Any CI: no blind reruns, one retry at most, flaky fixed or quarantined with an owner |
| Standard | Shared repository or E2E suite: repeat runs of changed tests in the PR, quarantine registry with expiry |
| Advanced | Large suites: flake rate tracked per test over time, shuffled order in a nightly run |

## Rules

### Minimum — always, never cut

- CI retries a failed test at most once (`retries: 1` in Playwright, the runner's equivalent elsewhere); a pass on retry is reported as flaky in the job summary, never as green and forgotten.
- Rerunning the whole pipeline until green is not a fix; the first flaky report opens an issue with the failing log, the seed and the test name.
- Tests for money, permissions, sign-in, tenant isolation and webhook signatures are never quarantined or skipped; a flake there is treated as a possible real race and investigated first.
- The fix removes the cause (shared data, wall clock, order, waiting, network); a longer timeout or a `sleep` is not a fix.
- No `.skip` or `.only` committed (`quality/testability/test-strategy.md`); quarantine is a move with a registry entry, not a skip.

### Standard — adds

- Quarantine: the file moves to `Test/Quarantine/` and gets a row in `Test/Quarantine.json` (`File`, `Owner`, `Issue`, `Until`, at most 14 days ahead); the main job runs everything else, a second non-blocking job runs the quarantine; a check fails the build when any `Until` has passed.
- Every new or changed test file runs 20 times in the PR (`bun test --rerun-each 20 <files>`, Playwright `--repeat-each=20`); one failure blocks the merge.
- Common causes checked in this order: shared rows or accounts between tests, missing `ORDER BY` in the query or the assertion, wall clock or time zone, unawaited promises, fixed ports, waits on time instead of outcomes, third-party scripts or network.
- List assertions compare sets or sort first unless the endpoint promises an order; endpoints that promise an order have an `Id` tiebreaker (`backend/api/pagination.md`).

### Advanced — adds

- Flake rate per test stored from CI reports (runs, failures, retries); the top five are reviewed monthly.
- A nightly run with shuffled file order and random seeds (`--sequence.shuffle` in Vitest; fast-check random seed) to surface order and state leaks before they hit PRs.

## Edge cases

| Case | Expected behaviour |
|---|---|
| A list test fails 1 in 30 runs because rows come back in a different order | The query gets `ORDER BY "CreatedAt", "Id"` (or the assertion compares sorted ids); Postgres never promises order without `ORDER BY` |
| A test passes alone, fails when the full suite runs | State leak: another file changed a setting, a frozen clock or a global; each file resets what it changes in `afterEach` |
| Fails only between 22:00 and 00:00 UTC | Wall-clock date in the test or the code; fixed with an injected `Now` (`quality/testability/clock-time-tests.md`) |
| E2E click fails on a moving element | Wait for the visible outcome with web-first assertions; animations off in the test build; no `waitForTimeout` |
| Two parallel files use "admin@test.local" | Unique violations at random; factories create their own users with random suffixes (`quality/testability/test-data.md`) |
| The flake is a real race in the product (stock goes −1 once in 50 runs) | Not quarantined: a concurrency test reproduces it and the fix is in the database statement |
| Attacker-relevant: the tenant-isolation test flakes | Blocks the merge; investigated as a possible leak (missing tenant filter on one code path), never retried into green |
| Quarantine entry past its `Until` date | The quarantine check fails the main build until the owner fixes, deletes with a replacement, or extends once with a reason |
| Data at 100×: 2,000 tests each flaking 0.1% of runs | The suite is green only about 14% of the time (0.999^2000); flake rate is tracked per test and anything above 0 in the last 50 runs gets an owner |
| Twice / parallel: two CI runs of the same branch | Each has its own databases and ports (`quality/testability/integration-db.md`); a test that depends on the other run is a bug |

## Example — Standard, Bun + GitHub Actions

```ts
type TQuarantine = { File: string; Owner: string; Issue: string; Until: string }

const NEVER_QUARANTINE = /(Auth|Tenant|Payment|Money|Webhook|Permission)/i
const Entries: TQuarantine[] = await Bun.file("Test/Quarantine.json").json()
const Today = new Date().toISOString().slice(0, 10)
const MaxUntil = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10)
const Problems = Entries.flatMap((E) => [
  ...(E.Until < Today ? [`${E.File}: quarantine expired on ${E.Until} (owner ${E.Owner}, ${E.Issue})`] : []),
  ...(E.Until > MaxUntil ? [`${E.File}: Until is more than 14 days ahead`] : []),
  ...(NEVER_QUARANTINE.test(E.File) ? [`${E.File}: money, auth and tenant tests cannot be quarantined`] : []),
  ...(!E.Owner || !E.Issue ? [`${E.File}: owner and issue are required`] : []),
])
if (Problems.length > 0) {
  console.error(Problems.join("\n"))
  process.exit(1)
}
```

```yaml
- name: Repeat changed tests
  run: |
    Files=$(git diff --name-only --diff-filter=AM origin/main...HEAD -- '*.test.ts' | grep -v '^Test/Quarantine/' | sed 's#^#./#' || true)
    if [ -n "$Files" ]; then bun test --rerun-each 20 $Files; fi
- name: Main suite
  run: bun test ./Src
- name: Quarantine check
  run: bun run Test/CheckQuarantine.ts
```

The quarantine job runs `bun test ./Test/Quarantine` with `continue-on-error: true`. The repeat step needs the base branch fetched (`fetch-depth: 0`). Comparing ISO dates as strings is safe because both are `YYYY-MM-DD`.

`./` makes Bun treat each name as a path, not a name filter. Bun itself has `--retry=1` (check your version).

Other stacks: Playwright `retries: process.env.CI ? 1 : 0` and the `flaky` status in its JSON reporter; Vitest `--retry=1` and `--sequence.shuffle`; Jest `jest.retryTimes(1, { logErrorsBeforeRetry: true })`.

## Verify

- [ ] `[M]` CI retry setting is at most 1, and the job summary lists tests that passed on retry.
- [ ] `[M]` No money, auth or tenant test sits in quarantine.
- [ ] `[S]` A PR adding a test that reads `new Date()` near a boundary fails the 20× repeat step at least sometimes (try it once).
- [ ] `[S]` An expired `Until` fails the main build.
- [ ] `[A]` The nightly shuffled run's failures are filed with their seed.

## Pitfalls

- **Global `retries: 3`** → real races pass on the second try and ship → one retry, reported.
- **Raising timeouts** → slower suite, same flake → wait for outcomes, remove shared state.
- **Quarantine without expiry** → a folder of dead tests nobody owns → owner, issue, `Until`.
- **Deleting the flaky test** → the behaviour it guarded is now untested → fix or replace it in the same PR.

## Related

`quality/testability/test-strategy.md` · `quality/testability/e2e.md` · `quality/testability/test-data.md` · `quality/testability/clock-time-tests.md` · `quality/testability/concurrency-tests.md` · `devops/ci-cd.md`
