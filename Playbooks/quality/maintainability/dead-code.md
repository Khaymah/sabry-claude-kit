# Dead code and unused surface

- **Situation:** "is this still used?", unused exports and files piling up, old endpoints nobody calls, a `debug` route still live in production, columns and settings nobody reads, knip reports hundreds of findings, deleting a module without breaking a partner or the old mobile app.
- **Skip when:** unused dependencies only: `practices/dependency-management.md`; unused indexes: `quality/performance/indexing-strategy.md`; old feature flags: `quality/maintainability/flag-cleanup.md`; restructuring live code: `quality/maintainability/refactoring.md`.
- **Decision:** dead code is deleted, never commented out or kept "just in case" (git keeps it); a candidate is confirmed dead by three signals (static analysis with knip, a search for dynamic string references, and runtime evidence: zero calls over a period long enough to include yearly jobs), then removed in its own commit; anything outside the repo depends on (public routes, mobile app versions, database columns) leaves through its own retirement path. Tools and periods are defaults when the project has its own; debug or test endpoints reachable in production are removed at once, and a route under retirement keeps every auth and tenant check until it is gone.

## Levels

| Level | Pick when |
|---|---|
| Minimum | Every project: no commented-out code, no debug endpoints in production, delete what a task makes unused |
| Standard | Production codebase over a few modules: knip in CI, quarterly sweep of routes, jobs and settings with runtime evidence |
| Advanced | Public API, mobile clients or several teams: usage per client and app version before removal, column retirement in two releases |

## Rules

### Minimum — always, never cut

- Code that a change makes unused is deleted in the same pull request (separate commit), with every caller, test, fixture and export that only served it.
- No commented-out code (owner rule: code carries no comments); git history is the archive.
- Routes such as `/debug`, `/test`, `/seed`, `/_dev`, or an admin route left from an old design, are not mounted in production; the router is built from the same module list in every environment, with dev-only modules excluded by an explicit check at boot.
- Before deleting, search for the name as a string too (`grep -rn "Reports.YearEnd"`): job names, outbox topics, handler maps, i18n keys and templates refer to code by string.

### Standard — adds

- `knip` runs in CI on every pull request for files, exports and dependencies; the baseline is cleaned once, then new findings fail the build. Entry points (`Main.ts`, `Worker.ts`, scripts, migration runner) are declared in `knip.json`.
- Generated code (Drizzle migrations output, OpenAPI clients) is in knip's `ignore`, never hand-edited to silence it.
- Quarterly sweep with runtime evidence: routes with zero calls (metrics by route pattern or access logs), queues with no jobs sent, `SystemSettings` keys not in the code registry, translation keys no code uses.
- The period covers the business year: 13 months of route usage, or the owner's confirmation for yearly flows (year-end closing, tax filing, Ramadan or back-to-school campaigns).
- Public or partner routes leave through deprecation and sunset (`backend/api/api-deprecation-sunset.md`), never straight deletion.

### Advanced — adds

- Usage per client id and per mobile app version before removing an endpoint; removal waits until the minimum supported app version no longer calls it (`mobile/INDEX.md`, force update).
- Columns retire in two releases: release N stops reading and writing them; release N+1 drops them in a migration after a backup (`backend/data/migrations.md`).

## Edge cases

| Case | Expected behaviour |
|---|---|
| knip says `Src/Modules/Reports/YearEnd.ts` is unused | The string search finds `Handlers["Reports.YearEnd"]`; it is a false positive, fixed by importing the handler into a typed map (or declaring the entry), not by deleting |
| Route has zero calls in 30 days | Not enough: the January closing report runs once a year; 13 months of data or the owner's confirmation first |
| `/api/v1/debug/seed` answers in production | Security finding: removed in the next deploy, not scheduled; access logs checked for past calls |
| Partner integration still calls `POST /api/v1/orders/legacy` | Deprecation headers, partner told, `410 ENDPOINT_REMOVED` after the sunset date, then deletion |
| An old route kept during its retirement | It keeps the same auth, tenant filter and validation as live routes; another tenant's id still `404`; retirement never means "unmaintained" |
| Column `Customers.Fax` unused by code | Release N removes it from the schema file and queries; release N+1 drops it; old instances still running during the first deploy never select it |
| Data at 100×: monorepo with 3,000 files and 40 workspaces | knip runs per changed workspace (`--workspace`) in CI; the full run is nightly |
| Twice / parallel: a teammate's open branch uses the function you delete | Their rebase fails typecheck with a clear error; deletions land as small, announced pull requests, not a big sweep before a release |
| Feature removed but its data must stay (old invoices reference it) | Code deleted, data kept; reports that show old records read them through a small read-only path, documented |

## Example — Standard, knip config and a route usage check

```json
{
  "entry": ["Src/Main.ts", "Src/Worker.ts", "Src/Db/Migrate.ts", "Scripts/*.ts"],
  "project": ["Src/**/*.ts", "Scripts/**/*.ts"],
  "ignore": ["Src/Db/Migrations/**", "Src/Generated/**"]
}
```

```ts
import { App } from "../Src/App"

const Query = "count by (route, method) (increase(http_requests_total[400d]) > 0)"
const Res = await fetch(`${process.env.PROMETHEUS_URL}/api/v1/query?query=${encodeURIComponent(Query)}`, { signal: AbortSignal.timeout(30_000) })
if (!Res.ok) throw new Error(`prometheus query failed: ${Res.status}`)
const Body = (await Res.json()) as { data: { result: { metric: { route: string; method: string } }[] } }
const Seen = new Set(Body.data.result.map((S) => `${S.metric.method} ${S.metric.route}`))
const Routes = new Set(App.routes.filter((R) => R.method !== "ALL").map((R) => `${R.method} ${R.path}`))
for (const Route of [...Routes].sort()) if (!Seen.has(Route)) console.log(`no calls in 400 days: ${Route}`)
```

`App.routes` lists every registered handler with its method and path pattern, the same pattern the metrics label carries (`quality/observability/metrics.md`); `ALL` entries are middleware. The query needs Prometheus retention or a long-term store covering 400 days; with less, use access logs or ask the owner, and say which in the pull request. The output is a candidate list, not a delete list: each candidate still goes through the string search and the owner.

Other stacks: `ts-prune` is in maintenance mode and points to knip; `vulture` for Python; `staticcheck` / `deadcode` for Go; PHPStan with dead-code rules for Laravel.

## Verify

- [ ] `[M]` `curl -s -o /dev/null -w "%{http_code}" https://<domain>/api/v1/debug/seed` returns `404`.
- [ ] `[M]` `grep -rnE "^\s*//\s*(const|await|return|if|import)" Src/` finds no commented-out code.
- [ ] `[S]` `bunx knip` passes in CI with entries declared; a deliberately unused export fails the build.
- [ ] `[S]` The quarterly sweep lists route, queue and setting candidates with their evidence period.
- [ ] `[A]` A removed endpoint had zero calls from every app version above the minimum supported one.

## Pitfalls

- **Trusting static analysis alone** → a string-registered job handler deleted, nightly jobs fail → string search and runtime evidence.
- **30 days of logs as proof** → the yearly closing report breaks in January → 13 months or the owner.
- **Commenting code out "for later"** → noise that nobody dares to delete → delete; git remembers.
- **Dropping a column in the same release that stops using it** → old instances crash during the deploy → two releases.

## Related

`quality/maintainability/refactoring.md` · `quality/maintainability/flag-cleanup.md` · `practices/dependency-management.md` · `backend/api/api-deprecation-sunset.md` · `backend/data/migrations.md` · `quality/maintainability/tech-debt.md`
